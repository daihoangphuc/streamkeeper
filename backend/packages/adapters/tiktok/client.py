"""HTTP client for TikTok's public webcast endpoints.

Defensive by design (spec section 6): realistic headers + cookie jar, optional
rotating proxy pool (config-driven, never hardcoded), exponential backoff with
jitter on 403/429. This is the single place that talks to TikTok over the wire;
keep it replaceable.
"""
from __future__ import annotations

import asyncio
import json
import time
from collections import OrderedDict
from urllib.parse import urljoin, urlsplit

import httpx

try:
    from pydantic_core import from_json as _fast_from_json
except ImportError:  # pragma: no cover - optional fast JSON path
    _fast_from_json = None

from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

from packages.core.logging import _mask_string, get_logger
from packages.core.net import is_tiktok_stream_host
from packages.core.proxy_manager import ProxyEntry, get_proxy_pool
from packages.core.settings import Settings, get_settings

log = get_logger("tiktok.client")


class RateLimited(Exception):
    """403/429 from TikTok's CDN/WAF layer -- backoff and rotate proxy."""


def _worker_result_usable(data: dict) -> bool:
    """Reject 200 responses that have no usable upstream data.

    Older Worker builds returned ``success: true`` after scraping only a
    login shell, with ``room_id: null`` and ``room_checked: false``. New
    Worker builds expose a ``diagnostics`` object so the client can tell a
    genuinely offline profile apart from an empty upstream response.
    """
    if not data.get("success") or data.get("error"):
        return False
    diagnostics = data.get("diagnostics")
    if isinstance(diagnostics, dict):
        return bool(
            diagnostics.get("api_live")
            or diagnostics.get("room_info")
            or diagnostics.get("html_room_found")
        )
    return True


_DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.tiktok.com/",
}


class TikTokClient:
    # 8 (tu 16): moi client giu pool + TLS context rieng; poller
    # concurrency chi 5 nen 8 client theo proxy/cookie la du.
    _MAX_CACHED_CLIENTS = 8

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self.proxy_pool = get_proxy_pool()
        # Keyed by (proxy, with_cookie): the cookie jar helps on the JSON
        # endpoints but gets the HTML pages 403'd, so we keep one authenticated
        # client and one anonymous client side by side.
        self._clients: OrderedDict[tuple[str | None, bool], httpx.AsyncClient] = OrderedDict()
        self._retired_clients: list[httpx.AsyncClient] = []
        self._retire_tasks: set[asyncio.Task[None]] = set()
        # The Worker Edge Resolver used to create a fresh AsyncClient (and TLS
        # handshake) on every check_live attempt. One pooled client per adapter
        # is reused instead; closed in close() together with the others.
        self._resolver_client_instance: httpx.AsyncClient | None = None
        # Short-lived in-process cache (12s TTL) so poller -> recorder/claim-job
        # bursts reuse the fresh Cloudflare Edge response without hitting the
        # Worker or TikTok twice in the same second.
        self._resolver_cache: dict[tuple[str, str], tuple[float, dict]] = {}
        self._resolver_inflight: dict[tuple[str, str], asyncio.Task[dict | None]] = {}
        self._resolver_rr_index: int = 0

    def _proxy(self) -> ProxyEntry | None:
        return self.proxy_pool.get_proxy()

    def _cookie_header(self) -> str | None:
        """Build the Cookie header from TIKTOK_COOKIE_SESSION.

        TikTok's WAF gates some rooms (room/info returns status_code 4003110
        with an empty payload) unless the request carries the *full* browser
        cookie jar -- ttwid, tt_chain_token, sid_guard, odin_tt, the store-*
        and tt-target-idc routing cookies, etc. Sending sessionid alone is not
        enough; this was verified empirically against a gated room.

        Both config shapes are accepted so existing deployments keep working:
        * a full cookie header ("ttwid=...; sessionid=...; ...") -> sent
            through verbatim, which is what unlocks gated rooms
        * a bare sessionid value (legacy) -> expanded to the three session
            aliases that share the same value
        """
        raw = (self.settings.tiktok_cookie_session or "").strip().strip(";")
        if not raw:
            return None
        if "=" in raw:
            return raw
        return f"sessionid={raw}; sessionid_ss={raw}; sid_tt={raw}"

    def _headers(self) -> dict[str, str]:
        headers = dict(_DEFAULT_HEADERS)
        cookie = self._cookie_header()
        if cookie:
            headers["Cookie"] = cookie
        return headers

    def _schedule_close_retired(self, client: httpx.AsyncClient) -> None:
        """Close an evicted httpx.AsyncClient after a short grace period so in-flight
        requests complete without leaking sockets/TLS contexts forever."""
        self._retired_clients.append(client)
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return

        async def _close_later() -> None:
            try:
                await asyncio.sleep(20.0)
                if not client.is_closed:
                    await client.aclose()
            except Exception:  # noqa: BLE001
                pass
            finally:
                try:
                    self._retired_clients.remove(client)
                except ValueError:
                    pass

        task = loop.create_task(_close_later())
        self._retire_tasks.add(task)
        task.add_done_callback(self._retire_tasks.discard)

    def _get_client(
        self, proxy: str | ProxyEntry | None, with_cookie: bool = True
    ) -> httpx.AsyncClient:
        proxy_url = proxy.url if isinstance(proxy, ProxyEntry) else proxy
        key = (proxy_url, with_cookie)
        client = self._clients.get(key)
        if client is not None and not client.is_closed:
            self._clients.move_to_end(key)
            return client
        if key in self._clients:
            self._clients.pop(key, None)
        if len(self._clients) >= self._MAX_CACHED_CLIENTS:
            _, old = self._clients.popitem(last=False)
            if not old.is_closed:
                self._schedule_close_retired(old)
        headers = self._headers() if with_cookie else dict(_DEFAULT_HEADERS)
        client = httpx.AsyncClient(
            headers=headers,
            timeout=15.0,
            proxy=proxy_url,
            follow_redirects=False,
            # 10/5 (tu 50/20): poller concurrency 5, pool lon hon chi giu
            # socket TLS idle trong worker 448m.
            limits=httpx.Limits(max_keepalive_connections=5, max_connections=10),
        )
        self._clients[key] = client
        return client

    def _get_resolver_client(self) -> httpx.AsyncClient:
        client = self._resolver_client_instance
        if client is None or client.is_closed:
            client = httpx.AsyncClient(
                follow_redirects=False,
                limits=httpx.Limits(max_keepalive_connections=10, max_connections=20),
            )
            self._resolver_client_instance = client
        return client

    async def close(self) -> None:
        for task in list(self._retire_tasks):
            task.cancel()
        self._retire_tasks.clear()
        clients = list(self._clients.values()) + list(self._retired_clients)
        self._clients.clear()
        self._retired_clients.clear()
        resolver_client = self._resolver_client_instance
        self._resolver_client_instance = None
        if resolver_client is not None:
            clients.append(resolver_client)
        for client in clients:
            if not client.is_closed:
                try:
                    await client.aclose()
                except RuntimeError as exc:
                    if "Event loop is closed" not in str(exc):
                        raise

    async def __aenter__(self) -> TikTokClient:
        return self

    async def __aexit__(self, exc_type, exc_val, exc_tb) -> None:
        await self.close()

    def stream_headers(self) -> dict[str, str]:
        """Headers that ffmpeg/ffprobe must send to open the signed CDN stream
        URLs. Without a browser User-Agent + Referer the TikTok CDN stalls the
        connection (which shows up as an ffprobe timeout / verify.failed)."""
        headers = {
            "User-Agent": _DEFAULT_HEADERS["User-Agent"],
            "Referer": "https://www.tiktok.com/",
        }
        cookie = self._cookie_header()
        if cookie:
            headers["Cookie"] = cookie
        return headers

    async def _get_tiktok(self, client, url: str, *, params, with_cookie: bool):
        """GET with manual, re-validated redirects (max 3 hops).

        Every hop must stay HTTPS on a TikTok host; the session Cookie is
        stripped when the host changes so it cannot leak cross-origin.
        """
        extra = getattr(self.settings, "tiktok_stream_host_suffixes", "")
        current = url
        current_params = params
        for _hop in range(4):
            parsed = urlsplit(current)
            if parsed.scheme != "https" or not is_tiktok_stream_host(parsed.hostname, extra):
                raise ValueError(f"blocked non-TikTok URL host: {parsed.hostname or '?'}")
            headers = self._headers() if with_cookie else dict(_DEFAULT_HEADERS)
            if parsed.hostname not in ("www.tiktok.com", "webcast.tiktok.com", "tiktok.com"):
                headers.pop("Cookie", None)
            resp = await client.get(current, params=current_params, headers=headers)
            if resp.status_code not in (301, 302, 303, 307, 308):
                return resp
            location = resp.headers.get("location")
            if not location:
                return resp
            current = urljoin(current, location)
            current_params = None
        raise ValueError("too many TikTok redirects")

    async def _send(
        self, url: str, params: dict | None, with_cookie: bool, *, as_json: bool
    ) -> dict | str:
        """One HTTP attempt with block detection and proxy bookkeeping, no retry.

        Shared by the retrying (poller/recorder) and single-shot (typeahead)
        entry points below, which differ only in whether 403/429 is retried.
        """
        proxy = self._proxy()
        client = self._get_client(proxy, with_cookie)
        if with_cookie:
            # httpx lets its cookie jar overwrite an explicitly set Cookie
            # header once the server has sent any Set-Cookie. Clearing the jar
            # keeps the configured cookie authoritative for every request.
            client.cookies.clear()
        t0 = time.perf_counter()
        try:
            resp = await self._get_tiktok(client, url, params=params, with_cookie=with_cookie)
            latency_ms = (time.perf_counter() - t0) * 1000.0
            if resp.status_code in (403, 429):
                if proxy:
                    self.proxy_pool.record_failure(proxy, status_code=resp.status_code)
                log.warning(
                    "tiktok.blocked",
                    status=resp.status_code,
                    proxied=bool(proxy),
                    with_cookie=with_cookie,
                )
                raise RateLimited(f"status={resp.status_code}")
            resp.raise_for_status()
            if proxy:
                self.proxy_pool.record_success(proxy, latency_ms=latency_ms)
            if as_json:
                raw_content = resp.content
                if isinstance(raw_content, (bytes, bytearray)):
                    raw_bytes = bytes(raw_content).strip()
                else:
                    raw_text = resp.text.strip() if isinstance(resp.text, str) else ""
                    raw_bytes = raw_text.encode("utf-8")
                if not raw_bytes:
                    return {}
                try:
                    if _fast_from_json is not None:
                        return _fast_from_json(raw_bytes)
                    return json.loads(raw_bytes.decode("utf-8"))
                except (ValueError, TypeError, json.JSONDecodeError) as jde:
                    log.info(
                        "tiktok.invalid_json_response",
                        url=url,
                        status=resp.status_code,
                        raw_preview=raw_bytes[:200].decode("utf-8", errors="replace"),
                        err=str(jde),
                    )
                    return {}
            return resp.text
        except RateLimited:
            raise
        except Exception as exc:
            if proxy:
                self.proxy_pool.record_failure(proxy, error_msg=_mask_string(str(exc)))
            raise

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_json(
        self, url: str, params: dict | None = None, with_cookie: bool = True
    ) -> dict:
        return await self._send(url, params, with_cookie, as_json=True)

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_text(
        self, url: str, params: dict | None = None, with_cookie: bool = False
    ) -> str:
        """Fetch a page as text (used to scrape the room id out of the live page
        HTML when the JSON room endpoint is unavailable)."""
        return await self._send(url, params, with_cookie, as_json=False)

    async def get_json_once(
        self, url: str, params: dict | None = None, with_cookie: bool = True
    ) -> dict:
        """Single-attempt JSON fetch: no 403/429 retry, no backoff.

        Typeahead must use this variant. Each search source lives inside a ~2.5s
        ``asyncio.wait_for`` budget, so the retrying ``get_json`` (4 attempts,
        1-4s waits) turns one blocked source into a guaranteed budget burn with
        nothing to show; the search layer adds its own per-source breaker
        instead, which fails fast *and* stops re-asking a dead source.
        """
        return await self._send(url, params, with_cookie, as_json=True)

    async def get_text_once(
        self, url: str, params: dict | None = None, with_cookie: bool = False
    ) -> str:
        """Single-attempt text fetch; see :meth:`get_json_once`."""
        return await self._send(url, params, with_cookie, as_json=False)

    _RESOLVER_CACHE_TTL_SECONDS = 12.0
    _RESOLVER_CACHE_MAX_ENTRIES = 512

    def _resolver_urls(self) -> list[str]:
        raw = getattr(self.settings, "tiktok_worker_resolver_url", "") or ""
        if not isinstance(raw, str):
            return []
        return [u.strip().rstrip("/") for u in raw.split(",") if u.strip()]

    def _resolver_headers(self) -> dict[str, str]:
        raw_key = getattr(self.settings, "tiktok_worker_resolver_key", "") or ""
        if isinstance(raw_key, str) and raw_key.strip():
            return {"X-Resolver-Key": raw_key.strip()}
        return {}

    def _get_resolver_cached(self, cache_key: tuple[str, str]) -> dict | None:
        cache = getattr(self, "_resolver_cache", None)
        if not isinstance(cache, dict):
            return None
        entry = cache.get(cache_key)
        if entry is None:
            return None
        expires_at, data = entry
        if time.monotonic() >= expires_at:
            cache.pop(cache_key, None)
            return None
        return dict(data)

    def _set_resolver_cached(self, cache_key: tuple[str, str], data: dict) -> None:
        cache = getattr(self, "_resolver_cache", None)
        if not isinstance(cache, dict):
            cache = {}
            self._resolver_cache = cache
        now_m = time.monotonic()
        if len(cache) >= self._RESOLVER_CACHE_MAX_ENTRIES:
            expired = [k for k, (exp, _v) in cache.items() if exp <= now_m]
            for k in expired:
                cache.pop(k, None)
            while len(cache) >= self._RESOLVER_CACHE_MAX_ENTRIES:
                cache.pop(next(iter(cache)), None)
        cache[cache_key] = (now_m + self._RESOLVER_CACHE_TTL_SECONDS, dict(data))

    async def _get_resolver(self, client, url: str, req_kwargs: dict):
        """Resolver GET: redirects only within the same origin, so the
        X-Resolver-Key header can never leak cross-origin."""
        current = url
        kwargs = dict(req_kwargs)
        for _hop in range(4):
            resp = await client.get(current, **kwargs)
            if resp.status_code not in (301, 302, 303, 307, 308):
                return resp
            location = resp.headers.get("location")
            if not location:
                return resp
            nxt = urljoin(current, location)
            cur_p, nxt_p = urlsplit(current), urlsplit(nxt)
            if (nxt_p.scheme, nxt_p.netloc) != (cur_p.scheme, cur_p.netloc):
                raise ValueError("blocked cross-origin resolver redirect")
            current = nxt
            kwargs.pop("params", None)
        raise ValueError("too many resolver redirects")

    async def resolve_via_worker(
        self,
        username: str,
        timeout: float = 10.0,
        *,
        room_id: str | None = None,
        use_cache: bool = True,
    ) -> dict | None:
        """Query Cloudflare Worker Edge Resolver if configured.

        Supports comma-separated Worker URLs with round-robin + failover,
        short-lived in-process caching (12s) to deduplicate poller -> recorder
        bursts, optional `room_id` edge cross-verification, and optional
        `X-Resolver-Key` authentication.
        """
        urls = self._resolver_urls()
        if not urls:
            return None
        u = username.lstrip("@").strip()
        if not u:
            return None
        clean_room_id = str(room_id).strip() if room_id else ""
        cache_key = (u.lower(), clean_room_id)
        if use_cache:
            cached = self._get_resolver_cached(cache_key)
            if cached is not None:
                return cached

        inflight = getattr(self, "_resolver_inflight", None)
        if use_cache and isinstance(inflight, dict):
            existing_task = inflight.get(cache_key)
            if existing_task is not None and not existing_task.done():
                return await asyncio.shield(existing_task)

        async def _do_resolve() -> dict | None:
            params: dict[str, str] = {"username": u}
            if clean_room_id:
                params["room_id"] = clean_room_id
            if not use_cache:
                params["nocache"] = "1"
            headers = self._resolver_headers()

            start_idx = int(getattr(self, "_resolver_rr_index", 0)) % len(urls)
            self._resolver_rr_index = (start_idx + 1) % len(urls)
            ordered_urls = urls[start_idx:] + urls[:start_idx]

            client = self._get_resolver_client()
            for worker_url in ordered_urls:
                target_url = f"{worker_url}/"
                try:
                    req_kwargs: dict[str, object] = {"params": params, "timeout": timeout}
                    if headers:
                        req_kwargs["headers"] = headers
                    resp = await self._get_resolver(client, target_url, req_kwargs)
                    if resp.status_code == 200:
                        data = resp.json()
                        if isinstance(data, dict) and _worker_result_usable(data):
                            if use_cache:
                                self._set_resolver_cached(cache_key, data)
                                if clean_room_id:
                                    self._set_resolver_cached((u.lower(), ""), data)
                            log.info(
                                "tiktok.worker_resolver_hit",
                                username=u,
                                is_live=data.get("is_live"),
                                room_checked=data.get("room_checked"),
                                region=data.get("checked_from_region"),
                                cached_edge=data.get("cached"),
                            )
                            return data
                        if isinstance(data, dict) and data.get("success"):
                            log.warning(
                                "tiktok.worker_resolver_incomplete",
                                username=u,
                                diagnostics=data.get("diagnostics"),
                            )
                    log.warning("tiktok.worker_resolver_bad_status", username=u, status=resp.status_code)
                except Exception as exc:
                    log.warning("tiktok.worker_resolver_failed", username=u, error=str(exc))
            return None

        if not (use_cache and isinstance(inflight, dict)):
            return await _do_resolve()

        task = asyncio.create_task(_do_resolve())
        inflight[cache_key] = task
        task.add_done_callback(
            lambda done, k=cache_key: inflight.pop(k, None) if inflight.get(k) is done else None
        )
        return await asyncio.shield(task)

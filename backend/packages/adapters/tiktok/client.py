"""HTTP client for TikTok's public webcast endpoints.

Defensive by design (spec section 6): realistic headers + cookie jar, optional
rotating proxy pool (config-driven, never hardcoded), exponential backoff with
jitter on 403/429. This is the single place that talks to TikTok over the wire;
keep it replaceable.
"""
from __future__ import annotations

import random

import httpx
from tenacity import (
    retry,
    retry_if_exception_type,
    stop_after_attempt,
    wait_exponential_jitter,
)

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings

log = get_logger("tiktok.client")


class RateLimited(Exception):
    """403/429 from TikTok's CDN/WAF layer -- backoff and (maybe) rotate proxy."""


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
    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self._proxies = [
            p.strip()
            for p in (self.settings.tiktok_proxy_pool_url or "").split(",")
            if p.strip()
        ]
        self._clients: dict[str | None, httpx.AsyncClient] = {}

    def _proxy(self) -> str | None:
        return random.choice(self._proxies) if self._proxies else None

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

    def _get_client(self, proxy: str | None) -> httpx.AsyncClient:
        client = self._clients.get(proxy)
        if client is None or client.is_closed:
            client = httpx.AsyncClient(
                headers=self._headers(),
                timeout=15.0,
                proxy=proxy,
                follow_redirects=True,
                limits=httpx.Limits(max_keepalive_connections=20, max_connections=50),
            )
            self._clients[proxy] = client
        return client

    async def close(self) -> None:
        for client in list(self._clients.values()):
            if not client.is_closed:
                await client.aclose()
        self._clients.clear()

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

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_json(self, url: str, params: dict | None = None) -> dict:
        proxy = self._proxy()
        client = self._get_client(proxy)
        resp = await client.get(url, params=params)
        if resp.status_code in (403, 429):
            log.warning("tiktok.blocked", status=resp.status_code, proxied=bool(proxy))
            raise RateLimited(f"status={resp.status_code}")
        resp.raise_for_status()
        return resp.json()

    @retry(
        retry=retry_if_exception_type(RateLimited),
        wait=wait_exponential_jitter(initial=1, max=30),
        stop=stop_after_attempt(4),
        reraise=True,
    )
    async def get_text(self, url: str, params: dict | None = None) -> str:
        """Fetch a page as text (used to scrape the room id out of the live page
        HTML when the JSON room endpoint is unavailable)."""
        proxy = self._proxy()
        client = self._get_client(proxy)
        resp = await client.get(url, params=params)
        if resp.status_code in (403, 429):
            log.warning("tiktok.blocked", status=resp.status_code, proxied=bool(proxy))
            raise RateLimited(f"status={resp.status_code}")
        resp.raise_for_status()
        return resp.text

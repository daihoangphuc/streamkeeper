"""Request-scoped context: language selection + correlation id.

Language priority: ?lang= query > Accept-Language header > DEFAULT_LANGUAGE env.

Pure ASGI middleware on purpose: BaseHTTPMiddleware wraps every response in an
extra task group, and with /media serving hundreds of segment responses per
playback that overhead showed up on the API container's CPU -- which in turn
slowed every JSON endpoint sharing the same event loop. Starlette stores
``request.state`` in ``scope["state"]``, so writing the keys there keeps
``request.state.lang`` working for every handler unchanged.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import time
import uuid
from collections import deque
from typing import ClassVar
from urllib.parse import parse_qs

from starlette.datastructures import MutableHeaders

from packages.core.alerts import record_error
from packages.core.i18n import normalize_lang
from packages.core.logging import bind_correlation, clear_context, get_logger
from packages.core.metrics import http_request_duration_seconds, http_requests_total
from packages.core.net import is_trusted_proxy_peer
from packages.core.settings import get_settings

log = get_logger("api.middleware")

_SECURITY_HEADERS = (
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    ("permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()"),
    ("x-permitted-cross-domain-policies", "none"),
    ("strict-transport-security", "max-age=31536000; includeSubDomains"),
)
_STRICT_CSP = (
    "default-src 'self'; "
    "script-src 'self' 'sha256-45bz6PLH4lg2bQ4R1jojU3+ajHeI4X9B+7tHixF44AM=' "
    "https://challenges.cloudflare.com https://static.cloudflareinsights.com; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https:; "
    "media-src 'self' blob:; "
    "connect-src 'self' https://cloudflareinsights.com; "
    "font-src 'self' data:; "
    "frame-src 'self' https://challenges.cloudflare.com; "
    "frame-ancestors 'none'; "
    "base-uri 'self'; "
    "form-action 'self'"
)
_MULTI_SLASH_RE = re.compile(r"/{2,}")
_SEEK_HINT_PATH_RE = re.compile(r"^/api/v1/recordings/[^/]+/seek-hint$")
_PLAYBACK_QOE_PATH_RE = re.compile(r"^/api/v1/recordings/[^/]+/playback-qoe$")


def _normalize_api_path(path: str) -> str:
    return _MULTI_SLASH_RE.sub("/", path or "")


def _has_unsafe_api_path(raw_path: str) -> bool:
    if "\\" in raw_path or "\x00" in raw_path:
        return True
    lower = raw_path.lower()
    if any(tok in lower for tok in ("%2e", "%2f", "%5c", "%00")):
        return True
    return any(seg in (".", "..") for seg in raw_path.split("/"))


def _extract_raw_path(scope) -> str:  # noqa: ANN001 - ASGI scope
    raw = scope.get("raw_path")
    if isinstance(raw, (bytes, bytearray)) and raw:
        return raw.decode("latin-1")
    return scope.get("path", "") or ""


async def _send_json_status(send, status_code: int, detail: str) -> None:  # noqa: ANN001
    body = json.dumps({"detail": detail}).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": status_code,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("latin-1")),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


def _decode_header_map(scope) -> dict[str, str]:  # noqa: ANN001 - ASGI scope
    """Decode raw ASGI headers once (lower-cased names) and cache on scope across middlewares."""
    cached = scope.get("_sk_header_map")
    if isinstance(cached, dict):
        return cached
    decoded = {
        name.decode("latin-1").lower(): value.decode("latin-1")
        for name, value in (scope.get("headers") or [])
    }
    scope["_sk_header_map"] = decoded
    return decoded


def _extract_client_ip_from_scope(scope, header_map: dict[str, str]) -> str:  # noqa: ANN001
    """Resolve the true client IP, honoring proxy headers only from trusted proxy peers."""
    from packages.core.net import parse_ip_literal

    client = scope.get("client")
    peer_ip = client[0] if client else ""
    settings = get_settings()
    trust_proxy = bool(getattr(settings, "trust_proxy_headers", False))
    proxy_cidrs = getattr(settings, "trusted_proxy_cidrs", "") or None
    ip = ""
    if is_trusted_proxy_peer(peer_ip, trust_all=trust_proxy, cidrs=proxy_cidrs):
        cf = (header_map.get("cf-connecting-ip") or "").strip()
        if cf:
            cf_parsed = parse_ip_literal(cf)
            if cf_parsed is not None:
                ip = str(cf_parsed)
        if not ip:
            raw_xff = header_map.get("x-forwarded-for", "")
            fallback_ip = ""
            for part in reversed(raw_xff.split(",")):
                parsed_ip = parse_ip_literal(part)
                if parsed_ip is None:
                    continue
                candidate = str(parsed_ip)
                if not fallback_ip:
                    fallback_ip = candidate
                if not is_trusted_proxy_peer(candidate, cidrs=proxy_cidrs):
                    ip = candidate
                    break
            if not ip:
                ip = fallback_ip
    return ip or peer_ip or "unknown"


def extract_client_ip(request) -> str:  # noqa: ANN001 - Starlette/FastAPI Request
    """Extract the verified client IP for audit logs and security telemetry."""
    raw_scope = getattr(request, "scope", None)
    scope: dict = dict(raw_scope) if isinstance(raw_scope, dict) else {}
    if not scope.get("client"):
        client_obj = getattr(request, "client", None)
        client_host = getattr(client_obj, "host", None) if client_obj is not None else None
        if client_host:
            scope["client"] = (client_host, getattr(client_obj, "port", 0) or 0)
    raw_headers = getattr(request, "headers", None)
    if raw_headers is not None:
        header_map = {k.lower(): v for k, v in raw_headers.items()}
    else:
        header_map = _decode_header_map(scope)
    return _extract_client_ip_from_scope(scope, header_map)


class ContextMiddleware:
    def __init__(self, app) -> None:  # noqa: ANN001 - ASGI app
        self.app = app

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        settings = get_settings()
        header_map = _decode_header_map(scope)
        path = scope.get("path", "")
        method = (scope.get("method") or "GET").upper()
        started = time.perf_counter()

        query = parse_qs(scope.get("query_string", b"").decode("latin-1"))
        lang_values = query.get("lang")
        query_lang = lang_values[-1] if lang_values else None
        lang = normalize_lang(
            query_lang or header_map.get("accept-language"),
            default=settings.default_language,
        )

        correlation_id = header_map.get("x-correlation-id") or uuid.uuid4().hex
        state = scope.setdefault("state", {})
        state["lang"] = lang
        state["correlation_id"] = correlation_id
        bind_correlation(correlation_id)

        is_sse = path.startswith("/api/v1/events/stream") or path.startswith("/api/v1/system/logs/stream")
        is_docs = path.startswith("/docs") or path.startswith("/redoc")

        async def send_with_context(message) -> None:  # noqa: ANN001
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 200))
                status_class = f"{status_code // 100}xx"
                try:
                    http_requests_total.labels(method=method, status_class=status_class).inc()
                    if not is_sse and not path.startswith("/media"):
                        http_request_duration_seconds.observe(max(0.0, time.perf_counter() - started))
                except Exception:  # noqa: BLE001
                    pass
                response_headers = MutableHeaders(scope=message)
                response_headers["x-correlation-id"] = correlation_id
                response_headers["content-language"] = lang
                for name, value in _SECURITY_HEADERS:
                    if name not in response_headers:
                        response_headers[name] = value
                if not is_docs and "content-security-policy" not in response_headers:
                    response_headers["content-security-policy"] = _STRICT_CSP
            await send(message)

        try:
            await self.app(scope, receive, send_with_context)
        except Exception as exc:
            try:
                http_requests_total.labels(method=method, status_class="5xx").inc()
            except Exception:  # noqa: BLE001
                pass
            record_error("api", exc, correlation_id=correlation_id, path=path)
            log.error("api.unhandled_exception", path=path, error=str(exc), exc_type=type(exc).__name__)
            raise
        finally:
            clear_context()


_ACTIVE_RATE_LIMITERS: list["RateLimitMiddleware"] = []


def reset_rate_limit_state() -> None:
    """Clear all in-memory rate-limit counters (used between isolated test cases)."""
    for limiter in _ACTIVE_RATE_LIMITERS:
        limiter.reset()


class RateLimitMiddleware:
    """Multi-tier sliding-window rate limiter per client (IP/Token) & route sensitivity.

    Protects the VPS, Auth layer, and Polar.sh payment gateway against brute-force
    and abuse floods while keeping memory strictly bounded via O(1) deques and an
    explicit key cardinality cap.
    """

    _MAX_TRACKED_KEYS: ClassVar[int] = 8192
    _WINDOW_SECONDS: ClassVar[float] = 60.0

    def __init__(self, app) -> None:
        self.app = app
        self._requests: dict[str, deque[float]] = {}
        self._auth_failures: dict[str, deque[float]] = {}
        self._warned_at: dict[str, float] = {}
        self._cleanup_counter = 0
        _ACTIVE_RATE_LIMITERS.append(self)

    def reset(self) -> None:
        self._requests.clear()
        self._auth_failures.clear()
        self._warned_at.clear()
        self._cleanup_counter = 0

    def _get_client_key(self, scope, header_map: dict[str, str]) -> str:
        auth = header_map.get("authorization", "")
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
            if token:
                digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
                return f"token:{digest}"
        node_auth = header_map.get("x-node-auth", "")
        if node_auth:
            digest = hashlib.sha256(node_auth.encode("utf-8")).hexdigest()
            return f"node:{digest}"
        return self._get_ip_key(scope, header_map)

    @staticmethod
    def _get_ip_key(scope, header_map: dict[str, str]) -> str:
        return f"ip:{_extract_client_ip_from_scope(scope, header_map)}"

    @staticmethod
    def _prune_deque(store: dict[str, deque[float]], key: str, cutoff: float) -> deque[float]:
        dq = store.get(key)
        if dq is None:
            return deque()
        while dq and dq[0] < cutoff:
            dq.popleft()
        if not dq:
            store.pop(key, None)
        return dq

    def _record_hit(self, store: dict[str, deque[float]], key: str, now: float, cutoff: float) -> None:
        dq = store.get(key)
        if dq is None:
            if len(store) >= self._MAX_TRACKED_KEYS:
                self._cleanup_store(store, cutoff)
                while len(store) >= self._MAX_TRACKED_KEYS:
                    store.pop(next(iter(store)), None)
            dq = deque()
            store[key] = dq
        else:
            while dq and dq[0] < cutoff:
                dq.popleft()
        dq.append(now)

    @staticmethod
    def _cleanup_store(store: dict[str, deque[float]], cutoff: float) -> None:
        stale_keys = [k for k, dq in store.items() if not dq or dq[-1] < cutoff]
        for k in stale_keys:
            store.pop(k, None)

    def _cleanup_stale(self, now: float, window: float) -> None:
        cutoff = now - window
        self._cleanup_store(self._requests, cutoff)
        self._cleanup_store(self._auth_failures, cutoff)
        stale_warn = [k for k, ts in self._warned_at.items() if ts < cutoff]
        for k in stale_warn:
            self._warned_at.pop(k, None)

    @staticmethod
    def _classify_route(
        method: str,
        path: str,
        header_map: dict[str, str],
        settings,  # noqa: ANN001
        general_limit: int,
    ) -> tuple[str, int, int]:
        """Return (tier_name, per_client_limit, per_ip_limit) for the request."""
        ip_general = max(general_limit, min(general_limit * 5, 900))

        if method == "POST" and path.startswith("/api/v1/billing/webhook/"):
            relay_secret = (getattr(settings, "billing_queue_relay_secret", "") or "").strip()
            provided_relay = (header_map.get("x-sk-queue-relay-secret") or "").strip()
            is_trusted_relay = bool(
                relay_secret and provided_relay and hmac.compare_digest(provided_relay, relay_secret)
            )
            base_wh = max(1, int(getattr(settings, "rate_limit_billing_webhook_per_minute", 45) or 45))
            wh_limit = max(300, base_wh * 6) if is_trusted_relay else base_wh
            return ("billing_webhook", wh_limit, wh_limit)

        if method == "POST" and _PLAYBACK_QOE_PATH_RE.fullmatch(path):
            qoe_client = max(1, int(getattr(settings, "rate_limit_playback_qoe_per_minute", 30) or 30))
            return ("playback_qoe", qoe_client, max(qoe_client * 4, 120))

        if method == "POST" and _SEEK_HINT_PATH_RE.fullmatch(path):
            seek_client = max(general_limit, min(general_limit * 2, 360))
            seek_ip = max(ip_general, min(ip_general * 2, 1200))
            return ("seek_hint", seek_client, seek_ip)

        if method == "POST" and (
            path == "/api/v1/billing/orders"
            or path == "/api/v1/billing/portal"
            or path == "/api/v1/users/me/renew-free"
            or (path.startswith("/api/v1/billing/orders/") and path.endswith("/cancel"))
        ):
            bw = int(getattr(settings, "rate_limit_billing_write_per_minute", 10) or 10)
            if bw > 0:
                per_client = min(general_limit, bw)
                per_ip = min(ip_general, max(bw * 2, 20))
                return ("billing_write", per_client, per_ip)

        is_heavy = (
            (method == "GET" and path.startswith("/api/v1/discovery"))
            or (
                method == "POST"
                and (
                    path in ("/api/v1/targets", "/api/v1/targets/bulk")
                    or (path.startswith("/api/v1/recordings/") and "/export" in path)
                )
            )
        )
        if is_heavy:
            hw = int(getattr(settings, "rate_limit_heavy_requests_per_minute", 30) or 30)
            if hw > 0:
                per_client = min(general_limit, hw)
                per_ip = min(ip_general, max(hw * 3, 60))
                return ("heavy_api", per_client, per_ip)

        return ("api_general", general_limit, ip_general)

    @staticmethod
    async def _send_429(send, detail: str, limit: int, retry_after: int) -> None:  # noqa: ANN001
        retry_clamped = max(1, retry_after)
        reset_epoch = int(time.time()) + retry_clamped
        response_body = json.dumps({"detail": detail}).encode("utf-8")
        await send({
            "type": "http.response.start",
            "status": 429,
            "headers": [
                (b"content-type", b"application/json"),
                (b"retry-after", str(retry_clamped).encode("latin-1")),
                (b"x-ratelimit-limit", str(limit).encode("latin-1")),
                (b"x-ratelimit-remaining", b"0"),
                (b"x-ratelimit-reset", str(reset_epoch).encode("latin-1")),
                (b"content-length", str(len(response_body)).encode("latin-1")),
            ],
        })
        await send({"type": "http.response.body", "body": response_body})

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        raw_path = _extract_raw_path(scope)
        path = _normalize_api_path(scope.get("path", ""))
        if (path.startswith("/api/") or path.startswith("/media/")) and (
            _has_unsafe_api_path(raw_path) or _has_unsafe_api_path(path)
        ):
            await _send_json_status(send, 400, "Invalid request path")
            return
        # Skip non-API routes, health checks, signed media playback, and SSE streams
        if (
            not path.startswith("/api/")
            or path == "/api/healthz"
            or path.startswith("/api/media/")
            or path.startswith("/api/v1/media/")
            or path.startswith("/api/v1/events/stream")
            or path.startswith("/api/v1/system/logs/stream")
        ):
            await self.app(scope, receive, send)
            return

        settings = get_settings()
        limit = settings.rate_limit_api_requests_per_minute
        if limit <= 0:
            await self.app(scope, receive, send)
            return

        method = (scope.get("method") or "GET").upper()
        if method == "OPTIONS":
            await self.app(scope, receive, send)
            return

        header_map = _decode_header_map(scope)
        client_key = self._get_client_key(scope, header_map)
        ip_key = self._get_ip_key(scope, header_map)

        now = time.monotonic()
        window = self._WINDOW_SECONDS
        cutoff = now - window

        self._cleanup_counter += 1
        if self._cleanup_counter >= 200:
            self._cleanup_counter = 0
            self._cleanup_stale(now, window)

        # Edge node data-plane routes: allow authenticated worker traffic (x-node-auth
        # present) without throttling segment/manifest/heartbeat uploads, while STILL
        # enforcing failure lockout per IP across 400/401/403/404/405/422 and never
        # exempting admin /api/v1/nodes management routes.
        _node_dataplane_paths = (
            "/api/v1/nodes/register",
            "/api/v1/nodes/heartbeat",
            "/api/v1/nodes/claim-job",
            "/api/v1/nodes/claim-export-job",
            "/api/v1/nodes/report-progress",
            "/api/v1/nodes/report-export-progress",
            "/api/v1/nodes/finish-job",
            "/api/v1/nodes/fail-export-job",
            "/api/v1/nodes/upload-segment",
            "/api/v1/nodes/upload-manifest",
            "/api/v1/nodes/upload-export-file",
        )
        is_node_dataplane = path in _node_dataplane_paths
        node_auth_hdr = (header_map.get("x-node-auth") or "").strip()
        auth_fail_limit = int(getattr(settings, "rate_limit_auth_failures_per_minute", 30) or 0)
        if is_node_dataplane and len(node_auth_hdr) >= 8:
            if auth_fail_limit > 0:
                fail_dq = self._prune_deque(self._auth_failures, ip_key, cutoff)
                if len(fail_dq) >= auth_fail_limit:
                    retry_after = int(window - (now - fail_dq[0])) if fail_dq else 60
                    detail = (
                        f"Rate limit exceeded. Too many failed authentication attempts "
                        f"(maximum {auth_fail_limit} per minute). Please retry after {max(1, retry_after)}s."
                    )
                    await self._send_429(send, detail, auth_fail_limit, retry_after)
                    return

            async def send_node_auth_track(message) -> None:  # noqa: ANN001
                if message["type"] == "http.response.start":
                    status_code = int(message.get("status", 200))
                    # Note: 404/409 on exact _node_dataplane_paths can only occur AFTER
                    # require_node_auth succeeds (e.g. a valid node sweeping an already-closed
                    # session), so never count them as auth brute-force failures.
                    if status_code in (400, 401, 403, 405, 422) and auth_fail_limit > 0:
                        self._record_hit(
                            self._auth_failures, ip_key, time.monotonic(), time.monotonic() - window
                        )
                await send(message)

            await self.app(scope, receive, send_node_auth_track)
            return

        tier_name, per_client_limit, per_ip_limit = self._classify_route(
            method, path, header_map, settings, limit
        )

        # Build bucket checks: always enforce tier bucket + general API bucket,
        # except isolated tiers (billing_webhook, seek_hint) that must never starve general API traffic.
        if tier_name == "billing_webhook":
            buckets = [(f"{tier_name}:{ip_key}", per_ip_limit)]
        elif tier_name in ("seek_hint", "playback_qoe"):
            buckets = [(f"{tier_name}:{client_key}", per_client_limit)]
            if ip_key != client_key:
                buckets.append((f"{tier_name}:{ip_key}", per_ip_limit))
        elif tier_name == "api_general":
            buckets = [(client_key, per_client_limit)]
            if ip_key != client_key:
                buckets.append((ip_key, per_ip_limit))
        else:
            buckets = [(f"{tier_name}:{client_key}", per_client_limit)]
            if ip_key != client_key:
                buckets.append((f"{tier_name}:{ip_key}", per_ip_limit))
            buckets.append((client_key, limit))
            if ip_key != client_key:
                buckets.append((ip_key, max(limit, min(limit * 5, 900))))

        min_remaining: int | None = None
        primary_limit = per_client_limit
        earliest_ts = now

        for key, bucket_limit in buckets:
            dq = self._prune_deque(self._requests, key, cutoff)
            if len(dq) >= bucket_limit:
                retry_after = int(window - (now - dq[0])) if dq else 60
                if now - self._warned_at.get(key, 0.0) >= 15.0:
                    if len(self._warned_at) >= self._MAX_TRACKED_KEYS:
                        self._warned_at.pop(next(iter(self._warned_at)), None)
                    self._warned_at[key] = now
                    log.warning(
                        "security.rate_limit_exceeded",
                        tier=tier_name,
                        path=path,
                        method=method,
                        limit=bucket_limit,
                        retry_after=max(1, retry_after),
                    )
                detail = (
                    f"Rate limit exceeded. Maximum {bucket_limit} requests per minute. "
                    f"Please retry after {max(1, retry_after)}s."
                )
                await self._send_429(send, detail, bucket_limit, retry_after)
                return
            rem = max(0, bucket_limit - len(dq) - 1)
            if min_remaining is None or rem < min_remaining:
                min_remaining = rem
                primary_limit = bucket_limit
                earliest_ts = dq[0] if dq else now

        # Auth-failure brute-force lockout per IP (triggers on repeated 401 responses)
        if auth_fail_limit > 0 and tier_name != "billing_webhook":
            fail_dq = self._prune_deque(self._auth_failures, ip_key, cutoff)
            if len(fail_dq) >= auth_fail_limit:
                retry_after = int(window - (now - fail_dq[0])) if fail_dq else 60
                if now - self._warned_at.get(f"auth:{ip_key}", 0.0) >= 15.0:
                    if len(self._warned_at) >= self._MAX_TRACKED_KEYS:
                        self._warned_at.pop(next(iter(self._warned_at)), None)
                    self._warned_at[f"auth:{ip_key}"] = now
                    log.warning(
                        "security.auth_bruteforce_throttled",
                        path=path,
                        limit=auth_fail_limit,
                        retry_after=max(1, retry_after),
                    )
                detail = (
                    f"Rate limit exceeded. Too many failed authentication attempts "
                    f"(maximum {auth_fail_limit} per minute). Please retry after {max(1, retry_after)}s."
                )
                await self._send_429(send, detail, auth_fail_limit, retry_after)
                return

        for key, _bucket_limit in buckets:
            self._record_hit(self._requests, key, now, cutoff)

        remaining_val = 0 if min_remaining is None else min_remaining
        reset_epoch = int(time.time() + max(1.0, window - (now - earliest_ts)))

        async def send_with_ratelimit(message) -> None:  # noqa: ANN001
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 200))
                if status_code == 401 and auth_fail_limit > 0 and tier_name != "billing_webhook":
                    self._record_hit(self._auth_failures, ip_key, time.monotonic(), time.monotonic() - window)
                headers = MutableHeaders(scope=message)
                headers["x-ratelimit-limit"] = str(primary_limit)
                headers["x-ratelimit-remaining"] = str(remaining_val)
                headers["x-ratelimit-reset"] = str(reset_epoch)
            await send(message)

        await self.app(scope, receive, send_with_ratelimit)


class _UploadTooLargeError(Exception):
    """Internal signal raised when streamed request body exceeds route byte limit."""


class NodeUploadLimitMiddleware:
    """Reject oversized node uploads (both declared Content-Length and chunked streams)."""

    _LIMITS: ClassVar[dict[str, int]] = {
        "/api/v1/nodes/upload-segment": 65 * 1024 * 1024,
        "/api/v1/nodes/upload-export-file": 1025 * 1024 * 1024,
        "/api/v1/nodes/upload-manifest": 3 * 1024 * 1024,
    }

    def __init__(self, app) -> None:  # noqa: ANN001
        self.app = app

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        raw_path = _extract_raw_path(scope)
        norm_path = _normalize_api_path(scope.get("path", ""))
        if (norm_path.startswith("/api/") or norm_path.startswith("/media/")) and (
            _has_unsafe_api_path(raw_path) or _has_unsafe_api_path(norm_path)
        ):
            await _send_json_status(send, 400, "Invalid request path")
            return

        max_bytes = self._LIMITS.get(norm_path)
        if max_bytes is None:
            await self.app(scope, receive, send)
            return

        headers = {k.lower(): v for k, v in scope.get("headers", [])}
        raw_length = headers.get(b"content-length")
        if raw_length:
            try:
                too_large = int(raw_length) > max_bytes
            except ValueError:
                too_large = True
            if too_large:
                await _send_json_status(send, 413, "Upload too large")
                return

        received_bytes = 0
        response_started = False

        async def limited_receive():  # noqa: ANN202
            nonlocal received_bytes
            message = await receive()
            if message.get("type") == "http.request":
                chunk = message.get("body") or b""
                received_bytes += len(chunk)
                if received_bytes > max_bytes:
                    raise _UploadTooLargeError()
            return message

        async def tracking_send(message) -> None:  # noqa: ANN001
            nonlocal response_started
            if message.get("type") == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, limited_receive, tracking_send)
        except _UploadTooLargeError:
            if not response_started:
                await _send_json_status(send, 413, "Upload too large")


_GEO_BYPASS_MAX_SKEW_SECONDS = 60
_GEO_EXEMPT_PATHS = frozenset({"/healthz", "/api/healthz", "/readyz", "/metrics"})
# Operator infrastructure / provider callbacks that authenticate by their own
# credential and must keep working on direct origin traffic: edge nodes
# (per-node token) and billing webhooks (provider signature).
_GEO_EXEMPT_PREFIXES = ("/api/v1/nodes/", "/api/v1/billing/webhook/")
_ISO_COUNTRY_RE = re.compile(r"^[A-Z]{2}$")


def parse_blocked_countries(raw: str | None) -> frozenset[str]:
    if not raw:
        return frozenset()
    out: set[str] = set()
    for part in raw.split(","):
        code = part.strip().upper()
        if _ISO_COUNTRY_RE.fullmatch(code):
            out.add(code)
    return frozenset(out)


def verify_origin_geo_bypass_token(token: str | None, secret: str) -> bool:
    """Verify short-lived HMAC token attached by Cloudflare Worker for authorized operator bypass."""
    if not token or not secret:
        return False
    raw = token.strip()
    if "." not in raw:
        return False
    ts_str, sig = raw.split(".", 1)
    if not ts_str.isdigit() or len(sig) != 64:
        return False
    try:
        ts = int(ts_str)
    except ValueError:
        return False
    if abs(int(time.time()) - ts) > _GEO_BYPASS_MAX_SKEW_SECONDS:
        return False
    expected = hmac.new(
        secret.encode("utf-8"),
        f"geo-bypass:{ts}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(sig.lower(), expected.lower())


class GeoBlockMiddleware:
    """Defense-in-depth territorial block (HTTP 451) enforcing `BLOCKED_COUNTRIES` on direct origin traffic.

    Honors Cloudflare's `CF-IPCountry` header only when received from a trusted proxy peer.
    Operator requests explicitly authorized by Cloudflare Worker bypass carry a short-lived
    HMAC-SHA256 `X-SK-Geo-Bypass` header signed with `SECRET_KEY`.
    """

    def __init__(self, app) -> None:  # noqa: ANN001 - ASGI app
        self.app = app

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = _normalize_api_path(scope.get("path", ""))
        if path in _GEO_EXEMPT_PATHS or path.startswith(_GEO_EXEMPT_PREFIXES):
            await self.app(scope, receive, send)
            return

        settings = get_settings()
        blocked = parse_blocked_countries(getattr(settings, "blocked_countries", ""))
        if not blocked:
            await self.app(scope, receive, send)
            return

        client = scope.get("client")
        peer_ip = client[0] if client else ""
        # Internal export/storyboard ffmpeg fetches HMAC-signed /media URLs
        # over loopback (127.0.0.1:api_internal_port) with no country signal;
        # the signed URL is the credential, so loopback media is exempt.
        # External peers still fail closed below.
        if path.startswith("/media/") and (
            peer_ip in ("127.0.0.1", "::1", "localhost") or peer_ip.startswith("127.")
        ):
            await self.app(scope, receive, send)
            return
        trust_proxy = bool(getattr(settings, "trust_proxy_headers", False))
        proxy_cidrs = getattr(settings, "trusted_proxy_cidrs", "") or None
        header_map = _decode_header_map(scope)
        if not is_trusted_proxy_peer(peer_ip, trust_all=trust_proxy, cidrs=proxy_cidrs):
            # Fail closed: direct origin traffic that bypassed the edge has
            # no trustworthy country signal, so it cannot prove it is
            # outside the blocked set. Only a valid Worker-signed bypass
            # token (or the exempt infra paths above) gets through.
            bypass_token = header_map.get("x-sk-geo-bypass")
            if verify_origin_geo_bypass_token(bypass_token, settings.secret_key):
                await self.app(scope, receive, send)
                return
            country = "XX"
        else:
            country = (header_map.get("cf-ipcountry") or "").strip().upper()
            if country and country not in blocked:
                await self.app(scope, receive, send)
                return
            if not country:
                # Trusted proxy but no country assertion: same fail-closed
                # reasoning unless the Worker signed a bypass.
                bypass_token = header_map.get("x-sk-geo-bypass")
                if verify_origin_geo_bypass_token(bypass_token, settings.secret_key):
                    await self.app(scope, receive, send)
                    return
                country = "XX"

        bypass_token = header_map.get("x-sk-geo-bypass")
        if verify_origin_geo_bypass_token(bypass_token, settings.secret_key):
            await self.app(scope, receive, send)
            return

        body = json.dumps(
            {
                "detail": "StreamKeeper is currently not available in your country or region.",
                "code": "region_blocked",
                "country": country,
            }
        ).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": 451,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"content-length", str(len(body)).encode("latin-1")),
                    (b"cache-control", b"no-store"),
                    (b"x-streamkeeper-geo-block", country.encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})

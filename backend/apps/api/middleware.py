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
import ipaddress
import json
import time
import uuid
from urllib.parse import parse_qs

from starlette.datastructures import MutableHeaders

from packages.core.alerts import record_error
from packages.core.i18n import normalize_lang
from packages.core.logging import bind_correlation, clear_context, get_logger
from packages.core.metrics import http_request_duration_seconds, http_requests_total
from packages.core.settings import get_settings

log = get_logger("api.middleware")

_SECURITY_HEADERS = (
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    ("permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()"),
    ("x-permitted-cross-domain-policies", "none"),
)
_STRICT_CSP = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https:; "
    "media-src 'self' blob:; "
    "connect-src 'self' https://*.auth0.com; "
    "font-src 'self' data:; "
    "frame-ancestors 'none'; "
    "base-uri 'self'; "
    "form-action 'self'"
)


def _is_trusted_proxy_peer(peer_ip: str | None, trust_all: bool) -> bool:
    if trust_all:
        return True
    if not peer_ip:
        return False
    try:
        ip = ipaddress.ip_address(peer_ip.strip())
        return ip.is_loopback or ip.is_private
    except ValueError:
        return peer_ip.strip().lower() in ("localhost", "testclient", "caddy")


def _decode_header_map(scope) -> dict[str, str]:  # noqa: ANN001 - ASGI scope
    """Decode raw ASGI headers once (lower-cased names) for per-request lookups."""
    return {
        name.decode("latin-1").lower(): value.decode("latin-1")
        for name, value in (scope.get("headers") or [])
    }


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


class RateLimitMiddleware:
    """Sliding-window rate limiter per client (IP/Token) to protect 1GB VPS."""

    def __init__(self, app) -> None:
        self.app = app
        self._requests: dict[str, list[float]] = {}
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
        client = scope.get("client")
        peer_ip = client[0] if client else ""
        trust_proxy = bool(getattr(get_settings(), "trust_proxy_headers", False))
        ip = ""
        if _is_trusted_proxy_peer(peer_ip, trust_proxy):
            ip = (
                header_map.get("cf-connecting-ip")
                or header_map.get("x-forwarded-for", "").split(",")[0].strip()
            )
        if not ip:
            ip = peer_ip or "unknown"
        return f"ip:{ip}"

    def _cleanup_stale(self, now: float, window: float) -> None:
        cutoff = now - window
        stale_keys = [k for k, ts_list in self._requests.items() if not ts_list or ts_list[-1] < cutoff]
        for k in stale_keys:
            self._requests.pop(k, None)

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        path = scope.get("path", "")
        # Bỏ qua health check, media streaming, SSE streams và edge worker nodes
        if (
            not path.startswith("/api/")
            or path.startswith("/api/v1/events")
            or path.startswith("/api/v1/system/logs/stream")
            or path.startswith("/api/v1/nodes")
            or path.startswith("/media")
            or path == "/healthz"
        ):
            await self.app(scope, receive, send)
            return

        settings = get_settings()
        limit = settings.rate_limit_api_requests_per_minute
        if limit <= 0:
            await self.app(scope, receive, send)
            return

        header_map = _decode_header_map(scope)
        client_key = self._get_client_key(scope, header_map)

        now = time.monotonic()
        window = 60.0
        cutoff = now - window

        self._cleanup_counter += 1
        if self._cleanup_counter >= 200:
            self._cleanup_counter = 0
            self._cleanup_stale(now, window)

        ip_key = self._get_ip_key(scope, header_map)
        # The per-token bucket preserves account fairness. A separate, more
        # generous per-IP bucket prevents rotating invalid bearer strings to
        # evade throttling and bound attacker-controlled limiter cardinality.
        buckets = [(client_key, limit)]
        if ip_key != client_key:
            buckets.append((ip_key, max(limit, min(limit * 5, 900))))

        for key, bucket_limit in buckets:
            history = [ts for ts in self._requests.get(key, []) if ts >= cutoff]
            self._requests[key] = history
            if len(history) >= bucket_limit:
                retry_after = int(window - (now - history[0])) if history else 60
                response_body = json.dumps({
                    "detail": f"Rate limit exceeded. Maximum {bucket_limit} requests per minute. Please retry after {retry_after}s."
                }).encode("utf-8")
                await send({
                    "type": "http.response.start",
                    "status": 429,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"retry-after", str(max(1, retry_after)).encode("latin-1")),
                        (b"content-length", str(len(response_body)).encode("latin-1")),
                    ],
                })
                await send({"type": "http.response.body", "body": response_body})
                return

        for key, _bucket_limit in buckets:
            self._requests[key].append(now)
        await self.app(scope, receive, send)


class NodeUploadLimitMiddleware:
    """Reject oversized declared node uploads before multipart parsing/spooling."""

    _LIMITS = {
        "/api/v1/nodes/upload-segment": 65 * 1024 * 1024,
        "/api/v1/nodes/upload-export-file": 1025 * 1024 * 1024,
        "/api/v1/nodes/upload-manifest": 3 * 1024 * 1024,
    }

    def __init__(self, app) -> None:  # noqa: ANN001
        self.app = app

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] == "http" and scope.get("path") in self._LIMITS:
            headers = {k.lower(): v for k, v in scope.get("headers", [])}
            raw_length = headers.get(b"content-length")
            if raw_length:
                try:
                    too_large = int(raw_length) > self._LIMITS[scope["path"]]
                except ValueError:
                    too_large = True
                if too_large:
                    body = b'{"detail":"Upload too large"}'
                    await send({"type": "http.response.start", "status": 413,
                                "headers": [(b"content-type", b"application/json"),
                                            (b"content-length", str(len(body)).encode())]})
                    await send({"type": "http.response.body", "body": body})
                    return
        await self.app(scope, receive, send)

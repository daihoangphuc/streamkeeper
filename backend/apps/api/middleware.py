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

import uuid
from urllib.parse import parse_qs

from starlette.datastructures import MutableHeaders

from packages.core.i18n import normalize_lang
from packages.core.logging import bind_correlation, clear_context
from packages.core.settings import get_settings

_SECURITY_HEADERS = (
    ("x-content-type-options", "nosniff"),
    ("x-frame-options", "DENY"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    ("permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()"),
)


class ContextMiddleware:
    def __init__(self, app) -> None:  # noqa: ANN001 - ASGI app
        self.app = app

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        settings = get_settings()
        headers = scope.get("headers") or []
        header_map = {name.decode("latin-1").lower(): value.decode("latin-1") for name, value in headers}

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

        async def send_with_context(message) -> None:  # noqa: ANN001
            if message["type"] == "http.response.start":
                response_headers = MutableHeaders(scope=message)
                response_headers["x-correlation-id"] = correlation_id
                response_headers["content-language"] = lang
                for name, value in _SECURITY_HEADERS:
                    if name not in response_headers:
                        response_headers[name] = value
            await send(message)

        try:
            await self.app(scope, receive, send_with_context)
        finally:
            clear_context()

"""Request-scoped context: language selection + correlation id.

Language priority: ?lang= query > Accept-Language header > DEFAULT_LANGUAGE env.
"""
from __future__ import annotations

import uuid

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request

from packages.core.i18n import normalize_lang
from packages.core.logging import bind_correlation, clear_context
from packages.core.settings import get_settings


class ContextMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        settings = get_settings()
        query_lang = request.query_params.get("lang")
        header_lang = request.headers.get("accept-language")
        lang = normalize_lang(query_lang or header_lang, default=settings.default_language)
        request.state.lang = lang

        correlation_id = request.headers.get("x-correlation-id") or uuid.uuid4().hex
        request.state.correlation_id = correlation_id
        bind_correlation(correlation_id)
        try:
            response = await call_next(request)
        finally:
            clear_context()
        response.headers["x-correlation-id"] = correlation_id
        response.headers["content-language"] = lang
        response.headers.setdefault("x-content-type-options", "nosniff")
        response.headers.setdefault("x-frame-options", "DENY")
        response.headers.setdefault("referrer-policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()")
        return response


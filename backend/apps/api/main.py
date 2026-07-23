"""FastAPI application: stateless CRUD + auth, no platform-specific logic."""
from __future__ import annotations

from fastapi import FastAPI

from apps.api.middleware import ContextMiddleware
from apps.api.routers import (
    events,
    health,
    media,
    platforms,
    recordings,
    sessions,
    targets,
    webhooks,
)
from packages.core.logging import configure_logging
from packages.core.settings import get_settings

configure_logging()
settings = get_settings()

is_prod = settings.env == "production"

app = FastAPI(
    title="StreamKeeper API",
    version="1.0.0",
    description="Multi-platform live-stream auto-recorder (TikTok-first). EN/VI.",
    docs_url=None if is_prod else "/docs",
    redoc_url=None if is_prod else "/redoc",
    openapi_url=None if is_prod else "/openapi.json",
)
app.add_middleware(ContextMiddleware)
app.include_router(health.router)
app.include_router(platforms.router)
app.include_router(targets.router)
app.include_router(sessions.router)
app.include_router(recordings.router)
app.include_router(webhooks.router)
app.include_router(media.router)
app.include_router(events.router)


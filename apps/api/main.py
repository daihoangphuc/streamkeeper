"""FastAPI application: stateless CRUD + auth, no platform-specific logic.

Serves the single-page StreamKeeper dashboard (EN/VI) at ``/`` with its static
assets under ``/assets``, plus the auto-generated OpenAPI docs at ``/docs``.
The SPA is framework-free (vanilla ES modules) and talks to the same-origin
REST API using a Bearer API key, so no CORS layer is required.
"""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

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

app = FastAPI(
    title="StreamKeeper API",
    version="1.0.0",
    description="Multi-platform live-stream auto-recorder (TikTok-first). EN/VI.",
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

_FRONTEND_DIR = Path(__file__).resolve().parents[2] / "frontend"
_ASSETS_DIR = _FRONTEND_DIR / "assets"
_INDEX = _FRONTEND_DIR / "index.html"

if _ASSETS_DIR.is_dir():
    app.mount("/assets", StaticFiles(directory=str(_ASSETS_DIR)), name="assets")


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
async def index(request: Request):
    """Serve the SPA shell, injecting the request-scoped default language."""
    lang = getattr(request.state, "lang", settings.default_language)
    html = _INDEX.read_text(encoding="utf-8")
    html = html.replace("__DEFAULT_LANG__", lang)
    html = html.replace("__APP_VERSION__", app.version)
    return HTMLResponse(html)

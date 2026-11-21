"""Liveness, readiness, and Prometheus metrics."""
from __future__ import annotations

import time

from fastapi import APIRouter
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from sqlalchemy import text

from packages.core.logging import get_logger
from packages.db.session import engine

router = APIRouter(tags=["health"])
log = get_logger("api.health")
_last_degraded_log_time = 0.0
_last_no_users_log_time = 0.0


@router.get("/healthz", include_in_schema=False)
async def healthz():
    global _last_degraded_log_time
    global _last_no_users_log_time
    try:
        async with engine.connect() as conn:
            result = await conn.execute(text("SELECT COUNT(*) FROM users LIMIT 1"))
            row = result.fetchone()
            n = row[0] if row else 0
            if n >= 1:
                return {"status": "ok", "users": n}
            now = time.time()
            if now - _last_no_users_log_time >= 30.0:
                log.warning("healthz.no_users")
                _last_no_users_log_time = now
            return {"status": "ok", "users": 0, "warning": "no users provisioned"}
    except Exception as exc:  # noqa: BLE001
        reason = str(exc)
        now = time.time()
        if now - _last_degraded_log_time >= 30.0:
            log.warning("healthz.degraded", reason=reason)
            _last_degraded_log_time = now
        return JSONResponse({"status": "degraded", "reason": reason}, status_code=503)


@router.get("/api/healthz", include_in_schema=False)
async def healthz_via_api():
    """Alias so Caddy's `/api/*` reverse_proxy path answers the liveness JSON.

    The health router is mounted without a prefix (`apps/api/main.py:114`), so
    `/healthz` lives at root and an external `/api/healthz` used to 404. Ops
    healthcheck #6 probes that path through Caddy and needs a real JSON body to
    tell a working proxy apart from an SPA fallback (200 HTML) or 502/503.
    """
    return await healthz()


@router.get("/readyz", include_in_schema=False)
async def readyz():
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as exc:  # noqa: BLE001
        return JSONResponse({"status": "not_ready", "error": str(exc)}, status_code=503)
    return {"status": "ready"}


@router.get("/metrics", include_in_schema=False)
async def metrics():
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

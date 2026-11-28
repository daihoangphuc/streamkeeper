"""Liveness, readiness, and Prometheus metrics."""
from __future__ import annotations

import hmac
import ipaddress
import json
import os
import shutil
import time
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import authenticate_credential
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.session import engine, get_session

router = APIRouter(tags=["health"])
log = get_logger("api.health")
_last_degraded_log_time = 0.0
_last_no_users_log_time = 0.0


def _is_internal_peer(host: str | None) -> bool:
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host.strip())
        return ip.is_loopback or ip.is_private
    except ValueError:
        return host.strip().lower() in ("localhost", "api", "testclient")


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
        public_reason = "database_unavailable" if get_settings().env == "production" else reason
        return JSONResponse({"status": "degraded", "reason": public_reason}, status_code=503)


@router.get("/api/healthz", include_in_schema=False)
async def healthz_via_api():
    """Alias so Caddy/Gateway's `/api/*` reverse_proxy path answers the liveness JSON."""
    return await healthz()


@router.get("/readyz", include_in_schema=False)
async def readyz():
    settings = get_settings()
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as exc:  # noqa: BLE001
        log.warning("readyz.db_failed", error=str(exc))
        return JSONResponse({"status": "not_ready", "reason": "database_unavailable"}, status_code=503)

    scratch = Path(getattr(settings, "recorder_local_scratch_dir", "/data/tmp"))
    probe = scratch if scratch.exists() else scratch.parent
    disk_free_gb = None
    if probe.exists():
        try:
            disk_free_gb = round(shutil.disk_usage(probe).free / (1024**3), 2)
            if disk_free_gb < 0.25:
                return JSONResponse(
                    {"status": "not_ready", "reason": "low_disk_space", "disk_free_gb": disk_free_gb},
                    status_code=503,
                )
        except OSError:
            pass

    hb_path = Path(getattr(settings, "worker_heartbeat_path", "/data/tmp/.worker_heartbeat"))
    worker_age: float | None = None
    if hb_path.exists():
        try:
            data = json.loads(hb_path.read_text(encoding="utf-8"))
            ts = float(data.get("ts", 0.0))
            worker_age = round(max(0.0, time.time() - ts), 1)
            if settings.env == "production" and worker_age > 180.0:
                return JSONResponse(
                    {
                        "status": "not_ready",
                        "reason": "worker_heartbeat_stale",
                        "worker_heartbeat_age_seconds": worker_age,
                    },
                    status_code=503,
                )
        except (OSError, ValueError, TypeError):
            pass

    payload: dict[str, object] = {"status": "ready"}
    if disk_free_gb is not None:
        payload["disk_free_gb"] = disk_free_gb
    if worker_age is not None:
        payload["worker_heartbeat_age_seconds"] = worker_age
    return payload


@router.get("/metrics", include_in_schema=False)
async def metrics(request: Request, session: AsyncSession = Depends(get_session)):
    settings = get_settings()
    if settings.env == "production":
        auth_hdr = request.headers.get("authorization", "")
        authorized = False
        if auth_hdr.lower().startswith("bearer "):
            raw_token = auth_hdr[7:].strip()
            metrics_token = (getattr(settings, "metrics_bearer_token", "") or "").strip()
            if metrics_token and raw_token and hmac.compare_digest(raw_token, metrics_token):
                authorized = True
            elif raw_token:
                try:
                    user, _ = await authenticate_credential(session, raw_token)
                    email = (user.email or "").strip().lower()
                    if user.role in ("owner", "admin") or email in settings.admin_emails_set:
                        authorized = True
                except HTTPException:
                    authorized = False
        else:
            forwarded = bool(
                request.headers.get("x-forwarded-for") or request.headers.get("cf-connecting-ip")
            )
            peer_host = request.client.host if request.client else None
            if not forwarded and _is_internal_peer(peer_host):
                authorized = True

        if not authorized:
            raise HTTPException(status_code=401, detail="Unauthorized metrics access")

    # Keep scratch disk gauge fresh even when API is scraped independently of worker
    scratch = Path(getattr(settings, "recorder_local_scratch_dir", os.getcwd()))
    probe = scratch if scratch.exists() else Path(os.getcwd())
    try:
        from packages.core.metrics import disk_free_bytes

        disk_free_bytes.set(shutil.disk_usage(probe).free)
    except OSError:
        pass
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

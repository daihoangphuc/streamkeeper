"""Liveness, readiness, and Prometheus metrics."""
from __future__ import annotations

import asyncio
import hmac
import os
import shutil
import time
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import authenticate_credential, is_admin_user
from apps.api.runtime_probes import (
    get_worker_heartbeat_path,
    probe_disk_free_gb_sync,
    read_worker_heartbeat_age_sync,
)
from packages.core.logging import get_logger
from packages.core.net import is_trusted_proxy_peer
from packages.core.settings import get_settings
from packages.db.session import engine, get_session

router = APIRouter(tags=["health"])
log = get_logger("api.health")
_last_degraded_log_time = 0.0
_last_no_users_log_time = 0.0


def _is_internal_peer(host: str | None) -> bool:
    if not host:
        return False
    if host.strip().lower() == "api":
        return True
    return is_trusted_proxy_peer(host, trust_all=False)


def _disk_free_bytes_sync(scratch_dir: str) -> int:
    scratch = Path(scratch_dir)
    probe = scratch if scratch.exists() else Path(os.getcwd())
    return shutil.disk_usage(probe).free


@router.get("/healthz", include_in_schema=False)
async def healthz():
    global _last_degraded_log_time
    global _last_no_users_log_time
    is_prod = get_settings().env == "production"
    try:
        async with engine.connect() as conn:
            if is_prod:
                result = await conn.execute(text("SELECT 1 FROM users LIMIT 1"))
                has_user = result.fetchone() is not None
                if not has_user:
                    now = time.time()
                    if now - _last_no_users_log_time >= 30.0:
                        log.warning("healthz.no_users")
                        _last_no_users_log_time = now
                return {"status": "ok"}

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
        public_reason = "database_unavailable" if is_prod else reason
        return JSONResponse({"status": "degraded", "reason": public_reason}, status_code=503)


@router.get("/api/healthz", include_in_schema=False)
async def healthz_via_api():
    """Alias so Caddy/Gateway's `/api/*` reverse_proxy path answers the liveness JSON."""
    return await healthz()


@router.get("/readyz", include_in_schema=False)
async def readyz():
    settings = get_settings()
    is_prod = settings.env == "production"
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as exc:  # noqa: BLE001
        log.warning("readyz.db_failed", error=str(exc))
        return JSONResponse({"status": "not_ready", "reason": "database_unavailable"}, status_code=503)

    scratch_dir = getattr(settings, "recorder_local_scratch_dir", "/data/tmp")
    disk_free_gb = await asyncio.to_thread(probe_disk_free_gb_sync, scratch_dir)
    if disk_free_gb is not None and disk_free_gb < 0.25:
        err_payload: dict[str, object] = {"status": "not_ready", "reason": "low_disk_space"}
        if not is_prod:
            err_payload["disk_free_gb"] = disk_free_gb
        return JSONResponse(err_payload, status_code=503)

    worker_age = await asyncio.to_thread(
        read_worker_heartbeat_age_sync, get_worker_heartbeat_path(settings)
    )
    if worker_age is not None and is_prod and worker_age > 180.0:
        return JSONResponse(
            {"status": "not_ready", "reason": "worker_heartbeat_stale"},
            status_code=503,
        )

    payload: dict[str, object] = {"status": "ready"}
    if not is_prod:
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
                    from apps.api.auth import is_configured_super_admin

                    if is_admin_user(user) and (
                        not getattr(user, "is_suspended", False)
                        or is_configured_super_admin(user)
                    ):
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
    scratch_dir = getattr(settings, "recorder_local_scratch_dir", os.getcwd())
    try:
        from packages.core.metrics import disk_free_bytes

        free_bytes = await asyncio.to_thread(_disk_free_bytes_sync, scratch_dir)
        disk_free_bytes.set(free_bytes)
    except OSError:
        pass
    return Response(generate_latest(), media_type=CONTENT_TYPE_LATEST)

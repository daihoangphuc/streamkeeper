"""API endpoints for Distributed Edge Worker Nodes & Fleet Management."""
from __future__ import annotations

import asyncio
import hashlib
import os
import re
import secrets
import shutil
import tempfile
import time
import uuid
import weakref
from datetime import timedelta
from typing import Any, NamedTuple

import httpx
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    Header,
    HTTPException,
    Request,
    status,
)
from sqlalchemy import case, delete, func, or_, select, update
from sqlalchemy.exc import TimeoutError as _SATimeoutError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import UploadFile as StarletteUploadFile

from apps.api.auth import require_role
from apps.api.export_jobs import export_jobs
from apps.api.routers._node_scheduler import (
    PAAS_BASE_CLAIM_POLL_SECONDS as _PAAS_BASE_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    PAAS_MAX_CLAIM_POLL_SECONDS as _PAAS_MAX_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    PAAS_STEP_CLAIM_POLL_SECONDS as _PAAS_STEP_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    SMOL_BASE_CLAIM_POLL_SECONDS as _SMOL_BASE_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    SMOL_MAX_CLAIM_POLL_SECONDS as _SMOL_MAX_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    SMOL_STEP_CLAIM_POLL_SECONDS as _SMOL_STEP_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    TIER_LABELS,
    TIER_PRIMARY_VPS,
    build_node_scheduling_state,
    classify_node_tier,
    compute_tier_share_map,
    evaluate_claim_fairness,
    is_active_claimer,
    is_region_compatible,
    record_claim_poll,
)
from apps.api.routers._node_scheduler import (
    VPS_DEFAULT_CLAIM_POLL_SECONDS as _VPS_DEFAULT_CLAIM_POLL_SECONDS,
)
from apps.api.routers._node_scheduler import (
    is_paas_worker_node as _is_paas_worker_node,
)
from apps.api.routers._node_scheduler import (
    is_smol_worker_node as _is_smol_worker_node,
)
from apps.api.routers._nodes_schemas import (
    ClaimJobRequest,
    CompleteExportJobRequest,
    ExportFailRequest,
    ExportJobClaimRequest,
    ExportProgressRequest,
    FinishJobRequest,
    NodeActiveSessionItem,
    NodeDetailResponse,
    NodeHeartbeatRequest,
    NodeRegisterRequest,
    NodeResponse,
    NodeSchedulerInfo,
    NodeUpdateRequest,
    ProgressReportRequest,
    RefreshStreamRequest,
)
from apps.api.routers._nodes_stream import (
    DEFAULT_STREAM_HEADERS,
    renditions_to_candidates,
    resolve_session_stream_candidates,
)
from packages.core.hls import validate_safe_hls_manifest
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import (
    EdgeNodeToken,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    WorkerNode,
)
from packages.db.session import (
    SessionFactory,
    get_session,
    is_sqlite_busy_error,
    retry_on_sqlite_busy,
    session_scope,
    storage_key_prefix_filter,
    write_session_scope,
)
from packages.storage.telegram_client import (
    TelegramAPIError,
    TelegramCircuitOpenError,
    TelegramFloodWaitError,
)

log = get_logger("api.nodes")
router = APIRouter(prefix="/api/v1/nodes", tags=["nodes"])

_DEFAULT_STREAM_HEADERS = DEFAULT_STREAM_HEADERS
_renditions_to_candidates = renditions_to_candidates
_SEG_FILENAME_RE = re.compile(
    r"^(seg_\d{5,8}(?:_(?:part\d+|p\d+))?\.(?:ts|m4s)|init(?:_\d{5,8})?\.mp4|thumb\.(?:jpg|jpeg|webp|png))$"
)
_UPLOAD_INGRESS_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)


def _get_upload_ingress_semaphore() -> asyncio.Semaphore:
    """Bound concurrent Edge Node segment uploads entering the 256 MB API container.

    Each admitted upload holds one tempfile (up to 64 MiB on disk) for the
    whole Telegram upload, while the Telegram semaphore only lets
    ``telegram_upload_concurrency`` (default 4) through at once. Ingress is
    therefore upload_concurrency + 1 = 5 by default (down from 8): one
    request may wait with its file on disk, the rest get fast 429
    backpressure and retry cleanly instead of piling up tempfiles.
    """
    loop = asyncio.get_running_loop()
    sem = _UPLOAD_INGRESS_SEMS.get(loop)
    if sem is None:
        settings = get_settings()
        upload_conc = max(1, int(getattr(settings, "telegram_upload_concurrency", 4) or 4))
        sem = asyncio.Semaphore(max(2, upload_conc + 1))
        _UPLOAD_INGRESS_SEMS[loop] = sem
    return sem

_NODE_RATE: dict[str, list[float]] = {}
# Break the heartbeat->salvage->re-dispatch positive-feedback loop: throttle
# salvage attempts per session and cap total re-dispatches before failing closed.
_SALVAGE_LAST_ATTEMPT: dict[str, float] = {}
_SALVAGE_COOLDOWN_SECONDS = 120.0
_MAX_SALVAGE_REDISPATCH = 3
_NODE_SCOPES = ["heartbeat", "jobs", "progress", "upload", "export"]
# Export remux is reserved for tier-1 nodes (see claim_export_job), so tokens
# issued to PaaS/Smol nodes do not carry the export scope at all.
_NODE_SCOPES_NO_EXPORT = ["heartbeat", "jobs", "progress", "upload"]
_NODE_TOKEN_TTL = timedelta(days=90)
_NODE_TOKEN_RENEW_THRESHOLD = timedelta(days=45)
# Absolute credential lifetime: sliding renewal never extends a token past
# created_at + 180 days; an admin must rotate-token after that. Bounds the
# blast radius of a leaked node token while keeping unattended nodes alive
# for two full TTL windows between rotations.
_NODE_TOKEN_ABSOLUTE_TTL = timedelta(days=180)


def _scopes_for_node(node_name: str | None, admin_tier: int | None) -> list[str]:
    tier = classify_node_tier(node_name, admin_tier=admin_tier)
    return list(_NODE_SCOPES if tier == TIER_PRIMARY_VPS else _NODE_SCOPES_NO_EXPORT)


def _node_token_absolute_deadline(token_row: Any) -> Any:
    created_at = as_utc(getattr(token_row, "created_at", None))
    return created_at + _NODE_TOKEN_ABSOLUTE_TTL if created_at is not None else None


def _maybe_slide_node_token_expiry(token_row: Any, now_utc: Any) -> bool:
    """Slide an active token's expiry forward once past its halfway mark,
    capped at the absolute deadline (created_at + 180 days)."""
    expires_at = as_utc(token_row.expires_at)
    if expires_at is None or (expires_at - now_utc) >= _NODE_TOKEN_RENEW_THRESHOLD:
        return False
    candidate = now_utc + _NODE_TOKEN_TTL
    deadline = _node_token_absolute_deadline(token_row)
    if deadline is not None:
        candidate = min(candidate, deadline)
    if candidate <= expires_at:
        return False
    token_row.expires_at = candidate
    return True

__all__ = [
    "AuthenticatedNode",
    "ClaimJobRequest",
    "ExportFailRequest",
    "ExportJobClaimRequest",
    "ExportProgressRequest",
    "FinishJobRequest",
    "NodeActiveSessionItem",
    "NodeDetailResponse",
    "NodeHeartbeatRequest",
    "NodeRegisterRequest",
    "NodeResponse",
    "NodeUpdateRequest",
    "ProgressReportRequest",
    "RefreshStreamRequest",
    "get_settings",
    "require_node_auth",
    "router",
]


class AuthenticatedNode:
    def __init__(self, node: WorkerNode, scopes: list[str]):
        self.node = node
        self.scopes = scopes


def _normalized_hls_container() -> str:
    raw = (getattr(get_settings(), "hls_container", "ts") or "ts").strip().lower()
    return "fmp4" if raw in ("fmp4", "cmaf", "m4s") else "ts"


async def _recommended_claim_poll_seconds(db: AsyncSession, node: WorkerNode) -> float:
    """Compute tiered claim poll interval: 3s VPS, 12..30s free PaaS, 32..36s Smol metered."""
    is_smol = _is_smol_worker_node(node.node_name, node.hostname, node.system_info)
    is_paas = not is_smol and _is_paas_worker_node(node.node_name, node.hostname, node.system_info)
    if not is_smol and not is_paas:
        return _VPS_DEFAULT_CLAIM_POLL_SECONDS
    rows = (
        await db.execute(
            select(
                WorkerNode.id,
                WorkerNode.node_name,
                WorkerNode.hostname,
                WorkerNode.created_at,
                WorkerNode.system_info,
            )
        )
    ).all()
    if is_smol:
        tier_rows = [
            r for r in rows if _is_smol_worker_node(r.node_name, r.hostname, r.system_info)
        ]
        base, step, cap = (
            _SMOL_BASE_CLAIM_POLL_SECONDS,
            _SMOL_STEP_CLAIM_POLL_SECONDS,
            _SMOL_MAX_CLAIM_POLL_SECONDS,
        )
    else:
        tier_rows = [
            r for r in rows if _is_paas_worker_node(r.node_name, r.hostname, r.system_info)
        ]
        base, step, cap = (
            _PAAS_BASE_CLAIM_POLL_SECONDS,
            _PAAS_STEP_CLAIM_POLL_SECONDS,
            _PAAS_MAX_CLAIM_POLL_SECONDS,
        )
    tier_rows.sort(
        key=lambda r: (
            as_utc(r.created_at).isoformat() if r.created_at else "",
            (r.node_name or "").lower(),
        )
    )
    rank = next((idx for idx, r in enumerate(tier_rows) if r.id == node.id), len(tier_rows))
    return min(cap, base + rank * step)


def _hash_node_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _parse_uuid_or_400(raw_id: str, label: str = "UUID") -> uuid.UUID:
    try:
        return uuid.UUID(raw_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Invalid {label}")


def _prune_stale_rate_keys(cutoff: float) -> None:
    if len(_NODE_RATE) <= 256:
        return
    stale = [nid for nid, ts in _NODE_RATE.items() if not ts or ts[-1] <= cutoff]
    for nid in stale:
        _NODE_RATE.pop(nid, None)


def _node_is_online(last_heartbeat_at, timeout_seconds: float) -> tuple[bool, Any]:
    last_hb = as_utc(last_heartbeat_at)
    threshold = utc_now() - timedelta(seconds=timeout_seconds)
    return bool(last_hb and last_hb >= threshold), last_hb


async def require_node_auth(
    request: Request,
    x_node_auth: str | None = Header(None),
) -> AuthenticatedNode:
    """Authenticate a per-node bearer token; shared bootstrap keys never authorize work.

    Opens a short-lived `SessionFactory()` session instead of `Depends(get_session)`
    so the SQLite QueuePool connection is closed and returned in <1 ms BEFORE route
    handlers perform long-running external HTTP I/O (Telegram uploads, stream resolution),
    and only commits when `last_used_at` actually changes.
    """
    clean = (x_node_auth or "").strip()
    if not clean:
        raise HTTPException(status_code=401, detail="Invalid node auth token")

    db = SessionFactory()
    try:
        token_row = (
            await db.execute(
                select(EdgeNodeToken).where(
                    EdgeNodeToken.token_hash == _hash_node_token(clean),
                    EdgeNodeToken.revoked_at.is_(None),
                    EdgeNodeToken.expires_at > utc_now(),
                )
            )
        ).scalar_one_or_none()
        if token_row is None:
            log.warning("node_auth_unauthorized", token_provided=True)
            raise HTTPException(status_code=401, detail="Invalid node auth token")
        node = await db.get(WorkerNode, token_row.node_id)
        if node is None:
            raise HTTPException(status_code=401, detail="Invalid node auth token")
        deadline = _node_token_absolute_deadline(token_row)
        if deadline is not None and utc_now() >= deadline:
            log.warning("edge_node.token_absolute_expired", node_id=str(node.id))
            raise HTTPException(
                status_code=401,
                detail="Node token exceeded absolute lifetime; admin must rotate-token",
            )
        scopes = list(token_row.scopes or [])

        now_mono = time.monotonic()
        cutoff = now_mono - 60
        _prune_stale_rate_keys(cutoff)
        recent = [t for t in _NODE_RATE.get(str(node.id), []) if t > cutoff]
        if request.url.path.endswith(("/heartbeat", "/claim-job", "/claim-export-job")):
            limit = 120 if request.url.path.endswith("/heartbeat") else 60
            if len(recent) >= limit:
                raise HTTPException(
                    status_code=429,
                    detail="Node rate limit exceeded",
                    headers={"Retry-After": "60"},
                )
            recent.append(now_mono)
            _NODE_RATE[str(node.id)] = recent

        now_utc = utc_now()
        last_used = as_utc(token_row.last_used_at)
        flush_after = float(get_settings().node_token_last_used_flush_seconds)
        if last_used is None or flush_after <= 0 or (now_utc - last_used).total_seconds() >= flush_after:
            # Bookkeeping only: write it in a fresh BEGIN IMMEDIATE unit.
            # Committing the read transaction above upgrades DEFERRED ->
            # write and dies instantly with SQLITE_BUSY_SNAPSHOT under
            # contention (prod 2027-01-02), 500ing the real request for a
            # last_used_at stamp. On busy, skip: last_used_at stays stale
            # so the next request retries the flush (incl. expiry slide).
            slid = _maybe_slide_node_token_expiry(token_row, now_utc)
            token_row.last_used_at = now_utc
            token_values: dict[str, Any] = {"last_used_at": now_utc}
            if slid:
                token_values["expires_at"] = token_row.expires_at
            token_id = token_row.id
            # Detach loaded rows first: rollback would expire every attribute
            # of the node the handler still needs after auth returns.
            db.expunge_all()
            await db.rollback()

            async def _flush_once() -> None:
                async with write_session_scope() as wdb:
                    await wdb.execute(
                        update(EdgeNodeToken)
                        .where(EdgeNodeToken.id == token_id)
                        .values(**token_values)
                    )

            try:
                await retry_on_sqlite_busy(
                    _flush_once, attempts=3, base_delay_seconds=0.1, max_delay_seconds=0.5
                )
                if slid:
                    log.info(
                        "edge_node.token_auto_renewed",
                        node_id=str(node.id),
                        node_name=node.node_name,
                        expires_at=token_row.expires_at.isoformat(),
                    )
            except Exception as exc:  # noqa: BLE001 - bookkeeping must not fail auth
                if not is_sqlite_busy_error(exc):
                    raise
                log.warning(
                    "edge_node.token_flush_busy_skipped",
                    node_id=str(node.id),
                    error=str(exc),
                )
    finally:
        await db.close()

    path = request.url.path
    required_scope = (
        "heartbeat" if path.endswith("/heartbeat") else
        "jobs" if path.endswith(("/claim-job", "/refresh-stream")) else
        "export" if path.endswith("/claim-export-job") else
        "progress" if path.endswith(("/report-progress", "/finish-job")) else
        "upload" if path.endswith(("/upload-segment", "/upload-manifest", "/upload-export-file", "/complete-export-job")) else
        "export" if path.endswith(("/report-export-progress", "/fail-export-job")) else None
    )
    if required_scope is None or required_scope not in scopes:
        raise HTTPException(status_code=403, detail="Node token scope does not allow this action")
    if path.endswith(
        (
            "/heartbeat",
            "/claim-job",
            "/claim-export-job",
            "/report-progress",
            "/report-export-progress",
            "/upload-segment",
        )
    ):
        log.debug("edge_node.request", node_id=str(node.id), node_name=node.node_name, path=path)
    else:
        log.info("edge_node.request", node_id=str(node.id), node_name=node.node_name, path=path)
    return AuthenticatedNode(node, scopes)


@router.get("/auth-secret", response_model=dict[str, Any])
async def get_node_auth_secret(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Return masked preview + SHA-256 fingerprint of legacy shared secret without exposing raw secret."""
    secret = (get_settings().edge_node_auth_secret or "").strip()
    if not secret:
        return {"auth_token": "", "fingerprint": "", "is_configured": False}
    fingerprint = hashlib.sha256(secret.encode("utf-8")).hexdigest()[:12]
    masked = f"{secret[:4]}…" if len(secret) > 8 else "•" * len(secret)
    return {
        "auth_token": masked,
        "fingerprint": fingerprint,
        "is_configured": True,
    }


@router.post("/register", response_model=dict[str, Any])
async def register_node(
    req: NodeRegisterRequest,
    x_node_auth: str | None = Header(None),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Registers or re-authenticates an Edge Worker Node."""
    token = req.auth_token or x_node_auth
    if not token:
        log.warning("node_register_unauthorized", node_name=req.node_name, token_provided=False)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid node auth token")
    existing = (
        await db.execute(
            select(EdgeNodeToken).where(
                EdgeNodeToken.token_hash == _hash_node_token(token.strip()),
                EdgeNodeToken.revoked_at.is_(None),
                EdgeNodeToken.expires_at > utc_now(),
            )
        )
    ).scalar_one_or_none()
    if existing is None:
        log.warning("node_register_unauthorized", node_name=req.node_name, token_provided=True)
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid node auth token")

    now = utc_now()
    node = await db.get(WorkerNode, existing.node_id)
    if node is None or req.node_name != node.node_name:
        raise HTTPException(status_code=403, detail="Node token identity mismatch")
    if "heartbeat" not in (existing.scopes or []):
        raise HTTPException(status_code=403, detail="Node token scope does not allow registration")
    deadline = _node_token_absolute_deadline(existing)
    if deadline is not None and now >= deadline:
        raise HTTPException(
            status_code=401,
            detail="Node token exceeded absolute lifetime; admin must rotate-token",
        )

    now_mono = time.monotonic()
    cutoff = now_mono - 60
    _prune_stale_rate_keys(cutoff)
    reg_key = f"reg:{node.id}"
    recent = [t for t in _NODE_RATE.get(reg_key, []) if t > cutoff]
    if len(recent) >= 30:
        raise HTTPException(
            status_code=429, detail="Node register rate limit exceeded", headers={"Retry-After": "60"}
        )
    recent.append(now_mono)
    _NODE_RATE[reg_key] = recent

    node.hostname = req.hostname or node.hostname
    node.ip_address = req.ip_address or node.ip_address
    node.version = req.version or node.version
    if req.system_info:
        node.system_info = req.system_info
    if node.status not in ("paused", "draining"):
        node.status = "online"
    node.last_heartbeat_at = now
    node.updated_at = now
    existing.last_used_at = now
    if _maybe_slide_node_token_expiry(existing, now):
        log.info(
            "edge_node.token_auto_renewed",
            node_id=str(node.id),
            node_name=node.node_name,
            expires_at=existing.expires_at.isoformat(),
        )
    await db.commit()
    await db.refresh(node)
    log.info("node_registered", node_id=str(node.id), node_name=node.node_name, region=node.region)
    resolver_url = (get_settings().tiktok_worker_resolver_url or "").strip()
    recommended_poll = await _recommended_claim_poll_seconds(db, node)
    return {
        "status": "ok",
        "node_id": str(node.id),
        "node_name": node.node_name,
        "region": node.region,
        "heartbeat_interval_seconds": 10,
        "resolver_url": resolver_url,
        "hls_container": _normalized_hls_container(),
        "claim_poll_interval_seconds": recommended_poll,
    }


@router.post("/provision", response_model=dict[str, Any])
async def provision_node(
    req: NodeRegisterRequest,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Create a node and issue its one-time, node-scoped worker credential."""
    if (await db.execute(select(WorkerNode.id).where(WorkerNode.node_name == req.node_name))).scalar_one_or_none():
        raise HTTPException(status_code=409, detail="Node name already exists")
    now = utc_now()
    node = WorkerNode(
        node_name=req.node_name,
        region=req.region,
        max_slots=req.max_slots,
        hostname=req.hostname,
        version=req.version,
        status="online",
        admin_tier=req.admin_tier,
    )
    db.add(node)
    await db.flush()
    token = secrets.token_urlsafe(48)
    expires_at = now + _NODE_TOKEN_TTL
    db.add(
        EdgeNodeToken(
            node_id=node.id,
            token_hash=_hash_node_token(token),
            scopes=_scopes_for_node(node.node_name, node.admin_tier),
            expires_at=expires_at,
        )
    )
    await db.commit()
    log.info("edge_node.provisioned", node_id=str(node.id), node_name=node.node_name)
    return {
        "node_id": str(node.id),
        "node_name": node.node_name,
        "worker_token": token,
        "expires_at": expires_at.isoformat(),
    }


async def _reconcile_dropped_edge_sessions(
    node_name: str,
    dropped_for_salvage: list[tuple[uuid.UUID, bool]],
    now: Any,
) -> None:
    from apps.postprocess_worker.edge_salvage import salvage_edge_session

    now_mono = time.monotonic()
    for dropped_id, was_stopped in dropped_for_salvage:
        key = str(dropped_id)
        last_attempt = _SALVAGE_LAST_ATTEMPT.get(key)
        if last_attempt is not None and now_mono - last_attempt < _SALVAGE_COOLDOWN_SECONDS:
            continue
        _SALVAGE_LAST_ATTEMPT[key] = now_mono
        if len(_SALVAGE_LAST_ATTEMPT) > 4096:
            cutoff = now_mono - 3600
            for k in [k for k, t in _SALVAGE_LAST_ATTEMPT.items() if t < cutoff]:
                _SALVAGE_LAST_ATTEMPT.pop(k, None)
        salvaged = False
        try:
            salvaged = await salvage_edge_session(
                dropped_id,
                reason=f"recovered after node {node_name} restart/drop",
                spawn_continuation=not was_stopped,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "heartbeat.salvage_failed",
                session_id=str(dropped_id),
                node_name=node_name,
                err=str(exc),
            )
        if salvaged:
            log.warning(
                "heartbeat.salvaged_dropped_session",
                session_id=str(dropped_id),
                node_name=node_name,
            )
            continue
        # CAS fallback: salvage may have raced a live owner coming back.
        # Only redispatch/fail if the session is still owned by this node,
        # still claimed/recording, and its heartbeat is still stale.
        stale_before = now - timedelta(seconds=60)
        async with session_scope() as sdb:
            row = await sdb.get(RecordingSession, dropped_id)
            if row is None or row.worker_id != node_name or row.status not in ("claimed", "recording"):
                continue
            base_where = (
                RecordingSession.id == dropped_id,
                RecordingSession.worker_id == node_name,
                RecordingSession.status.in_(("claimed", "recording")),
                or_(
                    RecordingSession.heartbeat_at.is_(None),
                    RecordingSession.heartbeat_at < stale_before,
                ),
            )
            if not row.stop_requested and (row.retry_count or 0) < _MAX_SALVAGE_REDISPATCH:
                result = await sdb.execute(
                    update(RecordingSession)
                    .where(*base_where)
                    .values(
                        status="pending",
                        worker_id=None,
                        phase="failover_reassigned",
                        heartbeat_at=now,
                        retry_count=RecordingSession.retry_count + 1,
                    )
                )
                if (result.rowcount or 0) == 1:
                    log.warning(
                        "heartbeat.redispatched_dropped_session",
                        session_id=str(dropped_id),
                        node_name=node_name,
                        attempt=(row.retry_count or 0) + 1,
                    )
            else:
                result = await sdb.execute(
                    update(RecordingSession)
                    .where(*base_where)
                    .values(
                        status="failed",
                        phase="failed",
                        error_message=(
                            f"orphaned: dropped by node {node_name} after restart/crash"
                        ),
                        ended_at=now,
                    )
                )
                if (result.rowcount or 0) == 1:
                    log.warning(
                        "heartbeat.reconciled_orphaned_session",
                        session_id=str(dropped_id),
                        node_name=node_name,
                    )


@router.post("/heartbeat", response_model=dict[str, Any])
async def heartbeat_node(
    req: NodeHeartbeatRequest,
    background_tasks: BackgroundTasks,
    auth: AuthenticatedNode = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Receives periodic telemetry (CPU, RAM, Disk, Active slots) from an edge worker."""
    now = utc_now()
    node = auth.node
    node_name = node.node_name

    new_status = "online" if node.status == "offline" else node.status
    node_values: dict[str, Any] = {
        "cpu_usage_pct": req.cpu_usage_pct,
        "memory_usage_pct": req.memory_usage_pct,
        "disk_free_gb": req.disk_free_gb,
        "active_slots": req.active_slots,
        "last_heartbeat_at": now,
    }
    if req.system_info:
        node_values["system_info"] = req.system_info
    if new_status != node.status:
        node_values["status"] = new_status
    node.status = new_status

    valid_uuids: list[uuid.UUID] = []
    for sid in req.active_session_ids:
        try:
            valid_uuids.append(uuid.UUID(sid))
        except (ValueError, AttributeError, TypeError):
            continue
    # Retained sessions hold the only copy of their tail segments on this
    # node's disk. Touching heartbeat_at keeps orphan recovery from stealing
    # them while the node is alive; older edge workers omit the field and are
    # covered by the node-heartbeat check in recover_orphans instead.
    retained_uuids: list[uuid.UUID] = []
    for sid in req.retained_session_ids:
        try:
            retained_uuids.append(uuid.UUID(sid))
        except (ValueError, AttributeError, TypeError):
            continue
    touch_uuids = list(dict.fromkeys([*valid_uuids, *retained_uuids]))

    # One short BEGIN IMMEDIATE unit, retried whole on lock contention.
    # The old shape (updates + orphan SELECT in one DEFERRED session, commit
    # at the end) held a write transaction across reads and died with
    # 'database is locked' under load, 500ing heartbeats (prod 2027-01-02).
    async def _heartbeat_write_once() -> None:
        async with write_session_scope() as wdb:
            await wdb.execute(
                update(WorkerNode).where(WorkerNode.id == node.id).values(**node_values)
            )
            if touch_uuids:
                await wdb.execute(
                    update(RecordingSession)
                    .where(
                        RecordingSession.id.in_(touch_uuids),
                        RecordingSession.worker_id == node_name,
                        RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                    )
                    .values(heartbeat_at=now)
                )

    try:
        await retry_on_sqlite_busy(
            _heartbeat_write_once, attempts=4, base_delay_seconds=0.15, max_delay_seconds=1.5
        )
    except Exception as exc:
        if not is_sqlite_busy_error(exc):
            raise
        log.warning("heartbeat.write_busy", node_name=node_name, error=str(exc))
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database busy; retry heartbeat",
            headers={"Retry-After": "2"},
        ) from None

    dropped_for_salvage: list[tuple[uuid.UUID, bool]] = []
    try:
        # A session is only "dropped" when its own heartbeat is stale. The
        # previous predicate also matched started_at, which never advances
        # during a recording, so any session older than 60s omitted from one
        # heartbeat (e.g. a duplicate instance during deploy overlap) was
        # salvaged/redispatched while the real owner was still recording.
        claim_grace = now - timedelta(seconds=60)
        reconcile_query = select(RecordingSession).where(
            RecordingSession.worker_id == node_name,
            RecordingSession.status.in_(("claimed", "recording")),
            or_(
                RecordingSession.heartbeat_at.is_(None),
                RecordingSession.heartbeat_at < claim_grace,
            ),
        )
        async with session_scope() as rdb:
            orphans = (await rdb.execute(reconcile_query)).scalars().all()
        for orphaned_sess in orphans:
            if orphaned_sess.id not in touch_uuids:
                dropped_for_salvage.append(
                    (orphaned_sess.id, bool(orphaned_sess.stop_requested))
                )
    except Exception as exc:
        log.warning("heartbeat.reconcile_orphans_failed", error=str(exc))

    if dropped_for_salvage:
        background_tasks.add_task(
            _reconcile_dropped_edge_sessions,
            node_name,
            dropped_for_salvage,
            now,
        )
    resolver_url = (get_settings().tiktok_worker_resolver_url or "").strip()
    recommended_poll = await _recommended_claim_poll_seconds(db, node)
    return {
        "status": "ok",
        "ack_at": now.isoformat(),
        "max_slots": node.max_slots,
        "node_status": node.status,
        "resolver_url": resolver_url,
        "hls_container": _normalized_hls_container(),
        "claim_poll_interval_seconds": recommended_poll,
    }


@router.post("/claim-job", response_model=dict[str, Any])
async def claim_job_for_node(
    req: ClaimJobRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Allows an Edge Worker to atomically claim a pending recording session with weighted fairness."""
    now = utc_now()
    now_mono = time.monotonic()
    node = auth.node
    node_name = node.node_name
    if node.status in ("paused", "draining", "offline"):
        return {"has_job": False, "reason": f"node is {node.status}"}

    record_claim_poll(node_name, now_mono=now_mono)
    timeout_s = get_settings().edge_node_heartbeat_timeout_seconds
    online_cutoff = now - timedelta(seconds=timeout_s)

    async with session_scope() as db:
        pinned_first = case((RecordingSession.worker_id == node_name, 0), else_=1)
        query = select(RecordingSession).where(
            RecordingSession.status == "pending",
            RecordingSession.stop_requested.is_(False),
            or_(RecordingSession.worker_id.is_(None), RecordingSession.worker_id == node_name),
        )
        if node.region and node.region != "default":
            query = query.where(
                or_(RecordingSession.node_region == node.region, RecordingSession.node_region.is_(None))
            )
        candidates = (
            await db.execute(query.order_by(pinned_first, RecordingSession.created_at).limit(200))
        ).scalars().all()
        if not candidates:
            return {"has_job": False}

        assigned_rows = (
            await db.execute(
                select(RecordingSession.worker_id, func.count(RecordingSession.id))
                .where(
                    RecordingSession.status.in_(("claimed", "recording")),
                    RecordingSession.worker_id.is_not(None),
                )
                .group_by(RecordingSession.worker_id)
            )
        ).all()
        assigned_by_worker: dict[str, int] = {
            str(worker_id): int(cnt) for worker_id, cnt in assigned_rows if worker_id
        }

        requester_state = build_node_scheduling_state(
            node_id=str(node.id),
            node_name=node_name,
            hostname=node.hostname,
            region=node.region,
            max_slots=node.max_slots,
            assigned_slots=assigned_by_worker.get(node_name, 0),
            cpu_usage_pct=node.cpu_usage_pct,
            memory_usage_pct=node.memory_usage_pct,
            disk_free_gb=node.disk_free_gb,
            system_info=node.system_info,
            admin_tier=getattr(node, "admin_tier", None),
        )

        row = candidates[0]
        is_pinned = row.worker_id == node_name
        eligible_peers = []
        if not is_pinned and requester_state.assigned_slots < requester_state.max_slots:
            online_peers = (
                await db.execute(
                    select(WorkerNode).where(
                        WorkerNode.id != node.id,
                        WorkerNode.status == "online",
                        WorkerNode.last_heartbeat_at.is_not(None),
                        WorkerNode.last_heartbeat_at >= online_cutoff,
                    )
                )
            ).scalars().all()
            for peer in online_peers:
                if not is_region_compatible(peer.region, row.node_region):
                    continue
                peer_state = build_node_scheduling_state(
                    node_id=str(peer.id),
                    node_name=peer.node_name,
                    hostname=peer.hostname,
                    region=peer.region,
                    max_slots=peer.max_slots,
                    assigned_slots=assigned_by_worker.get(peer.node_name, 0),
                    cpu_usage_pct=peer.cpu_usage_pct,
                    memory_usage_pct=peer.memory_usage_pct,
                    disk_free_gb=peer.disk_free_gb,
                    system_info=peer.system_info,
                    admin_tier=getattr(peer, "admin_tier", None),
                )
                if not is_active_claimer(peer.node_name, peer_state.tier, now_mono=now_mono):
                    continue
                eligible_peers.append(peer_state)

        created_utc = as_utc(row.created_at) if row.created_at else None
        job_age_seconds = max(0.0, (now - created_utc).total_seconds()) if created_utc else 0.0

        decision = evaluate_claim_fairness(
            requester=requester_state,
            eligible_peers=eligible_peers,
            pending_count=len(candidates),
            job_age_seconds=job_age_seconds,
            is_pinned_to_requester=is_pinned,
        )
        if not decision.allowed:
            log.debug(
                "edge_node.job_yielded",
                node_name=node_name,
                reason=decision.reason,
                assigned=requester_state.assigned_slots,
                max_slots=requester_state.max_slots,
                effective_weight=round(requester_state.effective_weight, 2),
                deficit=decision.deficit,
                pending_count=len(candidates),
                job_age_seconds=round(job_age_seconds, 2),
            )
            return {"has_job": False, "reason": decision.reason}

        session_id = row.id
        target_id = row.target_id
        initial_room_id = row.room_external_id
        update_res = await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_id,
                RecordingSession.status == "pending",
                RecordingSession.stop_requested.is_(False),
            )
            .values(
                status="claimed",
                phase="claimed",
                worker_id=node_name,
                heartbeat_at=now,
                started_at=now,
            )
        )
        if update_res.rowcount == 0:
            await db.rollback()
            return {"has_job": False}
        from packages.db.storage_routing import pin_session_storage_routing

        await pin_session_storage_routing(db, row)
        target = (await db.execute(select(Target).where(Target.id == target_id))).scalar_one_or_none()

    log.info(
        "edge_node.job_claimed",
        node_id=str(node.id),
        node_name=node.node_name,
        session_id=str(session_id),
        scheduler_reason=decision.reason,
        scheduler_tier=requester_state.tier,
        effective_weight=round(requester_state.effective_weight, 2),
        at=now.isoformat(),
    )

    # DB session is now closed; resolve stream candidates over external HTTP without
    # holding a SQLite QueuePool connection across 7-12s network I/O.
    stream_candidates: list[dict[str, Any]] = []
    effective_room_id = initial_room_id
    if target and target.external_username:
        stream_candidates, effective_room_id, _ = await resolve_session_stream_candidates(
            None,
            target,
            session_id,
            initial_room_id,
            include_live_check=False,
            resolve_timeout=7.0,
            fallback_timeout=5.0,
            log_prefix="claim_job",
        )

    return {
        "has_job": True,
        "session": {
            "id": str(session_id),
            "target_id": str(target_id),
            "external_username": target.external_username if target else "unknown",
            "platform": target.platform.code if target and target.platform else "tiktok",
            "quality_pref": target.quality_pref if target else "source",
            "room_id": effective_room_id,
            "stream_urls": stream_candidates,
            "stream_url": stream_candidates[0]["url"] if stream_candidates else None,
        },
    }


@router.post("/refresh-stream", response_model=dict[str, Any])
async def refresh_stream_for_node(
    req: RefreshStreamRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Resolve fresh stream candidates for a currently recording session on this edge node."""
    session_uuid = _parse_uuid_or_400(req.session_id, "session UUID")
    async with session_scope() as db:
        sess = (await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))).scalar_one_or_none()
        if not sess or sess.status not in ("claimed", "recording") or sess.worker_id != auth.node.node_name:
            return {"candidates": [], "is_live": False}

        target = (await db.execute(select(Target).where(Target.id == sess.target_id))).scalar_one_or_none()
        if target is None or target.platform is None:
            return {"candidates": [], "is_live": False}
        room_hint = sess.room_external_id or (target.metadata_json or {}).get("room_id")

    candidates, _updated_room, is_live = await resolve_session_stream_candidates(
        None,
        target,
        session_uuid,
        room_hint,
        include_live_check=True,
        resolve_timeout=12.0,
        fallback_timeout=10.0,
        log_prefix="refresh_stream",
    )
    return {"candidates": candidates, "is_live": is_live}


@router.post("/report-progress", response_model=dict[str, Any])
async def report_progress(
    req: ProgressReportRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Updates live progress metrics for a session handled by an edge node."""
    session_uuid = _parse_uuid_or_400(req.session_id, "session UUID")
    now = utc_now()
    sess = (await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))).scalar_one_or_none()
    if not sess:
        return {"status": "ok", "should_stop": True}
    if sess.worker_id != auth.node.node_name:
        raise HTTPException(status_code=403, detail="Session belongs to another node")
    if sess.status in ("failed", "completed", "finished", "stopped"):
        return {"status": "ok", "should_stop": True}

    values: dict[str, Any] = {
        "phase": req.phase,
        "progress_done": req.progress_done,
        "progress_total": req.progress_total,
        "progress_bytes_done": req.progress_bytes_done,
        "progress_bytes_total": req.progress_bytes_total,
        "progress_updated_at": now,
        "heartbeat_at": now,
    }
    status_after: str | None = None
    if req.phase == "retrying" and sess.status in ("claimed", "recording"):
        # Edge worker retained unuploaded segments locally (e.g. Telegram FloodWait
        # or graceful shutdown). Transition to `finalizing` so the 180s stale-recording
        # reaper does NOT kill it while the sweeper retries, keeping upload-segment,
        # upload-manifest, and finish-job open.
        values["status"] = "finalizing"
        if sess.ended_at is None:
            values["ended_at"] = now
        status_after = "finalizing"
    elif sess.status == "claimed":
        values["status"] = "recording"
        status_after = "recording"
    await db.execute(update(RecordingSession).where(RecordingSession.id == session_uuid).values(**values))
    await db.commit()
    if status_after is not None:
        log.info(
            "edge_job.status_transition",
            node_id=str(auth.node.id),
            session_id=req.session_id,
            status_before=sess.status,
            status_after=status_after,
            committed=True,
            at=now.isoformat(),
        )
    return {"status": "ok", "should_stop": bool(sess.stop_requested)}


class _StreamedUploadForm(NamedTuple):
    """Result of streaming one upload-segment multipart body to disk."""

    fields: dict[str, str]
    tmp_path: str | None
    file_content_type: str | None
    head: bytes  # first up-to-64 KiB of the file part, for magic checks
    total_len: int


_UPLOAD_TEXT_FIELD_MAX_BYTES = 4096
_UPLOAD_FORM_MAX_PARTS = 32
_UPLOAD_HEADER_MAX_BYTES = 8192
_UPLOAD_MAX_HEADERS_PER_PART = 32
_UPLOAD_FORM_OVERHEAD_MAX_BYTES = 1024 * 1024


async def _stream_multipart_upload(
    request: Request, *, max_file_bytes: int
) -> _StreamedUploadForm:
    """Stream a multipart body into ONE tempfile in a single pass.

    ``request.form()`` spools the whole file to a Starlette
    ``SpooledTemporaryFile`` first, and the old code then copied it chunk by
    chunk into a second tempfile because ``storage.upload_file`` needs a
    real path (getsize/sha256/split/Telegram open by path) while the spool
    is an unnamed temporary file with no usable path. That was 2x disk
    writes + 2x reads per segment on the same disk as SQLite WAL/scratch.
    Parsing with python-multipart (already a dependency, it is what
    Starlette uses) writes the file part directly to the one tempfile that
    storage later reads.

    Caller must authenticate BEFORE calling this (the endpoint's dependency
    does), so unauthenticated clients cannot trigger disk writes. The first
    file part named ``file`` wins; other file parts are discarded; text
    fields are capped. Raises HTTP 413 when the file (or body) exceeds the
    cap and HTTP 400 on malformed multipart; the tempfile is removed on any
    error. A non-multipart body yields an empty form so the endpoint raises
    its usual 422, matching the old ``request.form()`` behaviour.
    """
    try:
        from multipart.exceptions import MultipartParseError
        from multipart.multipart import MultipartParser, parse_options_header
    except ImportError:  # pragma: no cover - older python-multipart layouts
        from multipart import MultipartParser  # type: ignore[attr-defined]
        from multipart.multipart import parse_options_header

        MultipartParseError = ValueError  # type: ignore[assignment,misc]

    content_type = request.headers.get("content-type", "")
    disposition, options = parse_options_header(content_type)
    if disposition.lower() != b"multipart/form-data":
        return _StreamedUploadForm({}, None, None, b"", 0)
    boundary = options.get(b"boundary")
    if not boundary:
        raise HTTPException(status_code=400, detail="Invalid multipart body")

    fields: dict[str, str] = {}
    tmp_path: str | None = None
    fh: Any = None
    file_content_type: str | None = None
    file_seen = False
    total_len = 0
    head = bytearray()
    pending = bytearray()  # file bytes awaiting the next to_thread flush
    parts_seen = 0
    ended = False

    # Per-part parser state, reset by the callbacks below.
    part_headers: dict[bytes, bytes] = {}
    header_field = bytearray()
    header_value = bytearray()
    part_role = "discard"  # "file" | "text" | "discard"
    part_name = ""
    text_buf = bytearray()

    def _cleanup_tmp() -> None:
        nonlocal fh
        if fh is not None:
            try:
                fh.close()
            except Exception:  # noqa: BLE001
                pass
            fh = None
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    def on_part_begin() -> None:
        nonlocal parts_seen, part_role, part_name
        parts_seen += 1
        if parts_seen > _UPLOAD_FORM_MAX_PARTS:
            raise HTTPException(status_code=400, detail="Too many form parts")
        part_headers.clear()
        part_role = "discard"
        part_name = ""
        text_buf.clear()

    def on_header_begin() -> None:
        header_field.clear()
        header_value.clear()

    def on_header_field(data: bytes, start: int, end: int) -> None:
        # Header bytes live in RAM (unlike the file part): cap them so an
        # authenticated node cannot OOM the 256m API with a giant header.
        if len(header_field) + (end - start) > _UPLOAD_HEADER_MAX_BYTES:
            raise HTTPException(status_code=400, detail="Multipart header too large")
        header_field.extend(data[start:end])

    def on_header_value(data: bytes, start: int, end: int) -> None:
        if len(header_value) + (end - start) > _UPLOAD_HEADER_MAX_BYTES:
            raise HTTPException(status_code=400, detail="Multipart header too large")
        header_value.extend(data[start:end])

    def on_header_end() -> None:
        if len(part_headers) >= _UPLOAD_MAX_HEADERS_PER_PART:
            raise HTTPException(status_code=400, detail="Too many multipart headers")
        part_headers[bytes(header_field).strip().lower()] = bytes(header_value).strip()

    def on_headers_finished() -> None:
        nonlocal part_role, part_name, file_seen, file_content_type, tmp_path, fh
        disp, opts = parse_options_header(part_headers.get(b"content-disposition", b""))
        if disp.lower() != b"form-data":
            return
        part_name = opts.get(b"name", b"").decode("utf-8", "replace")
        if b"filename" in opts:
            if part_name == "file" and not file_seen:
                file_seen = True
                part_role = "file"
                raw_ct = part_headers.get(b"content-type", b"").decode("latin-1").strip()
                file_content_type = raw_ct or None
                tmp_path, fh = _create_upload_tempfile()
            # Any other file part is streamed to /dev/null (discard role).
        else:
            part_role = "text"

    def on_part_data(data: bytes, start: int, end: int) -> None:
        nonlocal total_len
        if part_role == "file":
            chunk_len = end - start
            total_len += chunk_len
            if total_len > max_file_bytes:
                raise HTTPException(status_code=413, detail="Upload too large")
            if len(head) < 64 * 1024:
                head.extend(data[start : start + min(chunk_len, 64 * 1024 - len(head))])
            pending.extend(data[start:end])
        elif part_role == "text" and len(text_buf) <= _UPLOAD_TEXT_FIELD_MAX_BYTES:
            keep = min(end, start + _UPLOAD_TEXT_FIELD_MAX_BYTES + 1 - len(text_buf))
            text_buf.extend(data[start:keep])

    def on_part_end() -> None:
        if part_role == "text" and part_name and part_name not in fields:
            fields[part_name] = bytes(text_buf).decode("utf-8", "replace")

    def on_end() -> None:
        nonlocal ended
        ended = True

    parser = MultipartParser(
        boundary,
        {
            "on_part_begin": on_part_begin,
            "on_part_data": on_part_data,
            "on_part_end": on_part_end,
            "on_header_begin": on_header_begin,
            "on_header_field": on_header_field,
            "on_header_value": on_header_value,
            "on_header_end": on_header_end,
            "on_headers_finished": on_headers_finished,
            "on_end": on_end,
        },
    )
    overall_len = 0
    try:
        async for chunk in request.stream():
            overall_len += len(chunk)
            if overall_len > max_file_bytes + _UPLOAD_FORM_OVERHEAD_MAX_BYTES:
                raise HTTPException(status_code=413, detail="Upload too large")
            parser.write(chunk)
            if pending and fh is not None:
                # Flush off the event loop, as the old copy loop did.
                await asyncio.to_thread(fh.write, bytes(pending))
                pending.clear()
        parser.finalize()
        if pending and fh is not None:
            await asyncio.to_thread(fh.write, bytes(pending))
            pending.clear()
        if not ended:
            raise HTTPException(status_code=400, detail="Invalid multipart body")
    except HTTPException:
        _cleanup_tmp()
        raise
    except MultipartParseError:
        _cleanup_tmp()
        raise HTTPException(status_code=400, detail="Invalid multipart body") from None
    except BaseException:
        # Client disconnect / disk error: never leak the tempfile.
        _cleanup_tmp()
        raise
    if fh is not None:
        await asyncio.to_thread(fh.close)
        fh = None
    return _StreamedUploadForm(fields, tmp_path, file_content_type, bytes(head), total_len)


def _create_upload_tempfile():
    tmp_fh = tempfile.NamedTemporaryFile(mode="wb", delete=False, suffix=".media")
    return tmp_fh.name, tmp_fh


@router.post("/upload-segment", response_model=dict[str, Any])
async def upload_segment(
    request: Request,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Receives a recorded .ts segment or thumbnail from an Edge Node and stores it.

    Multipart parsing is intentionally performed AFTER `require_node_auth` succeeds
    so unauthenticated clients cannot trigger pre-auth tempfile disk exhaustion.
    The body is streamed into ONE tempfile (see `_stream_multipart_upload`) instead
    of spooling via `request.form()` and copying to a second tempfile. DB lookup
    uses a short-lived `session_scope()` released BEFORE `storage.upload_file(...)`
    so concurrent Telegram uploads can NEVER deadlock the bounded SQLite QueuePool.
    """
    ingress_sem = _get_upload_ingress_semaphore()
    try:
        await asyncio.wait_for(ingress_sem.acquire(), timeout=2.0)
    except TimeoutError:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail={"status": "busy", "retry_after": 3},
            headers={"Retry-After": "3"},
        ) from None

    tmp_path: str | None = None
    try:
        streamed = await _stream_multipart_upload(
            request, max_file_bytes=64 * 1024 * 1024
        )
        tmp_path = streamed.tmp_path
        session_id = streamed.fields.get("session_id")
        filename = streamed.fields.get("filename")
        if (
            not isinstance(session_id, str)
            or not isinstance(filename, str)
            or tmp_path is None
        ):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Missing required form fields: session_id, filename, file",
            )
        session_uuid = _parse_uuid_or_400(session_id, "session UUID")
        if not _SEG_FILENAME_RE.match(filename):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid segment filename"
            )

        max_size = 64 * 1024 * 1024
        init_mp4_max_size = 1 * 1024 * 1024
        # Head bytes were captured while streaming; validate magic from them.
        first_chunk = streamed.head
        head_bytes = first_chunk[: 5 * 188]
        ts_magic_head = (
            len(head_bytes) >= 188
            and all(
                head_bytes[offset] == 0x47
                for offset in range(0, len(head_bytes) - (len(head_bytes) % 188), 188)
            )
        )
        box_size = int.from_bytes(head_bytes[:4], "big") if len(head_bytes) >= 8 else 0
        box_type = head_bytes[4:8] if len(head_bytes) >= 8 else b""
        valid_bmff_size = box_size >= 8 or (box_size == 1 and len(head_bytes) >= 16)
        fmp4_init_magic = valid_bmff_size and box_type == b"ftyp"
        fmp4_frag_magic = valid_bmff_size and box_type in (b"styp", b"moof", b"sidx", b"ftyp")
        detected_ext = os.path.splitext(filename)[1].lower()
        detected_type = (
            "video/mp2t" if ts_magic_head else
            "video/iso.segment" if detected_ext == ".m4s" and fmp4_frag_magic else
            "video/mp4" if detected_ext == ".mp4" and fmp4_init_magic else
            "image/jpeg" if head_bytes.startswith(b"\xff\xd8\xff") else
            "image/png" if head_bytes.startswith(b"\x89PNG\r\n\x1a\n") else
            "image/webp" if len(head_bytes) >= 12 and head_bytes[:4] == b"RIFF" and head_bytes[8:12] == b"WEBP" else
            None
        )
        expected_exts = {
            "video/mp2t": {".ts"},
            "video/iso.segment": {".m4s"},
            "video/mp4": {".mp4"},
            "image/jpeg": {".jpg", ".jpeg"},
            "image/png": {".png"},
            "image/webp": {".webp"},
        }
        if (
            detected_type is None
            or streamed.file_content_type != detected_type
            or detected_ext not in expected_exts[detected_type]
        ):
            raise HTTPException(status_code=415, detail="Invalid media content")

        from packages.db.storage_routing import get_session_storage_credentials

        async with session_scope() as db:
            owned_session = (
                await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
            ).scalar_one_or_none()
            if owned_session is None or owned_session.worker_id != auth.node.node_name:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
            if owned_session.status not in ("claimed", "recording", "finalizing"):
                raise HTTPException(status_code=409, detail="Session is not active")
            chat_id, bot_token = await get_session_storage_credentials(db, session_uuid)

        total_len = streamed.total_len
        if detected_type.startswith("image/"):
            size_limit = 8 * 1024 * 1024
        elif detected_type == "video/mp4":
            size_limit = init_mp4_max_size
        else:
            size_limit = max_size
        if total_len > size_limit:
            raise HTTPException(status_code=413 if total_len > max_size else 415, detail="Upload too large")

        if detected_type == "video/mp2t" and total_len % 188 != 0:
            raise HTTPException(status_code=415, detail="Invalid media content")

        canonical_sid = str(session_uuid)
        storage_key = f"{canonical_sid}/{filename}"
        from packages.storage import get_storage

        storage = get_storage()
        try:
            res = await storage.upload_file(
                tmp_path, storage_key, content_type=detected_type, chat_id=chat_id, bot_token=bot_token
            )
            return {"status": "ok", "key": storage_key, "size_bytes": res.size_bytes}
        except _SATimeoutError:
            # Pool exhausted before any DB statement completed; node retries
            # the same segment idempotently (unique storage_key).
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Database busy, retry shortly",
                headers={"Retry-After": "3"},
            ) from None
        except TelegramCircuitOpenError as exc:
            if exc.reason != "flood_429":
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="Telegram storage temporarily unavailable",
                    headers={"Retry-After": str(max(1, int(exc.retry_after)))},
                ) from None
            raise HTTPException(
                status_code=429,
                detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
            )
        except TelegramFloodWaitError as exc:
            log.warning("upload_segment.flood_wait", session_id=session_id, retry_after=int(exc.retry_after))
            raise HTTPException(
                status_code=429,
                detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
            )
        except TelegramAPIError as exc:
            log.error(
                "upload_segment.telegram_error",
                session_id=session_id,
                filename=filename,
                status_code=exc.status_code,
                description=exc.description,
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail=f"Telegram storage error ({exc.status_code}): {exc.description or 'upstream rejected'}",
            )
        except httpx.TransportError as exc:
            log.warning(
                "upload_segment.telegram_transport_error",
                session_id=session_id,
                filename=filename,
                error_type=type(exc).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Telegram storage temporarily unavailable",
                headers={"Retry-After": "2"},
            ) from None
        except Exception as exc:
            # SQLite lock contention that outlived the storage-layer retries:
            # tell the node to retry the same segment (upsert is idempotent
            # by storage_key) instead of a bare 500 it may treat as fatal.
            if not is_sqlite_busy_error(exc):
                raise
            log.warning(
                "upload_segment.db_busy",
                session_id=session_id,
                filename=filename,
                error=str(exc),
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Database busy; retry segment upload",
                headers={"Retry-After": "3"},
            ) from None
    finally:
        if tmp_path and await asyncio.to_thread(os.path.exists, tmp_path):
            await asyncio.to_thread(os.unlink, tmp_path)
        ingress_sem.release()


@router.post("/upload-manifest", response_model=dict[str, Any])
async def upload_manifest(
    request: Request,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Receives the final index.m3u8 manifest from an Edge Node and uploads to storage."""
    form = await request.form()
    try:
        raw_sid = form.get("session_id")
        raw_manifest = form.get("manifest_content")
        if not isinstance(raw_sid, str) or not isinstance(raw_manifest, str):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Missing required form fields: session_id, manifest_content",
            )
        session_id = raw_sid
        manifest_content = raw_manifest
    finally:
        await form.close()
    session_uuid = _parse_uuid_or_400(session_id, "session UUID")
    canonical_sid = str(session_uuid)

    from packages.db.storage_routing import get_session_storage_credentials

    seg_sizes: dict[str, int] = {}
    async with session_scope() as db:
        owned_session = (
            await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
        ).scalar_one_or_none()
        if owned_session is None or owned_session.worker_id != auth.node.node_name:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")
        if owned_session.status not in ("claimed", "recording", "finalizing"):
            raise HTTPException(status_code=409, detail="Session is not active")
        if (
            len(manifest_content.encode("utf-8")) > 2 * 1024 * 1024
            or not validate_safe_hls_manifest(manifest_content)
        ):
            log.warning(
                "upload_manifest.invalid_manifest",
                session_id=session_id,
                size_bytes=len(manifest_content.encode("utf-8")),
            )
            raise HTTPException(status_code=415, detail="Invalid HLS manifest")

        try:
            seg_rows = (
                await db.execute(
                    select(TelegramObject.storage_key, TelegramObject.size_bytes).where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{canonical_sid}/seg_"),
                        TelegramObject.state == "uploaded",
                    )
                )
            ).all()
            seg_sizes = {
                k.rsplit("/", 1)[-1]: int(sz)
                for k, sz in seg_rows
                if sz is not None
            }
        except Exception:  # noqa: BLE001
            seg_sizes = {}
        chat_id, bot_token = await get_session_storage_credentials(db, session_uuid)

    storage_key = f"{canonical_sid}/index.m3u8"
    from apps.postprocess_worker.finalize import close_playlist
    from packages.storage import get_storage

    storage = get_storage()

    def _write_temp_manifest(content: str) -> str:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".m3u8", mode="w", encoding="utf-8") as tmp:
            tmp.write(content)
            return tmp.name

    tmp_path = await asyncio.to_thread(_write_temp_manifest, manifest_content)
    try:
        await asyncio.to_thread(
            close_playlist, tmp_path, extra_segment_sizes=seg_sizes or None
        )
        res = await storage.upload_file(
            tmp_path,
            storage_key,
            content_type="application/x-mpegURL",
            chat_id=chat_id,
            bot_token=bot_token,
        )
        return {"status": "ok", "key": storage_key, "size_bytes": res.size_bytes}
    except TelegramCircuitOpenError as exc:
        if exc.reason != "flood_429":
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Telegram storage temporarily unavailable",
                headers={"Retry-After": str(max(1, int(exc.retry_after)))},
            ) from None
        raise HTTPException(
            status_code=429,
            detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
        )
    except TelegramFloodWaitError as exc:
        log.warning("upload_manifest.flood_wait", session_id=session_id, retry_after=int(exc.retry_after))
        raise HTTPException(
            status_code=429,
            detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
        )
    except TelegramAPIError as exc:
        log.error(
            "upload_manifest.telegram_error",
            session_id=session_id,
            status_code=exc.status_code,
            description=exc.description,
        )
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Telegram storage error ({exc.status_code}): {exc.description or 'upstream rejected'}",
        )
    except httpx.TransportError as exc:
        log.warning(
            "upload_manifest.telegram_transport_error",
            session_id=session_id,
            error_type=type(exc).__name__,
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Telegram storage temporarily unavailable",
            headers={"Retry-After": "2"},
        ) from None
    finally:
        if await asyncio.to_thread(os.path.exists, tmp_path):
            await asyncio.to_thread(os.unlink, tmp_path)


_RESOLUTION_RE = re.compile(r"^\d{2,5}x\d{2,5}$")
_CODEC_NAME_RE = re.compile(r"^[a-z0-9_.-]{1,32}$")


def _sanitize_media_meta(
    resolution: str | None,
    video_codec: str | None,
    audio_codec: str | None,
) -> tuple[str | None, str | None, str | None]:
    """Validate optional zero-ffprobe media metadata without ever failing finish-job."""
    clean_res: str | None = None
    if isinstance(resolution, str):
        cand = resolution.strip()
        if _RESOLUTION_RE.fullmatch(cand):
            clean_res = cand

    clean_vcodec: str | None = None
    if isinstance(video_codec, str):
        cand = video_codec.strip().lower()
        if _CODEC_NAME_RE.fullmatch(cand):
            clean_vcodec = cand

    clean_acodec: str | None = None
    if isinstance(audio_codec, str):
        cand = audio_codec.strip().lower()
        if _CODEC_NAME_RE.fullmatch(cand):
            clean_acodec = cand

    return clean_res, clean_vcodec, clean_acodec


async def _finish_job_create_recording_files(
    req: FinishJobRequest,
    session_uuid: uuid.UUID,
    target_id: uuid.UUID,
) -> None:
    """Create RecordingFile rows for a finished edge session (idempotent)."""
    from apps.postprocess_worker.window_finalize import (
        finalize_session_recordings_for_windows,
    )
    from packages.storage import get_storage

    master_manifest_body: str | None = None
    try:
        st = get_storage()
        if hasattr(st, "cache_path_for") and req.storage_key:
            cached_m = st.cache_path_for(req.storage_key)
            if await asyncio.to_thread(os.path.isfile, cached_m):
                def _read_m(path: str) -> str:
                    with open(path, encoding="utf-8", errors="ignore") as fh:
                        return fh.read()

                master_manifest_body = await asyncio.to_thread(_read_m, cached_m)
    except Exception:  # noqa: BLE001
        master_manifest_body = None

    clean_res, clean_vcodec, clean_acodec = _sanitize_media_meta(
        req.resolution, req.video_codec, req.audio_codec
    )
    await finalize_session_recordings_for_windows(
        session_uuid,
        target_id=target_id,
        master_storage_key=req.storage_key or f"{session_uuid}/index.m3u8",
        master_manifest_body=master_manifest_body,
        master_thumb_key=req.thumbnail_key,
        master_file_size=req.file_size_bytes,
        master_duration=req.duration_seconds,
        master_resolution=clean_res,
        master_video_codec=clean_vcodec,
        master_audio_codec=clean_acodec,
        master_format=req.format,
        master_segment_count=req.segment_count or 0,
    )


async def _finish_job_has_recording_file(db: AsyncSession, session_uuid: uuid.UUID) -> bool:
    existing = (
        await db.execute(
            select(RecordingFile.id)
            .where(
                RecordingFile.session_id == session_uuid,
                or_(
                    RecordingFile.storage_key.like("%/index.m3u8"),
                    RecordingFile.format == "mp4",
                ),
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    return existing is not None


@router.post("/finish-job", response_model=dict[str, Any])
async def finish_job(
    req: FinishJobRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Marks a session as finished or failed and creates RecordingFile record.

    Idempotent and crash-safe: RecordingFile rows are created BEFORE the
    terminal status commit, and a terminal retry verifies a RecordingFile
    actually exists, rerunning window finalize when it does not. The old
    order (commit "finished", then finalize, retry returns ok blindly)
    could strand a recording with segments on storage but no file row.
    """
    session_uuid = _parse_uuid_or_400(req.session_id, "session UUID")
    node_name = auth.node.node_name
    now = utc_now()
    sess = (
        await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
    ).scalar_one_or_none()
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    if sess.worker_id is not None and sess.worker_id != node_name:
        log.warning(
            "finish_job.ownership_rejected",
            session_id=req.session_id,
            owner=sess.worker_id,
            reporter=node_name,
        )
        raise HTTPException(status_code=403, detail="Session belongs to another node")

    # Validate keys before any state transition (also on terminal retry,
    # which may need storage_key to recreate a missing RecordingFile).
    expected_storage_key = f"{session_uuid}/index.m3u8"
    if req.storage_key is not None and req.storage_key != expected_storage_key:
        log.warning(
            "finish_job.storage_key_rejected",
            session_id=req.session_id,
            provided=req.storage_key,
            expected=expected_storage_key,
            reporter=node_name,
        )
        raise HTTPException(status_code=400, detail="Invalid storage_key for session")
    if req.thumbnail_key is not None and not re.fullmatch(
        rf"{re.escape(str(session_uuid))}/thumb\.(?:jpg|jpeg|webp|png)",
        req.thumbnail_key,
    ):
        log.warning(
            "finish_job.thumbnail_key_rejected",
            session_id=req.session_id,
            provided=req.thumbnail_key,
            reporter=node_name,
        )
        raise HTTPException(status_code=400, detail="Invalid thumbnail_key for session")

    effective_status = req.status
    error_msg = req.error_message
    if effective_status == "finished" and (
        (req.file_size_bytes or 0) <= 0 or (req.segment_count or 0) <= 0
    ):
        effective_status = "failed"
        error_msg = error_msg or "Recording ended with 0 bytes or 0 segments"
        log.warning(
            "finish_job.zero_byte_session_rejected",
            session_id=req.session_id,
            size=req.file_size_bytes,
            segments=req.segment_count,
        )
    if effective_status == "finished" and not req.storage_key:
        # Without a manifest key there is nothing to create a RecordingFile
        # from; marking finished would strand the recording invisibly.
        raise HTTPException(status_code=400, detail="storage_key is required for finished jobs")

    previous_status = sess.status
    sess_target_id = sess.target_id

    if sess.status in ("finished", "completed", "failed"):
        if effective_status == sess.status or (
            sess.status == "completed" and effective_status == "finished"
        ):
            if effective_status == "finished" and not await _finish_job_has_recording_file(
                db, session_uuid
            ):
                # Terminal commit landed in a previous attempt but
                # RecordingFile creation did not. Recreate it now instead
                # of blindly acknowledging the retry.
                log.warning(
                    "finish_job.terminal_missing_recording_file_repair",
                    session_id=req.session_id,
                    reporter=node_name,
                )
                await _finish_job_create_recording_files(req, session_uuid, sess_target_id)
            return {"status": "ok", "final_status": sess.status}
        raise HTTPException(
            status_code=409, detail=f"Session already in terminal state: {sess.status}"
        )

    if sess.worker_id is None:
        if sess.status != "pending":
            log.warning(
                "finish_job.unowned_non_pending_rejected",
                session_id=req.session_id,
                status=sess.status,
                reporter=node_name,
            )
            raise HTTPException(status_code=403, detail="Session is not assigned to this node")
        if auth.node.status in ("paused", "draining", "offline"):
            raise HTTPException(status_code=409, detail=f"Node is {auth.node.status}")
        if effective_status == "failed" and sess.phase != "failover_reassigned":
            # A delayed failed finish from a previous owner must not kill a
            # fresh pending session it never claimed. Only sessions that
            # were explicitly redispatched after failover may be failed by
            # an unbound node; finished binds stay allowed so retained
            # footage can always land.
            raise HTTPException(
                status_code=403, detail="Session is not assigned to this node"
            )
        if (
            auth.node.region
            and auth.node.region != "default"
            and sess.node_region not in (None, auth.node.region)
        ):
            raise HTTPException(status_code=403, detail="Node region mismatch")
        # Auto-failover resets worker_id=None and status="pending". Bind by
        # CAS so two nodes finishing the same pending session cannot both
        # win, and a session claimed in the meantime is not stolen.
        bind_result = await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_uuid,
                RecordingSession.status == "pending",
                RecordingSession.worker_id.is_(None),
            )
            .values(
                worker_id=node_name,
                status="finalizing" if effective_status == "finished" else "failed",
                phase="finishing" if effective_status == "finished" else "failed",
                ended_at=now,
                error_message=error_msg,
                heartbeat_at=now,
            )
        )
        await db.commit()
        if (bind_result.rowcount or 0) != 1:
            raise HTTPException(
                status_code=409, detail="Session was claimed by another node"
            )
    elif effective_status == "finished":
        # Move to finalizing (not terminal) before creating RecordingFile
        # rows, so a crash/failure below stays retryable via finish-job.
        claim_result = await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_uuid,
                RecordingSession.worker_id == node_name,
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
            )
            .values(status="finalizing", phase="finishing", ended_at=now, heartbeat_at=now)
        )
        await db.commit()
        if (claim_result.rowcount or 0) != 1:
            raise HTTPException(
                status_code=409, detail="Session is no longer owned by this node"
            )
    else:
        fail_result = await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_uuid,
                RecordingSession.worker_id == node_name,
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
            )
            .values(
                status="failed", phase="failed", ended_at=now, error_message=error_msg
            )
        )
        await db.commit()
        if (fail_result.rowcount or 0) != 1:
            raise HTTPException(
                status_code=409, detail="Session is no longer owned by this node"
            )
        log.info(
            "edge_job.status_transition",
            node_id=str(auth.node.id),
            session_id=req.session_id,
            status_before=previous_status,
            status_after="failed",
            committed=True,
            at=now.isoformat(),
        )
        return {"status": "ok", "final_status": "failed"}

    if effective_status == "failed":
        # Pending auto-bind path already committed the failed transition.
        log.info(
            "edge_job.status_transition",
            node_id=str(auth.node.id),
            session_id=req.session_id,
            status_before=previous_status,
            status_after="failed",
            committed=True,
            at=now.isoformat(),
        )
        return {"status": "ok", "final_status": "failed"}

    # RecordingFile first, terminal status last. If window finalize raises,
    # the session stays finalizing/finishing and the node's retry (or the
    # retained sweeper) can safely rerun this endpoint.
    await _finish_job_create_recording_files(req, session_uuid, sess_target_id)

    async with session_scope() as sdb:
        terminal_result = await sdb.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_uuid,
                RecordingSession.worker_id == node_name,
                RecordingSession.status == "finalizing",
            )
            .values(
                status="finished",
                phase="finished",
                ended_at=now,
                error_message=error_msg,
            )
        )
        if (terminal_result.rowcount or 0) != 1:
            # Someone else transitioned it (e.g. salvage completed it);
            # RecordingFile exists either way, so acknowledge idempotently.
            current = await sdb.get(RecordingSession, session_uuid)
            current_status = current.status if current is not None else "finished"
            if current_status in ("finished", "completed"):
                return {"status": "ok", "final_status": current_status}
            raise HTTPException(
                status_code=409, detail=f"Session already in state: {current_status}"
            )

    log.info(
        "edge_job.status_transition",
        node_id=str(auth.node.id),
        session_id=req.session_id,
        status_before=previous_status,
        status_after="finished",
        committed=True,
        at=now.isoformat(),
    )
    return {"status": "ok", "final_status": "finished"}


@router.post("/claim-export-job", response_model=dict[str, Any])
async def claim_export_job(
    req: ExportJobClaimRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Allows an Edge Worker Node to claim an in-flight export remuxing job."""
    node = auth.node
    if node.status in ("paused", "draining", "offline"):
        return {"has_job": False, "reason": f"node is {node.status}"}
    if (
        classify_node_tier(
            node.node_name,
            getattr(node, "hostname", None),
            getattr(node, "system_info", None),
            admin_tier=getattr(node, "admin_tier", None),
        )
        != TIER_PRIMARY_VPS
    ):
        return {"has_job": False, "reason": "exports are reserved for tier 1 nodes"}

    job = export_jobs.get_pending_export()
    if not job or not job.playlist_url:
        return {"has_job": False}

    job.worker_id = node.node_name
    job.state = "running"
    job.phase = "remuxing"
    job.updated_at = time.monotonic()
    log.info("export.claimed_by_node", job_id=job.job_id, node_id=str(node.id), node_name=node.node_name)

    playlist_url = job.playlist_url
    if playlist_url.startswith("/media/"):
        playlist_url = f"/api/v1{playlist_url}"

    job_payload: dict[str, Any] = {
        "job_id": job.job_id,
        "recording_id": str(job.recording_id),
        "playlist_url": playlist_url,
        "duration_seconds": job.duration_seconds,
    }
    settings = get_settings()
    if getattr(settings, "r2_offload_exports", True):
        from packages.storage.r2_offload import presign_r2_put_url

        direct_key = f"exports/{job.job_id}.mp4"
        direct_url = presign_r2_put_url(settings, direct_key, expires_seconds=1800)
        if direct_url:
            job_payload["direct_upload_url"] = direct_url
            job_payload["direct_upload_key"] = direct_key

    return {
        "has_job": True,
        "job": job_payload,
    }


@router.post("/report-export-progress", response_model=dict[str, Any])
async def report_export_progress(
    req: ExportProgressRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    job = export_jobs.get(req.job_id)
    if not job or job.worker_id != auth.node.node_name:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
    if job.state != "running":
        raise HTTPException(status_code=409, detail=f"Export job is {job.state}")
    if req.out_time_seconds > 0:
        export_jobs.set_progress(req.job_id, req.out_time_seconds)
    elif req.percent > 0:
        job.percent = min(max(req.percent, 0.0), 99.9)
        job.phase = req.phase
        job.updated_at = time.monotonic()
    return {"status": "ok"}


@router.post("/upload-export-file", response_model=dict[str, Any])
async def upload_export_file(
    request: Request,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Receives completed remuxed MP4 from an Edge Node.

    Multipart parsing runs strictly AFTER `require_node_auth` succeeds to block
    pre-auth 1 GiB disk/RAM exhaustion.
    """
    form = await request.form()
    file: StarletteUploadFile | None = None
    try:
        raw_job_id = form.get("job_id")
        raw_file = form.get("file")
        if not isinstance(raw_job_id, str) or not isinstance(raw_file, StarletteUploadFile):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Missing required form fields: job_id, file",
            )
        job_id = raw_job_id
        file = raw_file
        job = export_jobs.get(job_id)
        if not job or job.worker_id != auth.node.node_name:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
        if job.state != "running":
            raise HTTPException(status_code=409, detail=f"Export job is {job.state}")

        if file.content_type not in ("video/mp4", "application/mp4"):
            raise HTTPException(status_code=415, detail="Invalid MP4 content type")

        first_chunk = await file.read(1024 * 1024)
        if len(first_chunk) < 12 or first_chunk[4:8] != b"ftyp":
            raise HTTPException(status_code=415, detail="Invalid MP4 content")

        tmp_dir = await asyncio.to_thread(tempfile.mkdtemp, prefix="sk-export-", dir=tempfile.gettempdir())
        export_jobs.set_work_dir(job_id, tmp_dir)
        out_path = os.path.join(tmp_dir, f"recording-{job.recording_id}.mp4")

        max_export_bytes = 1024 * 1024 * 1024
        written = len(first_chunk)
        fh = None
        try:
            fh = await asyncio.to_thread(open, out_path, "wb")
            await asyncio.to_thread(fh.write, first_chunk)
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                written += len(chunk)
                if written > max_export_bytes:
                    raise HTTPException(status_code=413, detail="Upload too large")
                await asyncio.to_thread(fh.write, chunk)
            await asyncio.to_thread(fh.close)
            fh = None
        except Exception:
            if fh is not None:
                try:
                    await asyncio.to_thread(fh.close)
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.to_thread(shutil.rmtree, tmp_dir, ignore_errors=True)
            raise

        file_size = await asyncio.to_thread(os.path.getsize, out_path)
        export_jobs.set_done(job_id, out_path, file_size)
        log.info("distributed_export_received", job_id=job_id, size_bytes=file_size)
        return {"status": "ok", "size_bytes": file_size}
    finally:
        if file is not None:
            await file.close()
        await form.close()


@router.post("/complete-export-job", response_model=dict[str, Any])
async def complete_export_job(
    req: CompleteExportJobRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
) -> dict[str, Any]:
    """Finalize a distributed MP4 export uploaded directly by an Edge Node to Cloudflare R2."""
    job = export_jobs.get(req.job_id)
    if not job or job.worker_id != auth.node.node_name:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
    if job.state != "running":
        raise HTTPException(status_code=409, detail=f"Export job is {job.state}")

    expected_key = f"exports/{req.job_id}.mp4"
    if req.storage_key != expected_key:
        raise HTTPException(status_code=400, detail="Invalid export storage_key")

    from packages.storage.r2_offload import verify_r2_object_size

    settings = get_settings()
    actual_size = await verify_r2_object_size(settings, expected_key)
    max_r2_export_bytes = 5 * 1024 * 1024 * 1024
    if actual_size is None or actual_size <= 0 or actual_size > max_r2_export_bytes:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Direct R2 export object could not be verified",
        )

    export_jobs.set_done_remote(req.job_id, expected_key, actual_size)
    log.info(
        "distributed_export_direct_r2_completed",
        job_id=req.job_id,
        storage_key=expected_key,
        size_bytes=actual_size,
    )
    return {"status": "ok", "storage_key": expected_key, "size_bytes": actual_size}


@router.post("/fail-export-job", response_model=dict[str, Any])
async def fail_export_job(
    req: ExportFailRequest,
    auth: AuthenticatedNode = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    job = export_jobs.get(req.job_id)
    if not job or job.worker_id != auth.node.node_name:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")
    if job.state != "running":
        raise HTTPException(status_code=409, detail=f"Export job is {job.state}")
    recording = await db.get(RecordingFile, job.recording_id)
    if recording is None or recording.state == "deleted":
        export_jobs.set_failed(req.job_id, "recording is no longer available")
        return {"status": "failed"}

    from apps.api.export_engine import _ACTIVE_EXPORT_TASKS, run_export_job

    seg_start = getattr(recording, "start_seg_idx", None)
    seg_end = getattr(recording, "end_seg_idx", None)
    seg_range = (
        (int(seg_start), int(seg_end))
        if seg_start is not None and seg_end is not None
        else None
    )
    job.worker_id = None
    job.playlist_url = None
    job.state = "queued"
    job.phase = "queued"
    job.percent = 0.0
    job.out_time_seconds = 0.0
    job.downloaded = 0
    job.download_total = 0
    job.error = None
    job.updated_at = time.monotonic()
    task = asyncio.create_task(
        run_export_job(
            req.job_id,
            job.recording_id,
            recording.storage_key,
            recording.file_size_bytes,
            get_settings(),
            seg_range=seg_range,
        )
    )
    job.task = task
    _ACTIVE_EXPORT_TASKS.add(task)
    task.add_done_callback(_ACTIVE_EXPORT_TASKS.discard)
    log.warning(
        "export.node_failed_local_fallback",
        job_id=req.job_id,
        node_name=auth.node.node_name,
        error=req.error[:300],
    )
    return {"status": "fallback_started"}


@router.post("/{node_id}/revoke", response_model=dict[str, Any])
async def revoke_node_tokens(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    node_uuid = _parse_uuid_or_400(node_id, "node UUID")
    now = utc_now()
    result = await db.execute(
        update(EdgeNodeToken)
        .where(EdgeNodeToken.node_id == node_uuid, EdgeNodeToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    if not result.rowcount:
        if await db.get(WorkerNode, node_uuid) is None:
            raise HTTPException(status_code=404, detail="Node not found")
    await db.commit()
    log.warning("edge_node.tokens_revoked", node_id=str(node_uuid), revoked_count=result.rowcount)
    return {"status": "ok", "revoked_count": result.rowcount}


@router.post("/{node_id}/rotate-token", response_model=dict[str, Any])
async def rotate_node_token(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    node_uuid = _parse_uuid_or_400(node_id, "node UUID")
    node = await db.get(WorkerNode, node_uuid)
    if node is None:
        raise HTTPException(status_code=404, detail="Node not found")
    now = utc_now()
    await db.execute(
        update(EdgeNodeToken)
        .where(EdgeNodeToken.node_id == node_uuid, EdgeNodeToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    token = secrets.token_urlsafe(48)
    expires_at = now + _NODE_TOKEN_TTL
    db.add(
        EdgeNodeToken(
            node_id=node_uuid,
            token_hash=_hash_node_token(token),
            scopes=_scopes_for_node(node.node_name, getattr(node, "admin_tier", None)),
            expires_at=expires_at,
        )
    )
    await db.commit()
    log.warning("edge_node.token_rotated", node_id=str(node_uuid))
    return {"worker_token": token, "expires_at": expires_at.isoformat()}


def _build_fallback_system_info(node: WorkerNode) -> dict[str, Any]:
    return {
        "cpu": {"cpu_percent": float(node.cpu_usage_pct or 0.0)},
        "memory": {"percent": float(node.memory_usage_pct or 0.0)},
        "disk": {"free_gb": float(node.disk_free_gb or 0.0)},
        "runtime": {"node_agent_version": node.version},
        "host": {
            "hostname": node.hostname,
            "ip_address": node.ip_address,
            "region": node.region,
        },
    }


def _build_scheduler_snapshots(
    nodes: list[WorkerNode],
    online_flags: dict[str, bool],
) -> dict[str, NodeSchedulerInfo]:
    states_by_id = {}
    active_online_states = []
    for n in nodes:
        nid = str(n.id)
        is_online = online_flags.get(nid, False)
        st = build_node_scheduling_state(
            node_id=nid,
            node_name=n.node_name,
            hostname=n.hostname,
            region=n.region,
            max_slots=n.max_slots,
            assigned_slots=n.active_slots if is_online else 0,
            cpu_usage_pct=n.cpu_usage_pct if is_online else 0.0,
            memory_usage_pct=n.memory_usage_pct if is_online else 0.0,
            disk_free_gb=n.disk_free_gb,
            system_info=n.system_info,
            admin_tier=getattr(n, "admin_tier", None),
        )
        states_by_id[nid] = st
        if is_online and n.status == "online":
            active_online_states.append(st)

    share_map = compute_tier_share_map(active_online_states)
    out: dict[str, NodeSchedulerInfo] = {}
    for nid, st in states_by_id.items():
        out[nid] = NodeSchedulerInfo(
            tier=st.tier,
            tier_label=TIER_LABELS.get(st.tier, "Primary VPS"),
            hardware_weight=round(st.hardware_weight, 2),
            health_multiplier=round(st.health_multiplier, 2),
            effective_weight=round(st.effective_weight, 2),
            tier_share_pct=share_map.get(nid, 0.0),
        )
    return out


@router.get("", response_model=list[NodeResponse])
async def list_nodes(
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> list[NodeResponse]:
    """Lists all registered Edge Worker Nodes with online status and telemetry."""
    timeout_s = get_settings().edge_node_heartbeat_timeout_seconds
    nodes = (await db.execute(select(WorkerNode).order_by(WorkerNode.created_at.desc()))).scalars().all()
    online_info: dict[str, tuple[bool, Any]] = {
        str(n.id): _node_is_online(n.last_heartbeat_at, timeout_s) for n in nodes
    }
    sched_map = _build_scheduler_snapshots(
        list(nodes), {nid: info[0] for nid, info in online_info.items()}
    )
    result = []
    for n in nodes:
        nid = str(n.id)
        is_online, last_hb = online_info[nid]
        result.append(
            NodeResponse(
                id=nid,
                node_name=n.node_name,
                hostname=n.hostname,
                ip_address=n.ip_address,
                region=n.region,
                max_slots=n.max_slots,
                active_slots=n.active_slots if is_online else 0,
                cpu_usage_pct=float(n.cpu_usage_pct) if is_online else 0.0,
                memory_usage_pct=float(n.memory_usage_pct) if is_online else 0.0,
                disk_free_gb=float(n.disk_free_gb),
                status=n.status if is_online else "offline",
                is_online=is_online,
                version=n.version,
                last_heartbeat_at=last_hb,
                created_at=n.created_at,
                updated_at=n.updated_at,
                system_info=n.system_info or _build_fallback_system_info(n),
                admin_tier=getattr(n, "admin_tier", None),
                scheduler=sched_map.get(nid),
            )
        )
    return result


@router.get("/{node_id}", response_model=NodeDetailResponse)
async def get_node_detail(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> NodeDetailResponse:
    """Returns full configuration, resource telemetry, and active workloads for an Edge Node."""
    node_uuid = _parse_uuid_or_400(node_id, "node UUID")
    node = (await db.execute(select(WorkerNode).where(WorkerNode.id == node_uuid))).scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Node not found")

    now = utc_now()
    timeout_s = get_settings().edge_node_heartbeat_timeout_seconds
    is_online, last_hb = _node_is_online(node.last_heartbeat_at, timeout_s)
    fleet_nodes = (await db.execute(select(WorkerNode))).scalars().all()
    fleet_online = {str(n.id): _node_is_online(n.last_heartbeat_at, timeout_s)[0] for n in fleet_nodes}
    sched_info = _build_scheduler_snapshots(list(fleet_nodes), fleet_online).get(str(node.id))

    sessions_stmt = (
        select(RecordingSession, Target, Platform)
        .outerjoin(Target, RecordingSession.target_id == Target.id)
        .outerjoin(Platform, Target.platform_id == Platform.id)
        .where(
            RecordingSession.worker_id == node.node_name,
            RecordingSession.status.in_(["claimed", "recording", "finalizing", "processing"]),
        )
        .order_by(RecordingSession.created_at.desc())
    )
    sess_rows = (await db.execute(sessions_stmt)).all()

    active_items: list[NodeActiveSessionItem] = []
    for sess, target, platform in sess_rows:
        started_time = as_utc(sess.started_at)
        duration = max(0, int((now - started_time).total_seconds())) if started_time else None
        platform_code = platform.code if platform else (target.platform.code if target and target.platform else None)
        active_items.append(
            NodeActiveSessionItem(
                session_id=str(sess.id),
                target_id=str(target.id) if target else None,
                target_username=target.external_username if target else None,
                platform_code=platform_code,
                status=sess.status,
                phase=sess.phase,
                started_at=started_time,
                duration_seconds=duration,
                progress_done=sess.progress_done,
                progress_total=sess.progress_total,
                progress_bytes_done=sess.progress_bytes_done,
            )
        )

    completed_count = (
        await db.execute(
            select(func.count(RecordingSession.id)).where(
                RecordingSession.worker_id == node.node_name,
                RecordingSession.status == "finished",
            )
        )
    ).scalar() or 0

    env_config = {
        "NODE_NAME": node.node_name,
        "NODE_REGION": node.region,
        "MAX_CONCURRENT_SLOTS": node.max_slots,
        "HEARTBEAT_INTERVAL": 10,
        "SCRATCH_DIR": "/tmp/streamkeeper-edge",
        "EDGE_NODE_SCOPED_TOKENS": True,
        "TIKTOK_WORKER_RESOLVER_ENABLED": bool((get_settings().tiktok_worker_resolver_url or "").strip()),
    }
    effective_system_info = (
        node.system_info
        if (node.system_info and isinstance(node.system_info, dict) and len(node.system_info) > 0)
        else _build_fallback_system_info(node)
    )

    return NodeDetailResponse(
        id=str(node.id),
        node_name=node.node_name,
        hostname=node.hostname,
        ip_address=node.ip_address,
        region=node.region,
        max_slots=node.max_slots,
        active_slots=node.active_slots if is_online else 0,
        cpu_usage_pct=float(node.cpu_usage_pct) if is_online else 0.0,
        memory_usage_pct=float(node.memory_usage_pct) if is_online else 0.0,
        disk_free_gb=float(node.disk_free_gb),
        status=node.status if is_online else "offline",
        is_online=is_online,
        version=node.version,
        last_heartbeat_at=last_hb,
        created_at=node.created_at,
        updated_at=node.updated_at,
        active_sessions=active_items,
        recent_completed_count=completed_count,
        system_info=effective_system_info,
        admin_tier=getattr(node, "admin_tier", None),
        scheduler=sched_info,
        env_config=env_config,
    )


@router.patch("/{node_id}", response_model=dict[str, Any])
async def update_node(
    node_id: str,
    req: NodeUpdateRequest,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Updates edge node configuration or control state (pause/drain/resume)."""
    node_uuid = _parse_uuid_or_400(node_id, "node UUID")
    node = (await db.execute(select(WorkerNode).where(WorkerNode.id == node_uuid))).scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Node not found")

    if req.status:
        node.status = req.status
    if req.max_slots is not None:
        node.max_slots = req.max_slots
    if req.region:
        node.region = req.region
    if req.admin_tier is not None:
        node.admin_tier = req.admin_tier or None

    node.updated_at = utc_now()
    await db.commit()
    return {"status": "ok", "node_id": str(node.id), "current_status": node.status}


@router.delete("/{node_id}", response_model=dict[str, Any])
async def delete_node(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Deletes an Edge Worker Node from the fleet."""
    node_uuid = _parse_uuid_or_400(node_id, "node UUID")
    await db.execute(delete(WorkerNode).where(WorkerNode.id == node_uuid))
    await db.commit()
    return {"status": "ok", "deleted": node_id}

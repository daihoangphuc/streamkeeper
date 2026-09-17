"""API endpoints for Distributed Edge Worker Nodes & Fleet Management."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import re
import shutil
import tempfile
import time
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

from fastapi import APIRouter, Depends, File, Form, Header, HTTPException, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, require_role
from apps.api.export_jobs import export_jobs
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
    WorkerNode,
)
from packages.db.session import get_session
from packages.storage.telegram_client import TelegramFloodWaitError

log = get_logger("api.nodes")
router = APIRouter(prefix="/api/v1/nodes", tags=["nodes"])

# Headers mac dinh cho luong pull stream tren edge node — dung chung boi
# claim-job va refresh-stream de ca hai duong resolve ra cungmot dang payload.
_DEFAULT_STREAM_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Referer": "https://www.tiktok.com/",
}

# Ten file ma edge worker duoc phep day qua upload-segment. storage_key gom
# filename TRUC TIEP vao key tren storage, nen ten tuy y (vi du
# "../../<session-khac>/index.m3u8") cho phep ghi de du lieu cua session khac.
# Whitelist nay vua chan path traversal, vua la contract ro rang voi worker.
_SEG_FILENAME_RE = re.compile(r"^(seg_\d{5}(?:_p\d{2})?\.ts|thumb\.(?:jpg|jpeg|webp|png))$")


def _renditions_to_candidates(renditions) -> list[dict[str, Any]]:
    """Map StreamRendition tu adapter sang payload candidate cho edge worker."""
    out: list[dict[str, Any]] = []
    for r in renditions:
        out.append({
            "quality": r.quality,
            "protocol": getattr(r, "protocol", "flv" if ".flv" in r.url else "hls"),
            "url": r.url,
            "headers": r.headers or _DEFAULT_STREAM_HEADERS,
        })
    return out


# Schemas
class NodeRegisterRequest(BaseModel):
    node_name: str
    hostname: str | None = None
    ip_address: str | None = None
    region: str = "default"
    max_slots: int = 5
    version: str | None = "1.0.0"
    auth_token: str | None = None
    system_info: dict[str, Any] | None = None


class NodeHeartbeatRequest(BaseModel):
    node_name: str
    cpu_usage_pct: float = 0.0
    memory_usage_pct: float = 0.0
    disk_free_gb: float = 0.0
    active_slots: int = 0
    active_session_ids: list[str] = Field(default_factory=list)
    system_info: dict[str, Any] | None = None


class ClaimJobRequest(BaseModel):
    node_name: str
    region: str | None = None


class RefreshStreamRequest(BaseModel):
    node_name: str
    session_id: str


class ProgressReportRequest(BaseModel):
    session_id: str
    node_name: str
    phase: str | None = None
    progress_done: int = 0
    progress_total: int = 0
    progress_bytes_done: int = 0
    progress_bytes_total: int = 0


class FinishJobRequest(BaseModel):
    session_id: str
    node_name: str
    status: str = "finished"  # finished, failed
    error_message: str | None = None
    file_size_bytes: int | None = None
    duration_seconds: int | None = None
    resolution: str | None = None
    storage_key: str | None = None
    thumbnail_key: str | None = None
    format: str = "hls"
    segment_count: int = 0


class ExportJobClaimRequest(BaseModel):
    node_name: str


class ExportProgressRequest(BaseModel):
    job_id: str
    percent: float = 0.0
    out_time_seconds: float = 0.0
    phase: str = "remuxing"


class ExportFailRequest(BaseModel):
    job_id: str
    error: str = "export failed on edge worker"


class NodeResponse(BaseModel):
    id: str
    node_name: str
    hostname: str | None
    ip_address: str | None
    region: str
    max_slots: int
    active_slots: int
    cpu_usage_pct: float
    memory_usage_pct: float
    disk_free_gb: float
    status: str
    is_online: bool
    version: str | None
    last_heartbeat_at: datetime | None
    created_at: datetime
    updated_at: datetime | None = None
    system_info: dict[str, Any] = Field(default_factory=dict)


class NodeActiveSessionItem(BaseModel):
    session_id: str
    target_id: str | None = None
    target_username: str | None = None
    platform_code: str | None = None
    status: str
    phase: str | None = None
    started_at: datetime | None = None
    duration_seconds: int | None = None
    progress_done: int = 0
    progress_total: int = 0
    progress_bytes_done: int = 0


class NodeDetailResponse(NodeResponse):
    active_sessions: list[NodeActiveSessionItem] = Field(default_factory=list)
    recent_completed_count: int = 0
    system_info: dict[str, Any] = Field(default_factory=dict)
    env_config: dict[str, Any] = Field(default_factory=dict)


class NodeUpdateRequest(BaseModel):
    # Literal thay vi str tu do: gia tri lai ("banana") thi khong khop bat ky
    # nhanh nao trong cac check `status in (...)` va behave nhu online ngam.
    status: Literal["online", "paused", "draining"] | None = None
    max_slots: int | None = Field(default=None, ge=1, le=100)
    region: str | None = Field(default=None, min_length=1, max_length=32)


_open_registration_warned = False


async def _verify_node_auth(token: str | None, db: AsyncSession) -> bool:
    global _open_registration_warned
    expected = (get_settings().edge_node_auth_secret or "").strip()
    clean_token = (token or "").strip()

    # 1. Matching configured EDGE_NODE_AUTH_SECRET (Khuyen nghi cho production)
    if expected and clean_token and hmac.compare_digest(clean_token, expected):
        return True

    # 2. Fallback tuong thich: Matching valid User API Key (e.g. sk_...)
    # Giup dam bao 100% khong gay loi cho cac edge node dang dung API key
    # hoac khi nguoi dung cau hinh node bang API key cua tai khoan.
    if clean_token:
        from apps.api.auth import hash_api_key
        key_hash = hash_api_key(clean_token)
        user_res = await db.execute(select(User.id).where(User.api_key_hash == key_hash))
        if user_res.scalar_one_or_none() is not None:
            return True

    # 3. Khong co secret: FAIL-CLOSED — tu choi mac dinh. Truoc day day la
    # "dang ky mo" (fail-open): tren deployment public, bat ky ai cung register
    # node, claim job va upload du lieu tuy y vao Telegram storage. Gio chi mo
    # khi nguoi van hanh BAT co EDGE_NODE_ALLOW_OPEN_REGISTRATION=true
    # (moi truong dev/lab da cach ly).
    if not expected:
        if get_settings().edge_node_allow_open_registration:
            if not _open_registration_warned:
                log.warning(
                    "node_auth_open_registration",
                    hint=(
                        "EDGE_NODE_ALLOW_OPEN_REGISTRATION is enabled; any node can register and "
                        "claim jobs. Only use this on isolated dev/lab environments."
                    ),
                )
                _open_registration_warned = True
            return True
        log.warning(
            "node_auth_closed_no_secret",
            hint=(
                "EDGE_NODE_AUTH_SECRET is not set and open registration is disabled; node "
                "requests are rejected. Set EDGE_NODE_AUTH_SECRET (production) or "
                "EDGE_NODE_ALLOW_OPEN_REGISTRATION=true (dev/lab)."
            ),
        )
        return False

    return False


async def require_node_auth(
    x_node_auth: str | None = Header(None),
    db: AsyncSession = Depends(get_session),
) -> None:
    """FastAPI dependency enforcing edge worker node authentication."""
    if not await _verify_node_auth(x_node_auth, db):
        log.warning("node_auth_unauthorized", token_provided=bool(x_node_auth))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid node auth token")


@router.get("/auth-secret", response_model=dict[str, Any])
async def get_node_auth_secret(
    user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    """Trả về DẤU VÂN TAY của node auth secret — KHÔNG trả secret plain text.

    Trước đây endpoint trả full EDGE_NODE_AUTH_SECRET cho mọi Bearer API key
    hợp lệ, tức là bất kỳ ai có API key cũng sao chép được bí mật chia sẻ của
    cả fleet edge node ra khỏi server. Console UI chỉ cần hai thứ: (1) biết
    secret đã cấu hình chưa, (2) kiểm tra token người dùng dán vào có khớp
    không — cả hai đều đáp ứng được bằng fingerprint SHA-256 (12 hex đầu) mà
    không cần lộ secret. `auth_token` giờ chỉ là bản masked để hiển thị.
    """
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
    if not await _verify_node_auth(token, db):
        log.warning("node_register_unauthorized", node_name=req.node_name, token_provided=bool(token))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid node auth token")

    now = datetime.now(UTC)
    res = await db.execute(select(WorkerNode).where(WorkerNode.node_name == req.node_name))
    node = res.scalar_one_or_none()

    if node:
        node.hostname = req.hostname or node.hostname
        node.ip_address = req.ip_address or node.ip_address
        node.version = req.version or node.version
        if req.system_info:
            node.system_info = req.system_info
        # max_slots/region la config do admin kiem soat tu UI (PATCH) va duoc
        # edge worker tu dong sync lai qua heartbeat (max_slots). Ghi de bang
        # env cua worker moi lan node restart lam mat cau hinh admin da chinh,
        # nen chi dat 2 gia tri nay khi node DUOC TAO MOI; muon doi tren node
        # da co: dung PATCH, hoac xoa node roi cho no dang ky lai.
        node.status = "online"
        node.last_heartbeat_at = now
        node.updated_at = now
    else:
        node = WorkerNode(
            node_name=req.node_name,
            hostname=req.hostname,
            ip_address=req.ip_address,
            region=req.region,
            max_slots=req.max_slots,
            version=req.version,
            system_info=req.system_info,
            status="online",
            last_heartbeat_at=now,
        )
        db.add(node)

    await db.commit()
    await db.refresh(node)
    log.info("node_registered", node_name=node.node_name, region=node.region)
    return {
        "status": "ok",
        "node_id": str(node.id),
        "node_name": node.node_name,
        "region": node.region,
        "heartbeat_interval_seconds": 10,
    }


@router.post("/heartbeat", response_model=dict[str, Any])
async def heartbeat_node(
    req: NodeHeartbeatRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Receives periodic telemetry (CPU, RAM, Disk, Active slots) from an edge worker."""
    now = datetime.now(UTC)
    res = await db.execute(select(WorkerNode).where(WorkerNode.node_name == req.node_name))
    node = res.scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Node not registered")

    node.cpu_usage_pct = req.cpu_usage_pct
    node.memory_usage_pct = req.memory_usage_pct
    node.disk_free_gb = req.disk_free_gb
    node.active_slots = req.active_slots
    if req.system_info:
        node.system_info = req.system_info
    node.last_heartbeat_at = now
    if node.status == "offline":
        node.status = "online"

    # Touch heartbeat for active sessions on this node & reconcile dropped/orphaned sessions.
    # Chi cham nhung session ma CHINH node nay giu: neu cham moi session id bat ky ma node
    # gui len thi mot node loi (hoac bi lua) co the giu session cua node khac
    # song vinh vien va vo hieu hoa co che orphan recovery.
    valid_uuids: list[uuid.UUID] = []
    if req.active_session_ids:
        for sid in req.active_session_ids:
            try:
                valid_uuids.append(uuid.UUID(sid))
            except (ValueError, AttributeError, TypeError):
                continue
        if valid_uuids:
            try:
                await db.execute(
                    update(RecordingSession)
                    .where(
                        RecordingSession.id.in_(valid_uuids),
                        RecordingSession.worker_id == req.node_name,
                    )
                    .values(heartbeat_at=now)
                )
            except Exception as exc:
                # Neu DB loi mai mai ma khong log, session bi poller coi la stale
                # va bi thu hoi du node van con song -- phai thay duoc loi nay.
                log.warning("heartbeat.touch_sessions_failed", node_name=req.node_name, error=str(exc))

    # Tu dong giai phong nhung phien ma node da roi bo sau khi restart / crash:
    # Neu DB van nghi session dang thuoc node nay ('claimed' hoac 'recording') nhung
    # node da chay va bao cao danh sach active_session_ids khong chua session do
    # (va da qua 60s ke tu khi claim de tranh race condition), danh dau failed
    # de poller ngay lap tuc duoc phep tao phien ghi moi neu streamer van live!
    try:
        # Grace phải bao phủ claim + resolve renditions (~12s) + lệch heartbeat
        # 10s. 20s cũ khiến session vừa claim bị chính node đó đánh failed
        # "orphaned" trước khi edge kịp heartbeat lần đầu.
        claim_grace = now - timedelta(seconds=60)
        reconcile_query = (
            select(RecordingSession)
            .where(
                RecordingSession.worker_id == req.node_name,
                RecordingSession.status.in_(("claimed", "recording")),
                or_(
                    RecordingSession.started_at < claim_grace,
                    RecordingSession.heartbeat_at < claim_grace,
                ),
            )
        )
        orphans = (await db.execute(reconcile_query)).scalars().all()
        for orphaned_sess in orphans:
            if orphaned_sess.id not in valid_uuids:
                orphaned_sess.status = "failed"
                orphaned_sess.phase = "failed"
                orphaned_sess.error_message = f"orphaned: dropped by node {req.node_name} after restart/crash"
                orphaned_sess.ended_at = now
                log.warning(
                    "heartbeat.reconciled_orphaned_session",
                    session_id=str(orphaned_sess.id),
                    node_name=req.node_name,
                )
    except Exception as exc:
        log.warning("heartbeat.reconcile_orphans_failed", error=str(exc))

    await db.commit()
    return {
        "status": "ok",
        "ack_at": now.isoformat(),
        "max_slots": node.max_slots,
        "node_status": node.status,
    }


@router.post("/claim-job", response_model=dict[str, Any])
async def claim_job_for_node(
    req: ClaimJobRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Allows an Edge Worker to atomically claim the oldest pending recording session."""
    now = datetime.now(UTC)
    # Node PHAI da dang ky. Truoc day check la `if node and node.status in (...)`:
    # khi admin da xoa node (row khong ton tai) thi check bi bo qua va node "ma"
    # van nhan duoc job trong khi heartbeat cua no da bi 404.
    res = await db.execute(select(WorkerNode).where(WorkerNode.node_name == req.node_name))
    node = res.scalar_one_or_none()
    if node is None:
        return {"has_job": False, "reason": "node not registered"}
    if node.status in ("paused", "draining", "offline"):
        return {"has_job": False, "reason": f"node is {node.status}"}

    query = select(RecordingSession).where(
        RecordingSession.status == "pending",
        RecordingSession.stop_requested.is_(False),
    )
    if req.region and req.region != "default":
        query = query.where(
            or_(RecordingSession.node_region == req.region, RecordingSession.node_region.is_(None))
        )
    query = query.order_by(RecordingSession.created_at).limit(1)

    row = (await db.execute(query)).scalar_one_or_none()
    if not row:
        return {"has_job": False}

    # Atomically claim, roi COMMIT NGAY truoc khi goi network: update nam trong
    # transaction ma resolve renditions co the mat 6s+ (timeout wait_for) — giu
    # row lock + 1 connection cua pool suot cua so do, va tren SQLite thi giu
    # write lock cua ca DB lam nghet moi request ghi khac cua API. Claim da tu
    # nguyen nho guard `status == "pending"` trong UPDATE, khong can phai commit
    # cung renditions.
    session_id = row.id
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
            worker_id=req.node_name,
            heartbeat_at=now,
            started_at=now,
        )
    )
    if update_res.rowcount == 0:
        await db.rollback()
        return {"has_job": False}
    await db.commit()

    # Fetch Target details (doc nhanh, ngoai transaction claim da commit)
    target_res = await db.execute(select(Target).where(Target.id == row.target_id))
    target = target_res.scalar_one_or_none()

    # Pre-resolve stream candidate renditions (FLV / HLS with valid signatures)
    stream_candidates: list[dict[str, Any]] = []
    if target and target.external_username:
        # Khoi tao TRUOC try: neu resolve that bai ngay tu dau, fallback ben duoi
        # van kiem tra `adapter is not None` ma khong lo UnboundLocalError.
        adapter = None
        try:
            from packages.adapters.base import ResolvedTarget

            resolved = ResolvedTarget(
                platform_code=target.platform.code if target.platform else "tiktok",
                external_username=target.external_username,
                room_id=row.room_external_id,
            )
            # Tai su dung adapter tu registry dung chung (discovery) thay vi
            # tao moi TikTokAdapter cho MOI lan claim: moi instance tu khoi
            # tao httpx pool rieng roi bi vut bo ma khong ai close -> ro ri
            # socket tren master khi co nhieu edge worker poll lien tuc.
            if target.platform is not None:
                from apps.api.routers.discovery import get_adapter

                adapter = await get_adapter(db, target.platform)
            if adapter is None:
                from packages.adapters.tiktok.adapter import TikTokAdapter

                adapter = TikTokAdapter()
            renditions = await asyncio.wait_for(adapter.get_stream_renditions(resolved), timeout=7.0)
            stream_candidates = _renditions_to_candidates(renditions)
        except Exception as exc:
            log.warning("claim_job.renditions_resolve_failed", error=str(exc))

        # Fallback: neu resolve theo room_id cu that bai hoac chua co room_id,
        # thu resolve lai bang username khong truyen room_id de lay room_id moi nhat tu TikTok.
        if not stream_candidates and adapter is not None and target.external_username:
            try:
                fresh_resolved = ResolvedTarget(
                    platform_code=target.platform.code if target.platform else "tiktok",
                    external_username=target.external_username,
                    room_id=None,
                )
                fresh_renditions = await asyncio.wait_for(adapter.get_stream_renditions(fresh_resolved), timeout=5.0)
                stream_candidates = _renditions_to_candidates(fresh_renditions)
                if stream_candidates and fresh_resolved.room_id:
                    row.room_external_id = fresh_resolved.room_id
                    await db.execute(
                        update(RecordingSession)
                        .where(RecordingSession.id == session_id)
                        .values(room_external_id=fresh_resolved.room_id)
                    )
                    await db.commit()
                    log.info("claim_job.fresh_room_id_recovered", session_id=str(session_id), new_room=fresh_resolved.room_id)
            except Exception as fb_err:
                log.warning("claim_job.fresh_renditions_fallback_failed", error=str(fb_err))

    return {
        "has_job": True,
        "session": {
            "id": str(session_id),
            "target_id": str(row.target_id),
            "external_username": target.external_username if target else "unknown",
            "platform": target.platform.code if target and target.platform else "tiktok",
            "quality_pref": target.quality_pref if target else "source",
            "room_id": row.room_external_id,
            "stream_urls": stream_candidates,
            "stream_url": stream_candidates[0]["url"] if stream_candidates else None,
        },
    }


@router.post("/refresh-stream", response_model=dict[str, Any])
async def refresh_stream_for_node(
    req: RefreshStreamRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Cấp lại danh sách stream URL CHO MOT SESSION DANG GHI cua chinh node nay.

    Edge worker dung endpoint nay de respawn ffmpeg NGOAI cung mot session khi
    CDN ngat luong: thay vi ket thuc session (ban ghi bi vue thanh manh ~2 phut
    + hở giua cac manh), node xin URL moi va ghi tiep voi so segment tiep tuc.
    Tra ve kem `is_live` de node biet luong da ket thuc that su hay chi gap tran.
    """
    try:
        session_uuid = uuid.UUID(req.session_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid session UUID")

    sess_res = await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
    sess = sess_res.scalar_one_or_none()
    if not sess or sess.status not in ("claimed", "recording") or (
        sess.worker_id and sess.worker_id != req.node_name
    ):
        # Session khong ton tai / khong con ghi / khong phai cua node nay:
        # bao node dung lai thay vi cap URL cho job ma.
        return {"candidates": [], "is_live": False}

    target_res = await db.execute(select(Target).where(Target.id == sess.target_id))
    target = target_res.scalar_one_or_none()
    if target is None or target.platform is None:
        return {"candidates": [], "is_live": False}

    from packages.adapters.base import ResolvedTarget

    resolved = ResolvedTarget(
        platform_code=target.platform.code,
        external_username=target.external_username,
        external_user_id=target.external_user_id,
        room_id=sess.room_external_id or (target.metadata_json or {}).get("room_id"),
    )
    from apps.api.routers.discovery import get_adapter

    adapter = await get_adapter(db, target.platform)
    if adapter is None:
        from packages.adapters.tiktok.adapter import TikTokAdapter

        adapter = TikTokAdapter()

    candidates: list[dict[str, Any]] = []
    try:
        renditions = await asyncio.wait_for(adapter.get_stream_renditions(resolved), timeout=12.0)
        candidates = _renditions_to_candidates(renditions)
    except Exception as exc:
        log.warning("refresh_stream.renditions_failed", session_id=req.session_id, error=str(exc))

    if not candidates and adapter is not None and target.external_username:
        try:
            fresh_resolved = ResolvedTarget(
                platform_code=target.platform.code,
                external_username=target.external_username,
                room_id=None,
            )
            fresh_renditions = await asyncio.wait_for(adapter.get_stream_renditions(fresh_resolved), timeout=10.0)
            candidates = _renditions_to_candidates(fresh_renditions)
            if candidates and fresh_resolved.room_id and sess:
                sess.room_external_id = fresh_resolved.room_id
                await db.execute(
                    update(RecordingSession)
                    .where(RecordingSession.id == session_uuid)
                    .values(room_external_id=fresh_resolved.room_id)
                )
                await db.commit()
                log.info("refresh_stream.fresh_room_id_recovered", session_id=str(session_uuid), new_room=fresh_resolved.room_id)
        except Exception as fb_exc:
            log.warning("refresh_stream.fresh_fallback_failed", error=str(fb_exc))

    is_live: bool | None = None
    try:
        live_status = await asyncio.wait_for(adapter.check_live(resolved), timeout=10.0)
        is_live = bool(live_status.is_live)
    except Exception as exc:
        # Khong xac dinh duoc live status (TikTok block tam thoi): de None de
        # node tu quyet dinh theo cap failed_spawns cua no.
        log.info("refresh_stream.live_check_failed", session_id=req.session_id, err=str(exc))

    return {"candidates": candidates, "is_live": is_live}


@router.post("/report-progress", response_model=dict[str, Any])
async def report_progress(
    req: ProgressReportRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Updates live progress metrics for a session handled by an edge node."""
    try:
        session_uuid = uuid.UUID(req.session_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid session UUID")

    now = datetime.now(UTC)
    sess_res = await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
    sess = sess_res.scalar_one_or_none()
    if not sess or sess.status in ("failed", "completed", "finished", "stopped"):
        return {"status": "ok", "should_stop": True}

    # Ownership: session khong con thuoc node goi (worker_id khac, hoac da bi
    # clear sau auto-failover) thi bao node DUNG LAI thay vi cho no ghi de
    # progress/heartbeat cua node dang that su giu session.
    if sess.worker_id != req.node_name:
        log.info(
            "report_progress_not_owner",
            session_id=req.session_id,
            owner=sess.worker_id,
            reporter=req.node_name,
        )
        return {"status": "ok", "should_stop": True}

    # Edge worker bao progress dau tien = ffmpeg da thuc su ghi: nang "claimed"
    # len "recording" de trang thai phan anh that (truoc day session do edge
    # ghi nam o "claimed" suot ca buong ghi nen UI tinh "Dang ghi" thieu).
    values: dict[str, Any] = {
        "phase": req.phase,
        "progress_done": req.progress_done,
        "progress_total": req.progress_total,
        "progress_bytes_done": req.progress_bytes_done,
        "progress_bytes_total": req.progress_bytes_total,
        "progress_updated_at": now,
        "heartbeat_at": now,
    }
    if sess.status == "claimed":
        values["status"] = "recording"
    await db.execute(
        update(RecordingSession).where(RecordingSession.id == session_uuid).values(**values)
    )
    await db.commit()
    return {"status": "ok", "should_stop": bool(sess.stop_requested)}


@router.post("/upload-segment", response_model=dict[str, Any])
async def upload_segment(
    session_id: str = Form(...),
    filename: str = Form(...),
    file: UploadFile = File(...),
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Receives a recorded .ts segment from an Edge Node and stores it in Telegram Storage."""
    try:
        # Chi validate: session_id phai la UUID hop le, gia tri khong dung tiep.
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid session UUID")

    if not _SEG_FILENAME_RE.match(filename):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid segment filename")

    # Session phai ton tai: chan day segment vao key UUID tuy y khong lien quan
    # den bat ky phien ghi nao. (Ownership theo node khong kiem tra o day vi
    # request khong mang node_name — bo sung nho cap nhat wire protocol edge
    # worker, tranh lam vo uploads cua fleet cu trong luc rollout.)
    sess_res = await db.execute(
        select(RecordingSession.id).where(RecordingSession.id == uuid.UUID(session_id))
    )
    if sess_res.scalar_one_or_none() is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    storage_key = f"{session_id}/{filename}"
    from packages.storage import get_storage
    storage = get_storage()

    import shutil
    import tempfile
    with tempfile.NamedTemporaryFile(delete=False, suffix=".ts") as tmp:
        # copyfileobj la IO dong bo: voi segment hang chuc MB, chay truc tiep
        # tren event loop se chan moi request khac cua API trong suot lan doc.
        await asyncio.to_thread(shutil.copyfileobj, file.file, tmp)
        tmp_path = tmp.name

    try:
        if filename.endswith(".ts"):
            content_type = "video/mp2t"
        elif filename.endswith(".webp"):
            content_type = "image/webp"
        elif filename.endswith((".jpg", ".jpeg")):
            content_type = "image/jpeg"
        elif filename.endswith(".png"):
            content_type = "image/png"
        else:
            content_type = "application/octet-stream"

        from packages.db.storage_routing import get_session_storage_credentials
        chat_id, bot_token = await get_session_storage_credentials(db, uuid.UUID(session_id))

        res = await storage.upload_file(
            tmp_path, storage_key, content_type=content_type, chat_id=chat_id, bot_token=bot_token
        )

        return {"status": "ok", "key": storage_key, "size_bytes": res.size_bytes}
    except TelegramFloodWaitError as exc:
        # Bot Telegram dang bi flood-limit (co the keo dai hang gio). Tra 429
        # co retry_after de EDGE WORKER nghi upload dung nhip Telegram chi
        # dinh thay vi doi 500 roi retry danh nhau lien tuc.
        log.warning(
            "upload_segment.flood_wait",
            session_id=session_id,
            retry_after=int(exc.retry_after),
        )
        raise HTTPException(
            status_code=429,
            detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
        )
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)


@router.post("/upload-manifest", response_model=dict[str, Any])
async def upload_manifest(
    session_id: str = Form(...),
    manifest_content: str = Form(...),
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Receives the final index.m3u8 manifest from an Edge Node and uploads to Telegram Storage."""
    try:
        # Chi validate: session_id phai la UUID hop le, gia tri khong dung tiep.
        uuid.UUID(session_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid session UUID")

    # Doi xung voi upload-segment: manifest chi nhan duoc khi session that su
    # ton tai (retained flush sau flood van hop le vi session khong bi xoa).
    sess_res = await db.execute(
        select(RecordingSession.id).where(RecordingSession.id == uuid.UUID(session_id))
    )
    if sess_res.scalar_one_or_none() is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    storage_key = f"{session_id}/index.m3u8"
    from packages.storage import get_storage
    storage = get_storage()

    import tempfile

    from apps.postprocess_worker.finalize import close_playlist

    with tempfile.NamedTemporaryFile(delete=False, suffix=".m3u8", mode="w", encoding="utf-8") as tmp:
        tmp.write(manifest_content)
        tmp_path = tmp.name

    try:
        # Edge ffmpeg ghi voi omit_endlist (de stream con xem live duoc), nen
        # manifest nhan tu edge KHONG BAO GIO co ENDLIST. Luong master tu goi
        # close_playlist() truoc khi upload manifest cua minh, nhung duong edge
        # upload thang content -- thieu buoc nay thi moi ban ghi edge bi hls.js
        # coi la livestream: khong thanh tua, player dinh o live edge "dang
        # tai" mai khong het du da ket thuc.
        await asyncio.to_thread(close_playlist, tmp_path)
        from packages.db.storage_routing import get_session_storage_credentials
        chat_id, bot_token = await get_session_storage_credentials(db, uuid.UUID(session_id))

        res = await storage.upload_file(
            tmp_path, storage_key, content_type="application/x-mpegURL", chat_id=chat_id, bot_token=bot_token
        )
        return {"status": "ok", "key": storage_key, "size_bytes": res.size_bytes}
    except TelegramFloodWaitError as exc:
        log.warning(
            "upload_manifest.flood_wait",
            session_id=session_id,
            retry_after=int(exc.retry_after),
        )
        raise HTTPException(
            status_code=429,
            detail={"status": "flood_wait", "retry_after": int(exc.retry_after)},
        )
    finally:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)


@router.post("/finish-job", response_model=dict[str, Any])
async def finish_job(
    req: FinishJobRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Marks a session as finished or failed and creates RecordingFile record."""
    try:
        session_uuid = uuid.UUID(req.session_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid session UUID")

    now = datetime.now(UTC)
    session_res = await db.execute(select(RecordingSession).where(RecordingSession.id == session_uuid))
    sess = session_res.scalar_one_or_none()
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    # Ownership guard: session dang duoc node KHAC ghi truc tiep (worker_id khac
    # va van active — vi du node cu goi finish-job sau khi auto-failover da
    # redispatch session) thi KHONG cho node cu finalize: neu khong, no danh
    # dau finished + tao RecordingFile cua no de len ban ghi dang chay cua node
    # moi. Tra 200 "ignored" (chu khong 4xx) de flow flush retained ben edge
    # xem nhu xong va don sach scratch trong yen thay vi retry vo han. KHONG
    # chan khi worker_id la None (session vua duoc redispatch ve pending: node
    # cu tra footage that da ghi duoc — nguoi finish dau tien thang) va KHONG
    # chan trang thai terminal vi retained flush can chuyen failed -> finished.
    if (
        sess.worker_id
        and sess.worker_id != req.node_name
        and sess.status in ("claimed", "recording", "finalizing", "processing")
    ):
        log.warning(
            "finish_job.ownership_rejected",
            session_id=req.session_id,
            owner=sess.worker_id,
            reporter=req.node_name,
        )
        return {"status": "ignored", "final_status": sess.status}

    effective_status = req.status
    error_msg = req.error_message

    # GUARD: A session that captured 0 bytes or 0 segments is a failure, NOT a finished recording
    if effective_status == "finished":
        if (req.file_size_bytes or 0) <= 0 or (req.segment_count or 0) <= 0:
            effective_status = "failed"
            error_msg = error_msg or "Recording ended with 0 bytes or 0 segments"
            log.warning(
                "finish_job.zero_byte_session_rejected",
                session_id=req.session_id,
                size=req.file_size_bytes,
                segments=req.segment_count,
            )

    sess.status = effective_status
    sess.ended_at = now
    sess.error_message = error_msg

    if effective_status == "finished" and req.storage_key:
        file_rec = RecordingFile(
            session_id=session_uuid,
            storage_key=req.storage_key,
            thumbnail_key=req.thumbnail_key,
            file_size_bytes=req.file_size_bytes,
            duration_seconds=req.duration_seconds,
            resolution=req.resolution,
            format=req.format,
            segment_count=req.segment_count,
            state="active",
        )
        db.add(file_rec)
        await db.flush()

        # Lien ket quyen so huu ban ghi cho moi watcher cua target nay
        watcher_ids = (
            await db.execute(
                select(UserTarget.user_id).where(UserTarget.target_id == sess.target_id)
            )
        ).scalars().all()
        for uid in watcher_ids:
            db.add(UserRecording(user_id=uid, recording_file_id=file_rec.id))

    await db.commit()
    return {"status": "ok", "final_status": effective_status}


# Distributed Export Processing Endpoints
@router.post("/claim-export-job", response_model=dict[str, Any])
async def claim_export_job(
    req: ExportJobClaimRequest,
    _auth: None = Depends(require_node_auth),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Allows an Edge Worker Node to claim an in-flight export remuxing job."""
    res = await db.execute(select(WorkerNode).where(WorkerNode.node_name == req.node_name))
    node = res.scalar_one_or_none()
    if node is None:
        return {"has_job": False, "reason": "node not registered"}
    if node.status in ("paused", "draining", "offline"):
        return {"has_job": False, "reason": f"node is {node.status}"}

    job = export_jobs.get_pending_export()
    if not job or not job.playlist_url:
        return {"has_job": False}

    job.worker_id = req.node_name
    job.state = "running"
    job.phase = "remuxing"
    job.updated_at = time.monotonic()
    log.info("export.claimed_by_node", job_id=job.job_id, node_name=req.node_name)

    playlist_url = job.playlist_url
    if playlist_url.startswith("/media/"):
        playlist_url = f"/api/v1{playlist_url}"

    return {
        "has_job": True,
        "job": {
            "job_id": job.job_id,
            "recording_id": str(job.recording_id),
            "playlist_url": playlist_url,
            "duration_seconds": job.duration_seconds,
        },
    }


@router.post("/report-export-progress", response_model=dict[str, Any])
async def report_export_progress(
    req: ExportProgressRequest,
    _auth: None = Depends(require_node_auth),
) -> dict[str, Any]:
    job = export_jobs.get(req.job_id)
    if job:
        if req.out_time_seconds > 0:
            export_jobs.set_progress(req.job_id, req.out_time_seconds)
        elif req.percent > 0:
            job.percent = min(max(req.percent, 0.0), 99.9)
            job.phase = req.phase
            job.updated_at = time.monotonic()
    return {"status": "ok"}


@router.post("/upload-export-file", response_model=dict[str, Any])
async def upload_export_file(
    job_id: str = Form(...),
    file: UploadFile = File(...),
    _auth: None = Depends(require_node_auth),
) -> dict[str, Any]:
    """Receives completed remuxed MP4 from an Edge Node."""
    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Job not found")

    tmp_root = tempfile.gettempdir()
    tmp_dir = tempfile.mkdtemp(prefix="sk-export-", dir=tmp_root)
    export_jobs.set_work_dir(job_id, tmp_dir)
    out_path = os.path.join(tmp_dir, f"recording-{job.recording_id}.mp4")

    # Ghi file MP4 (co the hang GB) bang IO dong se chan event loop cua API:
    # day xuong thread pool giong nhu upload-segment.
    with open(out_path, "wb") as fh:
        await asyncio.to_thread(shutil.copyfileobj, file.file, fh)

    file_size = os.path.getsize(out_path)
    export_jobs.set_done(job_id, out_path, file_size)
    log.info("distributed_export_received", job_id=job_id, size_bytes=file_size)
    return {"status": "ok", "size_bytes": file_size}


@router.post("/fail-export-job", response_model=dict[str, Any])
async def fail_export_job(
    req: ExportFailRequest,
    _auth: None = Depends(require_node_auth),
) -> dict[str, Any]:
    export_jobs.set_failed(req.job_id, req.error)
    return {"status": "ok"}


# Admin Fleet Management Endpoints
@router.get("", response_model=list[NodeResponse])
async def list_nodes(
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> list[NodeResponse]:
    """Lists all registered Edge Worker Nodes with online status and telemetry."""
    now = datetime.now(UTC)
    timeout_threshold = now - timedelta(seconds=get_settings().edge_node_heartbeat_timeout_seconds)

    res = await db.execute(select(WorkerNode).order_by(WorkerNode.created_at.desc()))
    nodes = res.scalars().all()

    result = []
    for n in nodes:
        last_hb = n.last_heartbeat_at
        if last_hb is not None and last_hb.tzinfo is None:
            last_hb = last_hb.replace(tzinfo=UTC)
        is_online = bool(last_hb and last_hb >= timeout_threshold)
        result.append(
            NodeResponse(
                id=str(n.id),
                node_name=n.node_name,
                hostname=n.hostname,
                ip_address=n.ip_address,
                region=n.region,
                max_slots=n.max_slots,
                active_slots=n.active_slots,
                cpu_usage_pct=float(n.cpu_usage_pct),
                memory_usage_pct=float(n.memory_usage_pct),
                disk_free_gb=float(n.disk_free_gb),
                status=n.status if is_online else "offline",
                is_online=is_online,
                version=n.version,
                last_heartbeat_at=last_hb,
                created_at=n.created_at,
                updated_at=n.updated_at,
                system_info=n.system_info or _build_fallback_system_info(n),
            )
        )
    return result


def _build_fallback_system_info(node: WorkerNode) -> dict[str, Any]:
    """Honest minimal system_info for a node that has not reported one yet.

    Truoc day ham nay BI A du lieu de dashboard thay "day du": CPU model "AMD
    EPYC 7J13", so core, tong RAM/swap, dung luong dia 45/29GB, ten distro
    "Ubuntu 22.04.5 LTS", kernel, uptime 26 tuan, va country/city doan tu
    IP-prefix/hostname. Tat ca nhung gia tri do deu khong co trong thuc te va
    hien tren UI nhu la so lieu that. Bay gio fallback chi chua nhung gi master
    THUC SU biet tu cac cot telemetry cua worker_nodes: phan tram CPU/RAM, dia
    con trong, version agent, hostname/IP/region. UI guard bang ?. nen truong
    khong co thi khong render thay vi hien so lieu bia.
    """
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


@router.get("/{node_id}", response_model=NodeDetailResponse)
async def get_node_detail(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> NodeDetailResponse:
    """Returns full configuration, resource telemetry, and active workloads for a specific Edge Node."""
    try:
        node_uuid = uuid.UUID(node_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid node UUID")

    res = await db.execute(select(WorkerNode).where(WorkerNode.id == node_uuid))
    node = res.scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Node not found")

    now = datetime.now(UTC)
    timeout_threshold = now - timedelta(seconds=get_settings().edge_node_heartbeat_timeout_seconds)

    last_hb = node.last_heartbeat_at
    if last_hb is not None and last_hb.tzinfo is None:
        last_hb = last_hb.replace(tzinfo=UTC)
    is_online = bool(last_hb and last_hb >= timeout_threshold)

    # Fetch active sessions currently assigned/running on this node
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
    for s_row in sess_rows:
        sess: RecordingSession = s_row[0]
        target: Target | None = s_row[1]
        platform: Platform | None = s_row[2]

        started_time = sess.started_at
        if started_time is not None and started_time.tzinfo is None:
            started_time = started_time.replace(tzinfo=UTC)

        duration = None
        if started_time:
            duration = max(0, int((now - started_time).total_seconds()))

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

    # Count recent completed sessions on this node
    completed_stmt = select(func.count(RecordingSession.id)).where(
        RecordingSession.worker_id == node.node_name,
        RecordingSession.status == "finished",
    )
    completed_count = (await db.execute(completed_stmt)).scalar() or 0

    settings = get_settings()
    env_config = {
        "NODE_NAME": node.node_name,
        "NODE_REGION": node.region,
        "MAX_CONCURRENT_SLOTS": node.max_slots,
        "HEARTBEAT_INTERVAL": 10,
        "SCRATCH_DIR": "/tmp/streamkeeper-edge",
        "EDGE_NODE_AUTH_CONFIGURED": bool(settings.edge_node_auth_secret),
    }

    effective_system_info = node.system_info if (node.system_info and isinstance(node.system_info, dict) and len(node.system_info) > 0) else _build_fallback_system_info(node)

    return NodeDetailResponse(
        id=str(node.id),
        node_name=node.node_name,
        hostname=node.hostname,
        ip_address=node.ip_address,
        region=node.region,
        max_slots=node.max_slots,
        active_slots=node.active_slots,
        cpu_usage_pct=float(node.cpu_usage_pct),
        memory_usage_pct=float(node.memory_usage_pct),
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
    try:
        node_uuid = uuid.UUID(node_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid node UUID")

    res = await db.execute(select(WorkerNode).where(WorkerNode.id == node_uuid))
    node = res.scalar_one_or_none()
    if not node:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Node not found")

    if req.status:
        node.status = req.status
    if req.max_slots is not None:
        node.max_slots = req.max_slots
    if req.region:
        node.region = req.region

    node.updated_at = datetime.now(UTC)
    await db.commit()
    return {"status": "ok", "node_id": str(node.id), "current_status": node.status}


@router.delete("/{node_id}", response_model=dict[str, Any])
async def delete_node(
    node_id: str,
    _user: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    """Deletes an Edge Worker Node from the fleet."""
    try:
        node_uuid = uuid.UUID(node_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid node UUID")

    await db.execute(delete(WorkerNode).where(WorkerNode.id == node_uuid))
    await db.commit()
    return {"status": "ok", "deleted": node_id}

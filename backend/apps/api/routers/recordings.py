"""Recordings: list/browse/download(presigned)/delete/export (spec FR8)."""
from __future__ import annotations

import asyncio
import os
import time
import weakref
from datetime import date, datetime, timedelta, timezone
from datetime import time as dt_time
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import Boolean, and_, delete, func, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.sql.expression import FunctionElement

from apps.api.auth import (
    ensure_not_suspended,
    ensure_writer,
    get_current_user,
    is_admin_user,
    is_configured_super_admin,
    is_owner_privileged,
)
from apps.api.export_engine import (
    _ACTIVE_BACKGROUND_TASKS,
    _ACTIVE_EXPORT_TASKS,
    EXPORT_TTL_SECONDS,
    _export_slot,
    build_fallback_storyboard_vtt,
    detect_hw_h264_encoder,
    export_ffmpeg_args,
    export_ffmpeg_args_with_progress,
    export_job_cancelled,
    export_reencode_args,
    export_sign,
    export_tmp_root,
    export_verify,
    parse_ffmpeg_progress_line,
    run_export_ffmpeg,
    run_export_job,
    spawn_background_task,
    write_botapi_export_playlist,
    write_cached_export_playlist,
)
from apps.api.export_jobs import export_jobs
from apps.api.routers._node_scheduler import (
    TIER_PRIMARY_VPS,
    classify_node_tier,
    is_active_claimer,
)
from apps.api.schemas import (
    ExportJobOut,
    MediaUrlOut,
    PlaybackOut,
    PlaybackQoeIn,
    RecordingBulkDeleteIn,
    RecordingBulkDeleteOut,
    RecordingDeleteOut,
    RecordingOut,
    sanitize_public_error_text,
)
from apps.api.target_service import mark_unreferenced_recordings_deleting
from apps.postprocess_worker.deletion import signal_delete_worker
from packages.core.hls import (
    filter_hls_manifest_by_range,
    local_ts_segment_sizes,
    manifest_needs_sanitization,
    sanitize_vod_manifest,
)
from packages.core.i18n import t
from packages.core.logging import _mask_string, get_logger
from packages.core.plans import is_billing_enabled_for_user, resolve_user_entitlements
from packages.core.settings import get_settings
from packages.core.storyboard import format_vtt_ts, storyboard_layout, storyboard_vtt_body
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
    WorkerNode,
)
from packages.db.session import get_session, is_pool_timeout_error
from packages.storage import get_storage

router = APIRouter(prefix="/api/v1/recordings", tags=["recordings"])
log = get_logger("api.recordings")

_THUMB_PREWARM_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
_THUMB_PREWARM_INFLIGHT: set[str] = set()
_THUMB_PREWARM_CONCURRENCY = 4
_RECORDING_COUNT_CACHE_TTL_SECONDS = 15.0
_RECORDING_COUNT_CACHE_MAX = 512
_RECORDING_COUNT_CACHE: dict[tuple[object, ...], tuple[float, int]] = {}


def _get_thumb_prewarm_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _THUMB_PREWARM_SEMS.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(_THUMB_PREWARM_CONCURRENCY)
        _THUMB_PREWARM_SEMS[loop] = sem
    return sem


def _collect_missing_thumb_keys(candidates: list[tuple[str, str]], limit: int = 4) -> list[str]:
    missing: list[str] = []
    for key, c_path in candidates:
        if not os.path.exists(c_path):
            missing.append(key)
            if len(missing) >= limit:
                break
    return missing

# Re-exported engine symbols for tests.
_EXPORT_TTL_SECONDS = EXPORT_TTL_SECONDS
_export_ffmpeg_args = export_ffmpeg_args
_export_reencode_args = export_reencode_args
_export_ffmpeg_args_with_progress = export_ffmpeg_args_with_progress
_parse_ffmpeg_progress_line = parse_ffmpeg_progress_line
_export_job_cancelled = export_job_cancelled
_run_export_ffmpeg = run_export_ffmpeg
_spawn_background_task = spawn_background_task

__all__ = [
    "_ACTIVE_BACKGROUND_TASKS",
    "_ACTIVE_EXPORT_TASKS",
    "_EXPORT_TTL_SECONDS",
    "_detect_hw_h264_encoder",
    "_export_ffmpeg_args",
    "_export_ffmpeg_args_with_progress",
    "_export_job_cancelled",
    "_export_reencode_args",
    "_export_sign",
    "_export_slot",
    "_export_tmp_root",
    "_export_verify",
    "_owned_stmt",
    "_parse_ffmpeg_progress_line",
    "_run_export_ffmpeg",
    "_run_export_job",
    "_spawn_background_task",
    "_write_botapi_export_playlist",
    "_write_cached_export_playlist",
    "router",
]


def _export_sign(recording_id: str, exp: int) -> str:
    return export_sign(recording_id, exp, get_settings().secret_key or "change-me")


def _export_verify(recording_id: str, exp: str, sig: str) -> bool:
    return export_verify(recording_id, exp, sig, get_settings().secret_key or "change-me")


def _export_tmp_root() -> str:
    return export_tmp_root(get_settings())


def _detect_hw_h264_encoder() -> str | None:
    return detect_hw_h264_encoder(get_settings())


async def _write_cached_export_playlist(storage, storage_key: str, out_dir: str) -> str | None:
    return await write_cached_export_playlist(storage, storage_key, out_dir, get_settings())


async def _write_botapi_export_playlist(storage, storage_key: str, out_dir: str) -> str | None:
    return await write_botapi_export_playlist(storage, storage_key, out_dir, get_settings())


# Latest A-P10 warm token per storage key (bounded; see _warm_unless_r2_mirrored).
_WARM_UNLESS_TOKENS: dict[str, int] = {}


def _warm_unless_r2_mirrored(
    storage,
    storage_key: str,
    target_segment: int,
    window: int,
    warm_factory,
):
    """A-P10: run the R2-mirrored check inside the background warm task.

    Playback/seek-hint used to await this DB query before responding, adding
    a SQLite round trip to time-to-first-frame / the 202. The response
    contract is unchanged; only the skip decision moved off the request path.
    ``warm_factory`` is a zero-arg callable returning the warm coroutine, so
    no coroutine is created (and left unawaited) when the window is mirrored.

    A per-key latest-wins token (assigned synchronously at spawn time) stops
    a slow wrapper from an earlier seek/playback starting its warm after a
    newer one registered -- warm_* cancels stale same/other-prefix tasks, so
    an out-of-order start could cancel the current target's warm.
    """
    if len(_WARM_UNLESS_TOKENS) > 512:
        _WARM_UNLESS_TOKENS.clear()
    token = _WARM_UNLESS_TOKENS.get(storage_key, 0) + 1
    _WARM_UNLESS_TOKENS[storage_key] = token

    async def _runner() -> None:
        from apps.api.routers._telegram_media import segment_window_r2_mirrored

        if await segment_window_r2_mirrored(storage, storage_key, target_segment, window):
            return
        if _WARM_UNLESS_TOKENS.get(storage_key) != token:
            return
        await warm_factory()

    return _runner()


async def _run_export_job(
    job_id: str,
    recording_id: UUID,
    storage_key: str,
    file_size_bytes: int | None,
    seg_range: tuple[int, int] | None = None,
) -> None:
    await run_export_job(
        job_id,
        recording_id,
        storage_key,
        file_size_bytes,
        get_settings(),
        seg_range=seg_range,
    )


async def _run_export_job_after_node_grace(
    job_id: str,
    recording_id: UUID,
    storage_key: str,
    file_size_bytes: int | None,
    seg_range: tuple[int, int] | None,
    *,
    grace_seconds: float = 2.0,
) -> None:
    """Give an active primary VPS node first chance, then export locally."""
    job = export_jobs.get(job_id)
    if job is None:
        return
    await asyncio.sleep(max(0.0, grace_seconds))
    was_claimed = bool(job.worker_id)
    if was_claimed:
        while job.worker_id and job.state == "running":
            if time.monotonic() - job.updated_at > 120.0:
                log.warning("export.node_progress_stalled", job_id=job_id)
                job.worker_id = None
                job.state = "queued"
                job.phase = "queued"
                job.percent = 0.0
                job.out_time_seconds = 0.0
                job.downloaded = 0
                job.download_total = 0
                job.error = None
                job.updated_at = time.monotonic()
                break
            await asyncio.sleep(2.0)
        if job.state != "queued" or job.worker_id:
            return
        # A failed node explicitly schedules local fallback in fail_export_job.
        # Only this monitor's stale-progress path leaves a queued job for us.
        if job.task is not asyncio.current_task():
            return
    if job.state != "queued":
        return
    job.playlist_url = None
    await _run_export_job(job_id, recording_id, storage_key, file_size_bytes, seg_range)


class _JoinedWithinGrace(FunctionElement):
    """``added_at <= session_created_at + grace_seconds``, dialect-portable.

    Plain ``created_at + timedelta(seconds=60)`` compiles to
    ``created_at + ?``; on SQLite (prod) that is numeric addition on a
    datetime string (``'2027-01-01 ...' + '0:01:00'`` -> ``2027``), so the
    comparison was always false and legacy recordings were invisible even
    to members who joined the target before the session started.
    """

    type = Boolean()
    inherit_cache = True


@compiles(_JoinedWithinGrace, "sqlite")
def _joined_within_grace_sqlite(element, compiler, **kw):
    added_at, created_at, grace_seconds = list(element.clauses)
    return (
        f"((julianday({compiler.process(added_at, **kw)})"
        f" - julianday({compiler.process(created_at, **kw)})) * 86400.0"
        f" <= {compiler.process(grace_seconds, **kw)})"
    )


@compiles(_JoinedWithinGrace)  # PostgreSQL / interval-capable dialects
def _joined_within_grace_default(element, compiler, **kw):
    added_at, created_at, grace_seconds = list(element.clauses)
    return (
        f"({compiler.process(added_at, **kw)}"
        f" <= {compiler.process(created_at, **kw)}"
        f" + ({compiler.process(grace_seconds, **kw)} * interval '1 second'))"
    )


def _legacy_unheld_visible_clause(user_id: UUID):
    """Legacy/unheld recording visible only if it was created after the user
    joined the target (60s grace, mirroring session history) and is not
    already being deleted. Prevents a member who joins a public target
    today from viewing/exporting/deleting older unheld recordings."""
    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    # Session start (not finalize/file time) is the boundary: joining
    # mid-stream must not grant pre-join footage. A recording window is
    # the legitimate proof of mid-stream watching.
    joined_before_session = (
        select(literal(1))
        .select_from(UserTarget)
        .where(
            UserTarget.target_id == Target.id,
            UserTarget.user_id == user_id,
            UserTarget.status == "active",
            _JoinedWithinGrace(UserTarget.added_at, RecordingSession.created_at, 60),
        )
        .correlate(Target, RecordingSession)
        .exists()
    )
    has_window = (
        select(literal(1))
        .select_from(UserRecordingWindow)
        .where(
            UserRecordingWindow.session_id == RecordingSession.id,
            UserRecordingWindow.user_id == user_id,
            UserRecordingWindow.status != "empty",
        )
        .correlate(RecordingSession)
        .exists()
    )
    return (
        RecordingFile.owner_user_id.is_(None)
        & ~has_user_rec
        & (RecordingFile.state != "deleting")
        & (joined_before_session | has_window)
    )


def _owned_stmt(user: User, *, scope: str = "mine"):
    if scope == "all" and is_admin_user(user):
        return (
            select(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .where(RecordingFile.state != "deleted")
        )
    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    if is_configured_super_admin(user):
        # Super Admin default view ("mine") strictly separates regular member
        # recordings from Admin's own recordings while keeping legacy owner/unowned
        # recordings accessible. Pass ?scope=all for platform-wide admin audit.
        has_owner_user_rec = (
            select(literal(1))
            .select_from(UserRecording)
            .join(User, User.id == UserRecording.user_id)
            .where(
                UserRecording.recording_file_id == RecordingFile.id,
                func.lower(User.role) == "owner",
            )
            .correlate(RecordingFile)
            .exists()
        )
        return (
            select(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .outerjoin(
                UserRecording,
                (UserRecording.recording_file_id == RecordingFile.id)
                & (UserRecording.user_id == user.id),
            )
            .where(
                RecordingFile.state != "deleted",
                or_(
                    UserRecording.user_id.isnot(None),
                    RecordingFile.owner_user_id == user.id,
                    (
                        RecordingFile.owner_user_id.is_(None)
                        & or_(
                            ~has_user_rec,
                            has_owner_user_rec,
                        )
                    ),
                ),
            )
        )
    if is_admin_user(user):
        return (
            select(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .outerjoin(
                UserRecording,
                (UserRecording.recording_file_id == RecordingFile.id)
                & (UserRecording.user_id == user.id),
            )
            .where(
                RecordingFile.state != "deleted",
                or_(
                    UserRecording.user_id.isnot(None),
                    RecordingFile.owner_user_id == user.id,
                    (
                        RecordingFile.owner_user_id.is_(None)
                        & ~has_user_rec
                    ),
                ),
            )
        )
    return (
        select(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .outerjoin(
            UserRecording,
            (UserRecording.recording_file_id == RecordingFile.id)
            & (UserRecording.user_id == user.id),
        )
        .where(
            RecordingFile.state != "deleted",
            or_(
                UserRecording.user_id.isnot(None),
                RecordingFile.owner_user_id == user.id,
                _legacy_unheld_visible_clause(user.id),
            ),
        )
    )


async def _has_active_primary_export_node(session: AsyncSession) -> bool:
    """Return whether a tier 1 node is online and polling in this API process."""
    nodes = (
        await session.execute(
            select(
                WorkerNode.node_name,
                WorkerNode.hostname,
                WorkerNode.system_info,
                WorkerNode.admin_tier,
            ).where(
                WorkerNode.status == "online"
            )
        )
    ).all()
    return any(
        classify_node_tier(node_name, hostname, system_info, admin_tier=admin_tier)
        == TIER_PRIMARY_VPS
        and is_active_claimer(node_name, TIER_PRIMARY_VPS)
        for node_name, hostname, system_info, admin_tier in nodes
    )


def _owner_exclusive_recording_clause(user: User):
    """SQL predicate matching recordings held exclusively by another owner account.

    Mirrors the RBAC guard in ``_owned_recording`` so regular admins cannot
    bypass it through ``GET /recordings?scope=all`` (which would otherwise leak
    metadata, storage keys, and presigned thumbnail URLs for owner-only rows).
    Overview aggregates apply the same exclusion for regular admins.
    """
    admin_emails = sorted(get_settings().admin_emails_set)
    owner_holder = func.lower(User.role) == "owner"
    if admin_emails:
        owner_holder = or_(owner_holder, func.lower(User.email).in_(admin_emails))
    holder_exists = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    allowed_holder_exists = (
        select(literal(1))
        .select_from(UserRecording)
        .join(User, User.id == UserRecording.user_id)
        .where(
            UserRecording.recording_file_id == RecordingFile.id,
            or_(User.id == user.id, ~owner_holder),
        )
        .correlate(RecordingFile)
        .exists()
    )
    other_owner_owns = (
        select(literal(1))
        .select_from(User)
        .where(
            User.id == RecordingFile.owner_user_id,
            User.id != user.id,
            owner_holder,
        )
        .correlate(RecordingFile)
        .exists()
    )
    return or_(
        and_(holder_exists, ~allowed_holder_exists),
        and_(~holder_exists, other_owner_owns),
    )


def _inspected_user_recordings_stmt(target_user_id: UUID):
    """Exact read-only recording scope visible to a specific inspected user."""
    return (
        select(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .outerjoin(
            UserRecording,
            (UserRecording.recording_file_id == RecordingFile.id)
            & (UserRecording.user_id == target_user_id),
        )
        .where(
            RecordingFile.state != "deleted",
            or_(
                UserRecording.user_id.isnot(None),
                RecordingFile.owner_user_id == target_user_id,
                _legacy_unheld_visible_clause(target_user_id),
            ),
        )
    )



async def _release_pool_connection(session: AsyncSession, *rows: object) -> None:
    """Return the QueuePool connection before any network/file IO.

    The get_session dependency lives for the whole request; without this,
    handlers that then wait on Telegram (seek-hint manifest resolve,
    storyboard load, presign) pin one of the few pool slots for seconds.
    Under concurrent playback + node uploads that exhausted the 4+4 pool
    on prod (2027-01-02). Rows are expunged first so commit cannot expire
    attributes the handler still reads.
    """
    if session is None:
        return
    for row in rows:
        if row is not None:
            try:
                session.expunge(row)
            except Exception:  # noqa: BLE001 - already detached / snapshot row
                pass
    await session.commit()


async def _owned_recording(
    session: AsyncSession,
    user: User,
    recording_id: UUID,
    lang: str,
    *,
    allow_admin_inspect: bool = False,
) -> RecordingFile:
    if allow_admin_inspect and is_admin_user(user):
        row = (
            await session.execute(
                select(RecordingFile)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .join(Target, Target.id == RecordingSession.target_id)
                .where(RecordingFile.id == recording_id, RecordingFile.state != "deleted")
            )
        ).scalar_one_or_none()
        if row is None:
            raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
        if not is_owner_privileged(user):
            # Non-owner admin cannot inspect recordings exclusively held by another owner account.
            holder_users = (
                await session.execute(
                    select(User)
                    .join(UserRecording, UserRecording.user_id == User.id)
                    .where(UserRecording.recording_file_id == recording_id)
                )
            ).scalars().all()
            if holder_users and all(
                (h.role == "owner" or is_configured_super_admin(h)) and h.id != user.id
                for h in holder_users
            ):
                raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
            if not holder_users and row.owner_user_id is not None and row.owner_user_id != user.id:
                owner_u = await session.get(User, row.owner_user_id)
                if owner_u is not None and (
                    owner_u.role == "owner" or is_configured_super_admin(owner_u)
                ):
                    raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
        return row
    stmt_scope = "all" if is_configured_super_admin(user) else "mine"
    row = (
        await session.execute(_owned_stmt(user, scope=stmt_scope).where(RecordingFile.id == recording_id))
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
    return row


@router.get("", response_model=list[RecordingOut])
async def list_recordings(
    request: Request,
    response: Response,
    target_id: UUID | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, max_length=80),
    date_from: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    date_to: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    # JS getTimezoneOffset() (UTC - local) in minutes; 0 keeps legacy UTC boundaries.
    tz_offset_minutes: int = Query(0, ge=-840, le=840),
    scope: str = Query("mine", pattern="^(mine|all)$"),
    user_id: UUID | None = Query(None),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    q_str = q if isinstance(q, str) else None
    d_from = date_from if isinstance(date_from, str) else None
    d_to = date_to if isinstance(date_to, str) else None
    tz_off = tz_offset_minutes if isinstance(tz_offset_minutes, int) else 0
    tz_info = timezone(timedelta(minutes=-tz_off))
    l_val = limit if isinstance(limit, int) else 50
    o_val = offset if isinstance(offset, int) else 0
    scope_val = scope if isinstance(scope, str) else "mine"
    inspect_uid = user_id if isinstance(user_id, UUID) else None

    if inspect_uid is not None:
        if not is_admin_user(user):
            raise HTTPException(status_code=403, detail="Forbidden: insufficient role")
        inspected_user = await session.get(User, inspect_uid)
        if inspected_user is None:
            raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")
        if (
            (inspected_user.role == "owner" or is_configured_super_admin(inspected_user))
            and inspected_user.id != user.id
            and not is_owner_privileged(user)
        ):
            raise HTTPException(
                status_code=403,
                detail="Chỉ owner mới có quyền xem không gian của tài khoản owner khác.",
            )
        stmt = _inspected_user_recordings_stmt(inspected_user.id).where(
            RecordingFile.file_size_bytes > 0
        )
    else:
        stmt = _owned_stmt(user, scope=scope_val).where(RecordingFile.file_size_bytes > 0)
        if scope_val == "all" and is_admin_user(user) and not is_owner_privileged(user):
            # scope=all is platform-wide for regular admins, but owner-exclusive
            # recordings remain hidden at list level just like detail/playback.
            stmt = stmt.where(~_owner_exclusive_recording_clause(user))
    if target_id is not None:
        stmt = stmt.where(Target.id == target_id)
    if q_str:
        needle = f"%{q_str.strip().lower()}%"
        stmt = stmt.where(
            func.lower(RecordingFile.storage_key).like(needle)
            | func.lower(Target.external_username).like(needle)
            | func.lower(func.coalesce(RecordingSession.title, "")).like(needle)
            | func.lower(func.coalesce(Target.display_name, "")).like(needle)
        )
    if d_from:
        try:
            from_dt = datetime.combine(
                date.fromisoformat(d_from), dt_time.min, tzinfo=tz_info
            ).astimezone(timezone.utc)
            stmt = stmt.where(RecordingFile.created_at >= from_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_from format")
    if d_to:
        try:
            to_dt = datetime.combine(
                date.fromisoformat(d_to) + timedelta(days=1), dt_time.min, tzinfo=tz_info
            ).astimezone(timezone.utc)
            stmt = stmt.where(RecordingFile.created_at < to_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_to format")
    base_stmt = stmt
    stmt = base_stmt.order_by(RecordingFile.created_at.desc()).limit(l_val + 1).offset(o_val)
    rows = (await session.execute(stmt)).scalars().all()
    has_more = len(rows) > l_val
    rows = rows[:l_val]
    count_key = (
        str(user.id),
        is_admin_user(user),
        is_configured_super_admin(user),
        str(inspect_uid or ""),
        str(target_id or ""),
        scope_val,
        q_str.strip().lower() if q_str else "",
        d_from or "",
        d_to or "",
        tz_off,
    )
    cached_count = _RECORDING_COUNT_CACHE.get(count_key)
    if cached_count is not None and cached_count[0] <= time.monotonic():
        _RECORDING_COUNT_CACHE.pop(count_key, None)
        cached_count = None
    if not has_more and (o_val == 0 or len(rows) > 0):
        total_count = o_val + len(rows)
    elif cached_count is not None:
        total_count = cached_count[1]
    else:
        count_stmt = select(func.count()).select_from(
            base_stmt.with_only_columns(RecordingFile.id).subquery()
        )
        total_count = int((await session.execute(count_stmt)).scalar() or 0)
    now_mono = time.monotonic()
    if len(_RECORDING_COUNT_CACHE) >= _RECORDING_COUNT_CACHE_MAX:
        expired = [key for key, (expires_at, _) in _RECORDING_COUNT_CACHE.items() if expires_at <= now_mono]
        for key in expired:
            _RECORDING_COUNT_CACHE.pop(key, None)
        while len(_RECORDING_COUNT_CACHE) >= _RECORDING_COUNT_CACHE_MAX:
            _RECORDING_COUNT_CACHE.pop(next(iter(_RECORDING_COUNT_CACHE)), None)
    _RECORDING_COUNT_CACHE[count_key] = (
        now_mono + _RECORDING_COUNT_CACHE_TTL_SECONDS,
        total_count,
    )
    response.headers["X-Has-More"] = "1" if has_more else "0"
    response.headers["X-Total-Count"] = str(total_count)
    response.headers["Access-Control-Expose-Headers"] = "X-Has-More, X-Total-Count"

    # Release before thumbnail prewarm checks + per-row presign gather so a
    # list refresh during playback cannot pin a pool slot (round-2 audit).
    session_ids = list({f.session_id for f in rows})
    session_meta = {
        sid: (s_title, s_target_id, s_started_at)
        for sid, s_title, s_target_id, s_started_at in (
            await session.execute(
                select(
                    RecordingSession.id,
                    RecordingSession.title,
                    RecordingSession.target_id,
                    RecordingSession.started_at,
                ).where(RecordingSession.id.in_(session_ids))
            )
        ).all()
    } if rows else {}
    await _release_pool_connection(session, *rows)
    storage = get_storage()
    if getattr(storage, "cache_dir", None):
        from apps.api.routers._telegram_media import (
            _download_key_to_cache,
            _wait_for_foreground_idle,
        )

        async def _safe_prewarm(key: str) -> None:
            sem = _get_thumb_prewarm_semaphore()
            try:
                await _wait_for_foreground_idle()
                async with sem:
                    await _wait_for_foreground_idle()
                    await _download_key_to_cache(storage, key, storage.settings)
            except Exception as exc:  # noqa: BLE001
                log.debug("recordings.thumbnail_prewarm_failed", key=key, err=str(exc))
            finally:
                _THUMB_PREWARM_INFLIGHT.discard(key)

        thumb_candidates: list[tuple[str, str]] = []
        seen_thumb_keys: set[str] = set()
        for f in rows:
            tkey = f.thumbnail_key
            if not tkey or tkey in seen_thumb_keys or tkey in _THUMB_PREWARM_INFLIGHT:
                continue
            seen_thumb_keys.add(tkey)
            try:
                c_path = storage.cache_path_for(tkey)
            except Exception:  # noqa: BLE001
                continue
            thumb_candidates.append((tkey, c_path))

        if thumb_candidates:
            missing_keys = await asyncio.to_thread(_collect_missing_thumb_keys, thumb_candidates, 4)
            for key in missing_keys:
                if key not in _THUMB_PREWARM_INFLIGHT:
                    _THUMB_PREWARM_INFLIGHT.add(key)
                    _spawn_background_task(_safe_prewarm(key))

    if not rows:
        return []

    include_internal = is_admin_user(user)
    return await asyncio.gather(
        *(
            RecordingOut.from_model_async(
                f,
                title=(meta := session_meta.get(f.session_id, (None, None, None)))[0],
                target_id=meta[1],
                session_started_at=meta[2],
                include_internal=include_internal,
            )
            for f in rows
        )
    )


@router.get("/{recording_id}", response_model=RecordingOut)
async def get_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    s_row = (
        await session.execute(
            select(
                RecordingSession.title,
                RecordingSession.target_id,
                RecordingSession.started_at,
            ).where(RecordingSession.id == row.session_id)
        )
    ).first()
    s_title, s_target_id, s_started_at = s_row if s_row is not None else (None, None, None)
    await _release_pool_connection(session, row)
    return await RecordingOut.from_model_async(
        row,
        title=s_title,
        target_id=s_target_id,
        session_started_at=s_started_at,
        include_internal=is_admin_user(user),
    )


@router.get("/{recording_id}/playback", response_model=PlaybackOut)
async def playback_recording(
    recording_id: UUID,
    request: Request,
    prefetch: bool = Query(False),
    start_seconds: float | None = Query(None, ge=0),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user, request.state.lang)
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    await _release_pool_connection(session, row)
    storage = get_storage()
    if row.format == "hls":
        if not hasattr(storage, "presign_prefix"):
            raise HTTPException(
                status_code=501,
                detail="HLS playback is not supported by the active storage backend",
            )
        seg_start = getattr(row, "start_seg_idx", None)
        seg_end = getattr(row, "end_seg_idx", None)
        # ABR: serve master only when the low rung is ready and the serve
        # kill-switch is on; clips/legacy rows keep the single-rendition URL.
        use_master = (
            seg_start is None
            and getattr(row, "low_variant_state", None) == "ready"
            and getattr(get_settings(), "low_rendition_serve_enabled", True)
            and hasattr(storage, "presign_master")
        )
        if seg_start is not None and seg_end is not None and seg_end >= seg_start:
            url = await storage.presign_prefix(row.storage_key, seg_range=(seg_start, seg_end))
        elif use_master:
            base = row.storage_key.rsplit("/", 1)[0]
            url = await storage.presign_master(f"{base}/master.m3u8")
        else:
            url = await storage.presign_prefix(row.storage_key)
        if getattr(storage, "cache_dir", None):
            from apps.api.routers._telegram_media import (
                _cancel_stale_background_tasks,
                _note_viewer_activity,
                segment_index_for_time,
                segment_window_r2_mirrored,
                warm_playback_cache,
                warm_seek_cache,
            )

            is_prefetch = prefetch is True
            if not is_prefetch and hasattr(storage, "prefix_of"):
                _note_viewer_activity(storage.prefix_of(row.storage_key))
                _cancel_stale_background_tasks(storage.prefix_of(row.storage_key))
            resume_at = (
                float(start_seconds)
                if (
                    isinstance(start_seconds, (int, float))
                    and not isinstance(start_seconds, bool)
                    and start_seconds > 0
                )
                else 0.0
            )
            if resume_at > 0:

                async def _warm_from_resume() -> None:
                    resolved = await segment_index_for_time(
                        storage,
                        row.storage_key,
                        storage.settings,
                        resume_at,
                        seg_start=seg_start,
                        seg_end=seg_end,
                    )
                    window = 0 if is_prefetch else 3
                    target_seg: int | None = None
                    if resolved is not None and resolved > 0:
                        target_seg = int(resolved)
                    elif seg_start is not None and seg_start > 0:
                        target_seg = int(seg_start)
                    if target_seg is not None:
                        if await segment_window_r2_mirrored(
                            storage, row.storage_key, target_seg, window
                        ):
                            return
                        await warm_seek_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            target_seg,
                            window=window,
                        )
                    else:
                        opening_window = 2 if is_prefetch else 6
                        if await segment_window_r2_mirrored(
                            storage, row.storage_key, 0, opening_window
                        ):
                            return
                        await warm_playback_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            max_segments=opening_window,
                        )

                _spawn_background_task(_warm_from_resume())
            elif seg_start is not None and seg_start > 0:
                seek_window = 0 if is_prefetch else 3
                # A-P10: R2-mirrored check runs inside the background task,
                # not awaited on the playback response path.
                _spawn_background_task(
                    _warm_unless_r2_mirrored(
                        storage,
                        row.storage_key,
                        int(seg_start),
                        seek_window,
                        lambda: warm_seek_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            seg_start,
                            window=seek_window,
                        ),
                    )
                )
            else:
                opening_window = 2 if is_prefetch else 6
                _spawn_background_task(
                    _warm_unless_r2_mirrored(
                        storage,
                        row.storage_key,
                        0,
                        opening_window,
                        lambda: warm_playback_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            max_segments=opening_window,
                        ),
                    )
                )
                if use_master:
                    low_key = row.storage_key.rsplit("/", 1)[0] + "/low/index.m3u8"
                    _spawn_background_task(
                        warm_playback_cache(
                            storage, low_key, storage.settings, max_segments=6
                        )
                    )
    else:
        url = await storage.presign_download(row.storage_key)
    settings = get_settings()
    sample_rate = (
        max(0.0, min(1.0, float(getattr(settings, "playback_qoe_sample_rate", 1.0) or 0.0)))
        if getattr(settings, "playback_qoe_enabled", True)
        else 0.0
    )
    return {"url": url, "format": row.format, "qoe_sample_rate": sample_rate}



_QOE_SEEN: dict[tuple[str, int], float] = {}


@router.post("/{recording_id}/playback-qoe", status_code=204, include_in_schema=False)
async def playback_qoe(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Client QoE beacon: validate, dedupe, log + metrics. Never DB, never PII.

    Auth + ownership like playback (viewer may report; not a content
    mutation). Body is size-capped before parsing on the 1 GB box.
    """
    ensure_not_suspended(user, request.state.lang)
    settings = get_settings()
    if not getattr(settings, "playback_qoe_enabled", True):
        return Response(status_code=204)
    try:
        await _owned_recording(
            session, user, recording_id, request.state.lang, allow_admin_inspect=True
        )
    except Exception as exc:  # noqa: BLE001 - beacon is best-effort telemetry
        if is_pool_timeout_error(exc):
            return Response(status_code=204)
        raise
    await _release_pool_connection(session)
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type != "application/json":
        raise HTTPException(status_code=415, detail="expected application/json")
    body = b""
    async for chunk in request.stream():
        body += chunk
        if len(body) > 16_384:
            raise HTTPException(status_code=413, detail="qoe payload too large")
    try:
        import json as _json

        payload = PlaybackQoeIn.model_validate(_json.loads(body or b"{}"))
    except Exception:
        raise HTTPException(status_code=422, detail="invalid qoe payload") from None
    if payload.view_id:
        key = (payload.view_id, payload.seq)
        now = time.monotonic()
        if key in _QOE_SEEN:
            return Response(status_code=204)
        _QOE_SEEN[key] = now
        if len(_QOE_SEEN) > 4096:
            for stale in list(_QOE_SEEN)[:1024]:
                _QOE_SEEN.pop(stale, None)
    from packages.core import metrics as _m

    engine = payload.engine
    if payload.startup.click_to_frame_ms is not None:
        _m.playback_ttff_click_seconds.labels(engine=engine).observe(
            payload.startup.click_to_frame_ms / 1000.0
        )
    if payload.startup.mount_to_ready_ms is not None:
        _m.playback_ttff_mount_seconds.labels(engine=engine).observe(
            payload.startup.mount_to_ready_ms / 1000.0
        )
    # latency_ms holds cold seeks; buffered_latency_ms the buffered ones.
    for ms in payload.seeks.latency_ms:
        _m.playback_seek_seconds.labels(engine=engine, buffered="false").observe(ms / 1000.0)
    for ms in payload.seeks.buffered_latency_ms:
        _m.playback_seek_seconds.labels(engine=engine, buffered="true").observe(ms / 1000.0)
    for ms in payload.stalls.duration_ms:
        _m.playback_stall_seconds.labels(engine=engine).observe(ms / 1000.0)
    if payload.stalls.duration_ms:
        _m.playback_stall_time_seconds_total.labels(engine=engine).inc(
            sum(payload.stalls.duration_ms) / 1000.0
        )
    if payload.watch.play_ms:
        _m.playback_play_seconds_total.labels(engine=engine).inc(payload.watch.play_ms / 1000.0)
    if payload.frag.duration_median_ms:
        _m.playback_frag_duration_seconds.observe(payload.frag.duration_median_ms / 1000.0)
    if payload.frag.level_switches:
        _m.playback_level_switches_total.labels(engine=engine).inc(payload.frag.level_switches)
    for kind, count in (
        ("fatal", payload.errors.fatal_count),
        ("network", payload.errors.network_count),
        ("media", payload.errors.media_count),
    ):
        if count:
            _m.playback_errors_total.labels(engine=engine, kind=kind).inc(count)
    if payload.final:
        _m.playback_views_total.labels(
            engine=engine, outcome=payload.startup.outcome
        ).inc()
    log.info(
        "playback.qoe",
        recording_id=str(recording_id),
        view_id=payload.view_id,
        seq=payload.seq,
        final=payload.final,
        reason=payload.reason,
        engine=engine,
        qoe=payload.model_dump(),
    )
    return Response(status_code=204)


@router.post("/{recording_id}/seek-hint", status_code=202, include_in_schema=False)
async def seek_hint(
    recording_id: UUID,
    request: Request,
    segment: int | None = Query(None, ge=0, description="Target segment index (legacy clients)"),
    time_seconds: float | None = Query(None, ge=0, description="Timeline position the player seeked to"),
    hover: bool = Query(
        False,
        description="Hover pre-warm: pull only the hovered segment without look-ahead window",
    ),
    ahead: bool = Query(
        False,
        description="Continuous playhead lookahead warm: non-cancelling background warm for upcoming segments",
    ),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user, request.state.lang)
    try:
        row = await _owned_recording(
            session, user, recording_id, request.state.lang, allow_admin_inspect=True
        )
    except Exception as exc:  # noqa: BLE001 - seek warm is best-effort
        if is_pool_timeout_error(exc):
            return Response(status_code=204)
        raise
    await _release_pool_connection(session, row)
    storage = get_storage()
    if row.format != "hls" or not getattr(storage, "cache_dir", None):
        return Response(status_code=204)
    if time_seconds is None and segment is None:
        raise HTTPException(status_code=422, detail="time_seconds or segment is required")
    seg_start = getattr(row, "start_seg_idx", None)
    seg_end = getattr(row, "end_seg_idx", None)
    has_clip_range = seg_start is not None and seg_end is not None
    if time_seconds is not None:
        from apps.api.routers._telegram_media import segment_index_for_time

        resolved = await segment_index_for_time(
            storage,
            row.storage_key,
            storage.settings,
            time_seconds,
            seg_start=seg_start,
            seg_end=seg_end,
        )
        if resolved is None:
            return Response(status_code=204)
        if has_clip_range:
            resolved = max(int(seg_start), min(int(seg_end), resolved))
        segment = resolved
    elif has_clip_range and (segment < int(seg_start) or segment > int(seg_end)):
        raise HTTPException(status_code=403, detail="segment out of recording range")
    from apps.api.routers._telegram_media import warm_ahead_cache, warm_seek_cache

    is_ahead = ahead is True
    is_hover = hover is True
    warm_window = 0 if (is_hover and not is_ahead) else 3
    if has_clip_range:
        warm_window = min(warm_window, max(0, int(seg_end) - int(segment)))
    # In full R2 mode the edge Worker serves every mirrored segment straight
    # from R2; waking the VPS origin warm path would only burn CPU/bandwidth.
    # A-P10: that check now runs inside the background task so the 202 is not
    # gated on a DB query; the response contract is identical either way.
    warm_factory = (
        (
            lambda: warm_ahead_cache(
                storage,
                row.storage_key,
                storage.settings,
                segment,
                window=warm_window,
            )
        )
        if is_ahead
        else (
            lambda: warm_seek_cache(
                storage,
                row.storage_key,
                storage.settings,
                segment,
                window=warm_window,
            )
        )
    )
    _spawn_background_task(
        _warm_unless_r2_mirrored(
            storage, row.storage_key, int(segment), warm_window, warm_factory
        )
    )
    # ABR: warm the aligned low-rung window too so a level switch at the seek
    # target does not cold-start. Same segment index (alignment validated).
    if (
        not has_clip_range
        and getattr(row, "low_variant_state", None) == "ready"
        and getattr(get_settings(), "low_rendition_serve_enabled", True)
    ):
        low_key = row.storage_key.rsplit("/", 1)[0] + "/low/index.m3u8"
        _spawn_background_task(
            warm_seek_cache(
                storage, low_key, storage.settings, int(segment), window=warm_window
            )
        )
    return Response(status_code=202)


def _ensure_export_allowed(user: User, lang: str) -> None:
    """Enforce plan & trial gating for MP4 export and direct download."""
    _ = lang
    settings = get_settings()
    entitlements = resolve_user_entitlements(user, settings)
    if not entitlements.can_export_mp4:
        billing_enabled = is_billing_enabled_for_user(user, settings)
        if not billing_enabled:
            if entitlements.is_plan_expired:
                detail = (
                    "Your 7-day free trial has expired — MP4 export and download are paused. "
                    "Existing recordings remain viewable online."
                )
            else:
                detail = "MP4 export and download are currently disabled for this account."
        elif entitlements.is_plan_expired:
            detail = (
                "Your plan has expired. Upgrade to Pro or Studio to export and download MP4 files."
            )
        else:
            detail = "MP4 export requires a Pro plan or higher."
        raise HTTPException(status_code=403, detail=detail)


@router.get("/{recording_id}/download", response_model=MediaUrlOut)
async def download_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user, request.state.lang)
    _ensure_export_allowed(user, request.state.lang)
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    await _release_pool_connection(session, row)
    if row.format == "hls":
        raise HTTPException(
            status_code=409,
            detail="This recording is segmented (HLS); use /export-jobs to get an MP4.",
        )
    url = await get_storage().presign_download(row.storage_key, download=True)
    if not redirect:
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.get("/{recording_id}/thumbnail", response_model=MediaUrlOut)
async def thumbnail_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user, request.state.lang)
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    await _release_pool_connection(session, row)
    if not row.thumbnail_key:
        raise HTTPException(
            status_code=404, detail=t("error.thumbnail_not_found", request.state.lang)
        )
    url = await get_storage().presign_download(row.thumbnail_key)
    if not redirect:
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.post("/bulk-delete", status_code=202, response_model=RecordingBulkDeleteOut)
async def bulk_delete_recordings(
    body: RecordingBulkDeleteIn,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Bulk-delete up to 500 recordings in ONE DB transaction and wake the batch delete worker."""
    ensure_writer(user)
    requested_ids = list(dict.fromkeys(body.recording_ids))
    is_super = is_configured_super_admin(user)
    stmt_scope = "all" if is_super else "mine"

    owned_ids: list[UUID] = []
    for start in range(0, len(requested_ids), 500):
        chunk = requested_ids[start : start + 500]
        rows = (
            await session.execute(
                _owned_stmt(user, scope=stmt_scope).where(RecordingFile.id.in_(chunk))
            )
        ).scalars().all()
        owned_ids.extend(r.id for r in rows)

    owned_ids = list(dict.fromkeys(owned_ids))
    not_found_count = len(requested_ids) - len(owned_ids)
    if not owned_ids:
        return RecordingBulkDeleteOut(
            detail="deletion_accepted",
            accepted_count=0,
            queued_delete_count=0,
            unlinked_count=0,
            not_found_count=not_found_count,
            deleting_recordings=[],
        )

    my_linked_ids: set[UUID] = set()
    for start in range(0, len(owned_ids), 500):
        chunk = owned_ids[start : start + 500]
        linked = (
            await session.execute(
                select(UserRecording.recording_file_id).where(
                    UserRecording.user_id == user.id,
                    UserRecording.recording_file_id.in_(chunk),
                )
            )
        ).scalars().all()
        my_linked_ids.update(linked)

    if my_linked_ids:
        linked_list = list(my_linked_ids)
        for start in range(0, len(linked_list), 500):
            chunk = linked_list[start : start + 500]
            await session.execute(
                delete(UserRecording).where(
                    UserRecording.user_id == user.id,
                    UserRecording.recording_file_id.in_(chunk),
                )
            )

    if is_super:
        admin_forced = [fid for fid in owned_ids if fid not in my_linked_ids]
        for start in range(0, len(admin_forced), 500):
            chunk = admin_forced[start : start + 500]
            await session.execute(
                delete(UserRecording).where(UserRecording.recording_file_id.in_(chunk))
            )

    await session.flush()
    queued_ids, still_referenced = await mark_unreferenced_recordings_deleting(
        session, owned_ids, fallback_owner_id=user.id
    )
    await session.commit()

    # Wake the decoupled coalesced delete worker immediately (<= 1s) without
    # flooding finalize_queue or blocking live stream finalizations.
    if queued_ids or len(owned_ids) > len(still_referenced):
        signal_delete_worker()

    unlinked_count = len(still_referenced)
    log.info(
        "recordings.bulk_deleted",
        user_id=str(user.id),
        accepted=len(owned_ids),
        queued_delete=len(queued_ids),
        unlinked=unlinked_count,
        not_found=not_found_count,
    )
    return RecordingBulkDeleteOut(
        detail="deletion_accepted",
        accepted_count=len(owned_ids),
        queued_delete_count=len(queued_ids),
        unlinked_count=unlinked_count,
        not_found_count=not_found_count,
        deleting_recordings=queued_ids,
    )


@router.delete("/{recording_id}", status_code=202, response_model=RecordingDeleteOut)
async def delete_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_writer(user)
    from apps.worker.queue import finalize_queue

    row = await _owned_recording(session, user, recording_id, request.state.lang)
    del_res = await session.execute(
        delete(UserRecording).where(
            UserRecording.user_id == user.id,
            UserRecording.recording_file_id == recording_id,
        )
    )
    if is_configured_super_admin(user) and (del_res.rowcount or 0) == 0:
        await session.execute(
            delete(UserRecording).where(UserRecording.recording_file_id == recording_id)
        )
    await session.flush()

    remaining = (
        await session.execute(
            select(func.count())
            .select_from(UserRecording)
            .where(UserRecording.recording_file_id == recording_id)
        )
    ).scalar_one()

    if remaining == 0:
        if row.state != "deleting":
            if row.owner_user_id is None:
                row.owner_user_id = user.id
            row.state = "deleting"
            row.delete_progress_done = 0
            row.delete_error = None
            session.add(row)
            await session.commit()

            signal_delete_worker()
            pushed = await finalize_queue.put_unique("delete_recording", str(row.id))
            if not pushed:
                log.info("delete_recording.local_enqueue_skipped", recording_id=str(row.id))
        else:
            await session.commit()
            signal_delete_worker()
    else:
        await session.commit()
        log.info(
            "delete_recording.unlinked_for_user",
            recording_id=str(recording_id),
            user_id=str(user.id),
            remaining=remaining,
        )

    return {"detail": "deletion_accepted", "recording_id": str(recording_id)}


@router.post("/{recording_id}/export-jobs", status_code=202, response_model=ExportJobOut)
async def create_export_job(
    recording_id: UUID,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_writer(user)
    ensure_not_suspended(user, request.state.lang)
    _ensure_export_allowed(user, request.state.lang)
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    await _release_pool_connection(session, row)
    if row.format != "hls":
        raise HTTPException(status_code=400, detail="only HLS recordings need export")

    cached_job = await asyncio.to_thread(export_jobs.find_cached, recording_id, user.id)
    if cached_job:
        response.status_code = 200
        return {
            "job_id": cached_job.job_id,
            "state": "done",
            "percent": 100.0,
            "queue_position": 0,
            "cached": True,
        }

    for j in export_jobs.jobs.values():
        if j.recording_id == recording_id and j.user_id == user.id and j.state in ("queued", "running"):
            return {
                "job_id": j.job_id,
                "state": j.state,
                "percent": j.percent,
                "queue_position": export_jobs.queue_position(j.job_id),
                "cached": False,
            }

    seg_start = getattr(row, "start_seg_idx", None)
    seg_end = getattr(row, "end_seg_idx", None)
    seg_range = (int(seg_start), int(seg_end)) if seg_start is not None and seg_end is not None else None
    job = export_jobs.create(recording_id, user.id, row.duration_seconds)
    use_edge_node = False
    settings = get_settings()
    if getattr(settings, "r2_offload_exports", True):
        try:
            from packages.storage.r2_offload import is_r2_configured

            storage = get_storage()
            if (
                is_r2_configured(settings)
                and hasattr(storage, "presign_prefix")
                and await _has_active_primary_export_node(session)
            ):
                job.playlist_url = (
                    await storage.presign_prefix(row.storage_key, seg_range=seg_range)
                    if seg_range is not None
                    else await storage.presign_prefix(row.storage_key)
                )
                use_edge_node = True
                log.info("export.node_dispatch_started", job_id=job.job_id)
        except Exception as exc:  # noqa: BLE001 - local export remains available
            job.playlist_url = None
            log.warning("export.node_dispatch_unavailable", job_id=job.job_id, error=str(exc))

    if use_edge_node:
        task = asyncio.create_task(
            _run_export_job_after_node_grace(
                job.job_id,
                recording_id,
                row.storage_key,
                row.file_size_bytes,
                seg_range,
            )
        )
    else:
        task = asyncio.create_task(
            _run_export_job(
                job.job_id,
                recording_id,
                row.storage_key,
                row.file_size_bytes,
                seg_range=seg_range,
            )
        )
    job.task = task
    _ACTIVE_EXPORT_TASKS.add(task)
    task.add_done_callback(_ACTIVE_EXPORT_TASKS.discard)
    return {
        "job_id": job.job_id,
        "state": "queued",
        "percent": 0.0,
        "queue_position": export_jobs.queue_position(job.job_id),
        "cached": False,
    }


@router.get("/export-jobs/{job_id}", response_model=ExportJobOut)
async def get_export_job(
    job_id: str,
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user)
    _ensure_export_allowed(user, "en")
    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    if job.user_id != user.id:
        raise HTTPException(status_code=403, detail="forbidden")

    download_url = None
    if job.state == "done":
        if job.remote_r2_key:
            download_url = await get_storage().presign_download(job.remote_r2_key, download=True)
        else:
            exp = int(time.time()) + EXPORT_TTL_SECONDS
            sig = _export_sign(job.job_id, exp)
            download_url = f"/api/v1/recordings/{job.recording_id}/export-download?job_id={job.job_id}&exp={exp}&sig={sig}"

    raw_err = sanitize_public_error_text(job.error)
    safe_err = (
        raw_err
        if is_admin_user(user) or not raw_err or raw_err == "cancelled"
        else "Export failed"
    )
    return {
        "job_id": job.job_id,
        "state": job.state,
        "phase": job.phase,
        "percent": job.percent,
        "queue_position": export_jobs.queue_position(job.job_id),
        "downloaded": job.downloaded,
        "download_total": job.download_total,
        "out_time_seconds": job.out_time_seconds,
        "duration_seconds": job.duration_seconds,
        "error": safe_err,
        "download_url": download_url,
    }


@router.delete("/export-jobs/{job_id}", response_model=dict)
async def cancel_export_job(
    job_id: str,
    user: User = Depends(get_current_user),
):
    """Cancel a queued export job."""
    ensure_writer(user)
    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    if job.user_id != user.id:
        raise HTTPException(status_code=403, detail="forbidden")
    if job.state == "done":
        return {"status": "ok", "state": "done"}
    if not export_jobs.cancel(job_id):
        raise HTTPException(status_code=409, detail="job already running, try again shortly")
    return {"status": "ok", "state": "failed"}


@router.get("/{recording_id}/storyboard.vtt")
async def storyboard_vtt(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """WebVTT scrubbing preview (sprite sheet with single-thumbnail per-segment fallback)."""
    from apps.api.routers._telegram_media import _load_clean_manifest_body

    ensure_not_suspended(user, request.state.lang)
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
    # Round-2 incident: storyboard pinned its pool connection through the
    # cold manifest load (seconds), starving segment lookups on the 4+4
    # pool. Release before any storage IO, like playback/seek-hint.
    await _release_pool_connection(session, row)
    if row.format != "hls":
        raise HTTPException(status_code=400, detail="only HLS recordings have a storyboard")
    storage = get_storage()
    settings = get_settings()
    seg_start = getattr(row, "start_seg_idx", None)
    seg_end = getattr(row, "end_seg_idx", None)
    has_clip_range = seg_start is not None and seg_end is not None

    async def _safe_thumb_url() -> str | None:
        if not row.thumbnail_key:
            return None
        try:
            return await storage.presign_download(row.thumbnail_key)
        except Exception:  # noqa: BLE001
            return None

    async def _fallback_single_cue_or_503() -> Response:
        thumb = await _safe_thumb_url()
        if duration > 0 and thumb:
            return Response(
                content=f"WEBVTT\n\n00:00:00.000 --> {format_vtt_ts(duration)}\n{thumb}\n\n",
                media_type="text/vtt",
                headers={"Cache-Control": "private, max-age=60"},
            )
        raise HTTPException(
            status_code=503,
            detail="Storyboard temporarily unavailable",
            headers={"Retry-After": "2"},
        ) from None

    duration = float(row.duration_seconds or 0)
    use_sprite_sheet = bool(
        row.storyboard_key
        and duration > 0
        and (not has_clip_range or os.path.basename(row.storyboard_key) != "storyboard.jpg")
    )
    if use_sprite_sheet:
        layout = storyboard_layout(
            duration,
            max_tiles=int(settings.storyboard_max_tiles),
            min_duration_seconds=float(settings.storyboard_min_duration_seconds),
        )
        if layout is not None:
            try:
                sprite_url = await storage.presign_download(row.storyboard_key)
            except Exception:  # noqa: BLE001
                sprite_url = None
            if sprite_url:
                return Response(
                    content=storyboard_vtt_body(layout, sprite_url, duration),
                    media_type="text/vtt",
                    headers={"Cache-Control": "private, max-age=3600"},
                )

    try:
        if getattr(storage, "supports_local_path", False) or hasattr(storage, "resolve"):
            manifest_path = storage.resolve(row.storage_key)

            def _read_local_manifest() -> str:
                with open(manifest_path, encoding="utf-8") as fh:
                    return fh.read()

            body = await asyncio.to_thread(_read_local_manifest)
            if manifest_needs_sanitization(body):
                seg_sizes = await asyncio.to_thread(
                    local_ts_segment_sizes, os.path.dirname(manifest_path)
                )
                body = sanitize_vod_manifest(body, segment_sizes=seg_sizes or None)
        else:
            body = await _load_clean_manifest_body(storage, row.storage_key, storage.settings)
        if has_clip_range:
            body = filter_hls_manifest_by_range(body, (int(seg_start), int(seg_end)))
    except HTTPException as exc:
        if exc.status_code == 404:
            raise
        log.warning(
            "recording.manifest_load_failed",
            recording_id=str(recording_id),
            storage_key=row.storage_key,
            status_code=exc.status_code,
            error=_mask_string(str(exc.detail)),
        )
        return await _fallback_single_cue_or_503()
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "recording.manifest_load_failed",
            recording_id=str(recording_id),
            storage_key=row.storage_key,
            error=_mask_string(str(exc)),
        )
        return await _fallback_single_cue_or_503()

    thumb_url = await _safe_thumb_url()
    vtt = build_fallback_storyboard_vtt(body, thumb_url)
    if vtt is None:
        raise HTTPException(status_code=404, detail="no segments in manifest")
    return Response(
        content=vtt,
        media_type="text/vtt",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.get("/{recording_id}/export-download")
async def export_download(
    recording_id: UUID,
    job_id: str = Query(...),
    exp: str = Query(...),
    sig: str = Query(...),
):
    if not _export_verify(job_id, exp, sig):
        raise HTTPException(status_code=403, detail="invalid or expired export link")

    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")

    if job.state != "done" or job.recording_id != recording_id:
        raise HTTPException(status_code=404, detail="file not found")

    if job.remote_r2_key:
        from fastapi.responses import RedirectResponse

        signed_r2_url = await get_storage().presign_download(job.remote_r2_key, download=True)
        return RedirectResponse(url=signed_r2_url, status_code=307)

    if not job.file_path or not await asyncio.to_thread(os.path.exists, job.file_path):
        raise HTTPException(status_code=404, detail="file not found")

    # A-P9: private browser cache bounded by the signed link's remaining
    # lifetime (cap 1h); never public, never past exp.
    try:
        exp_remaining = int(exp) - int(time.time())
    except (TypeError, ValueError):
        exp_remaining = 0
    max_age = max(0, min(3600, exp_remaining))
    return FileResponse(
        job.file_path,
        media_type="video/mp4",
        filename=f"{recording_id}.mp4",
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": f"private, max-age={max_age}",
        },
    )


@router.post("/cleanup-empty", response_model=dict)
async def cleanup_empty_recordings(
    scope: str = Query("mine", pattern="^(mine|all)$"),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
) -> dict:
    """Purges ghost 0-byte or <= 5s recording files safely via the deletion queue."""
    ensure_writer(user)
    from apps.worker.queue import finalize_queue

    scope_val = scope if isinstance(scope, str) else "mine"
    is_super_all = scope_val == "all" and is_configured_super_admin(user)
    stmt = _owned_stmt(user, scope="all" if is_super_all else "mine").where(
        RecordingFile.state == "active",
        or_(
            RecordingFile.file_size_bytes <= 0,
            RecordingFile.file_size_bytes.is_(None),
            RecordingFile.duration_seconds <= 5,
        ),
    )
    rows = (await session.execute(stmt)).scalars().all()
    file_ids = [r.id for r in rows]
    sess_ids = list({r.session_id for r in rows if r.session_id})

    queued_delete_ids: list[str] = []
    deleted_session_files: list[UUID] = []
    if file_ids:
        if is_super_all:
            for start in range(0, len(file_ids), 500):
                chunk = file_ids[start : start + 500]
                await session.execute(
                    delete(UserRecording).where(UserRecording.recording_file_id.in_(chunk))
                )
        else:
            for start in range(0, len(file_ids), 500):
                chunk = file_ids[start : start + 500]
                await session.execute(
                    delete(UserRecording).where(
                        UserRecording.user_id == user.id,
                        UserRecording.recording_file_id.in_(chunk),
                    )
                )
        await session.flush()
        queued_delete_ids, still_referenced = await mark_unreferenced_recordings_deleting(
            session, file_ids, fallback_owner_id=user.id
        )
        deleted_session_files = [fid for fid in file_ids if fid not in still_referenced]

    updated_sessions_count = 0
    if sess_ids and deleted_session_files:
        active_file_exists = (
            select(literal(1))
            .select_from(RecordingFile)
            .where(
                RecordingFile.session_id == RecordingSession.id,
                RecordingFile.state.notin_(("deleted", "deleting")),
            )
            .correlate(RecordingSession)
            .exists()
        )
        for start in range(0, len(sess_ids), 500):
            chunk = sess_ids[start : start + 500]
            sess_res = await session.execute(
                update(RecordingSession)
                .where(
                    RecordingSession.id.in_(chunk),
                    RecordingSession.status.in_(("finished", "completed")),
                    ~active_file_exists,
                )
                .values(status="failed", error_message="Cleaned up: 0 bytes captured")
            )
            updated_sessions_count += int(sess_res.rowcount or 0)
    await session.commit()
    if queued_delete_ids:
        signal_delete_worker()
        for rec_id in queued_delete_ids:
            await finalize_queue.put_unique("delete_recording", rec_id)
    log.info(
        "recordings.empty_cleaned",
        deleted_files=len(file_ids),
        queued_deletes=len(queued_delete_ids),
        updated_sessions=updated_sessions_count,
    )
    return {
        "status": "ok",
        "deleted_files": len(file_ids),
        "updated_sessions": updated_sessions_count,
    }

"""Recordings: list/browse/download(presigned)/delete/export (spec FR8)."""
from __future__ import annotations

import asyncio
import os
import time
import weakref
from datetime import datetime, timedelta
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import delete, func, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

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
from apps.api.schemas import (
    ExportJobOut,
    MediaUrlOut,
    PlaybackOut,
    RecordingDeleteOut,
    RecordingOut,
    sanitize_public_error_text,
)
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
    UserTarget,
)
from packages.db.session import get_session
from packages.storage import get_storage

router = APIRouter(prefix="/api/v1/recordings", tags=["recordings"])
log = get_logger("api.recordings")

_THUMB_PREWARM_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
_THUMB_PREWARM_INFLIGHT: set[str] = set()
_THUMB_PREWARM_CONCURRENCY = 4


def _get_thumb_prewarm_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _THUMB_PREWARM_SEMS.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(_THUMB_PREWARM_CONCURRENCY)
        _THUMB_PREWARM_SEMS[loop] = sem
    return sem


def _collect_missing_thumb_keys(candidates: list[tuple[str, str]], limit: int = 8) -> list[str]:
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


def _owned_stmt(user: User, *, scope: str = "mine"):
    if scope == "all" and is_configured_super_admin(user):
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
    user_watches_target = (
        select(literal(1))
        .select_from(UserTarget)
        .where(
            UserTarget.target_id == Target.id,
            UserTarget.user_id == user.id,
        )
        .correlate(Target)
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
                    & ~has_user_rec
                    & user_watches_target
                ),
            ),
        )
    )


def _inspected_user_recordings_stmt(target_user_id: UUID):
    """Exact read-only recording scope visible to a specific inspected user."""
    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    user_watches_target = (
        select(literal(1))
        .select_from(UserTarget)
        .where(
            UserTarget.target_id == Target.id,
            UserTarget.user_id == target_user_id,
        )
        .correlate(Target)
        .exists()
    )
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
                (
                    RecordingFile.owner_user_id.is_(None)
                    & ~has_user_rec
                    & user_watches_target
                ),
            ),
        )
    )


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
    scope: str = Query("mine", pattern="^(mine|all)$"),
    user_id: UUID | None = Query(None),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    q_str = q if isinstance(q, str) else None
    d_from = date_from if isinstance(date_from, str) else None
    d_to = date_to if isinstance(date_to, str) else None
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
            from_dt = datetime.fromisoformat(f"{d_from}T00:00:00+00:00")
            stmt = stmt.where(RecordingFile.created_at >= from_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_from format")
    if d_to:
        try:
            to_dt = datetime.fromisoformat(f"{d_to}T00:00:00+00:00") + timedelta(days=1)
            stmt = stmt.where(RecordingFile.created_at < to_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_to format")
    stmt = stmt.order_by(RecordingFile.created_at.desc()).limit(l_val + 1).offset(o_val)
    rows = (await session.execute(stmt)).scalars().all()
    has_more = len(rows) > l_val
    rows = rows[:l_val]
    response.headers["X-Has-More"] = "1" if has_more else "0"
    response.headers["Access-Control-Expose-Headers"] = "X-Has-More"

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
            missing_keys = await asyncio.to_thread(_collect_missing_thumb_keys, thumb_candidates, 8)
            for key in missing_keys:
                if key not in _THUMB_PREWARM_INFLIGHT:
                    _THUMB_PREWARM_INFLIGHT.add(key)
                    _spawn_background_task(_safe_prewarm(key))

    if not rows:
        return []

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
    }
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
    storage = get_storage()
    if row.format == "hls":
        if not hasattr(storage, "presign_prefix"):
            raise HTTPException(
                status_code=501,
                detail="HLS playback is not supported by the active storage backend",
            )
        seg_start = getattr(row, "start_seg_idx", None)
        seg_end = getattr(row, "end_seg_idx", None)
        if seg_start is not None and seg_end is not None and seg_end >= seg_start:
            url = await storage.presign_prefix(row.storage_key, seg_range=(seg_start, seg_end))
        else:
            url = await storage.presign_prefix(row.storage_key)
        if getattr(storage, "cache_dir", None):
            from apps.api.routers._telegram_media import (
                segment_index_for_time,
                warm_playback_cache,
                warm_seek_cache,
            )

            is_prefetch = prefetch is True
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
                        storage, row.storage_key, storage.settings, resume_at
                    )
                    if resolved is not None and resolved > 0:
                        await warm_seek_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            resolved,
                            window=1 if is_prefetch else 3,
                        )
                    elif seg_start is not None and seg_start > 0:
                        await warm_seek_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            seg_start,
                            window=1 if is_prefetch else 3,
                        )
                    else:
                        await warm_playback_cache(
                            storage,
                            row.storage_key,
                            storage.settings,
                            max_segments=2 if is_prefetch else 6,
                        )

                _spawn_background_task(_warm_from_resume())
            elif seg_start is not None and seg_start > 0:
                _spawn_background_task(
                    warm_seek_cache(
                        storage,
                        row.storage_key,
                        storage.settings,
                        seg_start,
                        window=1 if is_prefetch else 3,
                    )
                )
            else:
                _spawn_background_task(
                    warm_playback_cache(
                        storage,
                        row.storage_key,
                        storage.settings,
                        max_segments=2 if is_prefetch else 6,
                    )
                )
    else:
        url = await storage.presign_download(row.storage_key)
    return {"url": url, "format": row.format}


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
    row = await _owned_recording(
        session, user, recording_id, request.state.lang, allow_admin_inspect=True
    )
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
            storage, row.storage_key, storage.settings, time_seconds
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
    if is_ahead:
        _spawn_background_task(
            warm_ahead_cache(
                storage,
                row.storage_key,
                storage.settings,
                segment,
                window=warm_window,
            )
        )
    else:
        _spawn_background_task(
            warm_seek_cache(
                storage,
                row.storage_key,
                storage.settings,
                segment,
                window=warm_window,
            )
        )
    return Response(status_code=202)


def _ensure_export_allowed(user: User, lang: str) -> None:
    """Enforce plan & trial gating for MP4 export and direct download."""
    settings = get_settings()
    entitlements = resolve_user_entitlements(user, settings)
    if not entitlements.can_export_mp4:
        billing_enabled = is_billing_enabled_for_user(user, settings)
        if not billing_enabled:
            if entitlements.is_plan_expired:
                detail = (
                    "Thời gian trải nghiệm miễn phí 7 ngày đã hết hạn — tính năng xuất/tải MP4 đã tạm dừng. Bạn vẫn có thể xem lại bản ghi trực tuyến."
                    if lang == "vi"
                    else "Your 7-day free trial has expired — MP4 export and download are paused. Existing recordings remain viewable online."
                )
            else:
                detail = (
                    "Tính năng Xuất/Tải MP4 hiện đang tạm khóa cho tài khoản của bạn."
                    if lang == "vi"
                    else "MP4 export and download are currently disabled for this account."
                )
        elif entitlements.is_plan_expired:
            detail = (
                "Gói của bạn đã hết hạn. Vui lòng nâng cấp lên Pro hoặc Studio để xuất và tải file MP4."
                if lang == "vi"
                else "Your plan has expired. Upgrade to Pro or Studio to export and download MP4 files."
            )
        else:
            detail = (
                "Tính năng Xuất/Tải MP4 chỉ dành cho gói Pro trở lên."
                if lang == "vi"
                else "MP4 export requires a Pro plan or higher."
            )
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
    if not row.thumbnail_key:
        raise HTTPException(
            status_code=404, detail=t("error.thumbnail_not_found", request.state.lang)
        )
    url = await get_storage().presign_download(row.thumbnail_key)
    if not redirect:
        return {"url": url}
    return RedirectResponse(url, status_code=302)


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

            pushed = await finalize_queue.put_unique("delete_recording", str(row.id))
            if not pushed:
                log.info("delete_recording.local_enqueue_skipped", recording_id=str(row.id))
        else:
            await session.commit()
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

    return FileResponse(
        job.file_path,
        media_type="video/mp4",
        filename=f"{recording_id}.mp4",
        headers={"Accept-Ranges": "bytes"},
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
    file_by_id = {r.id: r for r in rows}
    sess_ids = list({r.session_id for r in rows if r.session_id})

    queued_delete_ids: list[str] = []
    deleted_session_files: list[UUID] = []
    if file_ids:
        if is_super_all:
            await session.execute(
                delete(UserRecording).where(UserRecording.recording_file_id.in_(file_ids))
            )
            orphaned_ids = list(file_ids)
        else:
            await session.execute(
                delete(UserRecording).where(
                    UserRecording.user_id == user.id,
                    UserRecording.recording_file_id.in_(file_ids),
                )
            )
            await session.flush()
            remaining_rows = (
                await session.execute(
                    select(UserRecording.recording_file_id)
                    .where(UserRecording.recording_file_id.in_(file_ids))
                    .distinct()
                )
            ).scalars().all()
            still_referenced = set(remaining_rows)
            orphaned_ids = [fid for fid in file_ids if fid not in still_referenced]

        if orphaned_ids:
            for fid in orphaned_ids:
                rf = file_by_id.get(fid)
                if rf is not None and rf.owner_user_id is None:
                    rf.owner_user_id = user.id
                    session.add(rf)
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id.in_(orphaned_ids))
                .values(state="deleting", delete_progress_done=0, delete_error=None)
            )
            queued_delete_ids = [str(fid) for fid in orphaned_ids]
            deleted_session_files = orphaned_ids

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
        sess_res = await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(sess_ids),
                RecordingSession.status.in_(("finished", "completed")),
                ~active_file_exists,
            )
            .values(status="failed", error_message="Cleaned up: 0 bytes captured")
        )
        updated_sessions_count = int(sess_res.rowcount or 0)
    await session.commit()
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

"""Per-user capture window helpers for shared multi-tenant RecordingSessions.

One physical FFmpeg RecordingSession captures a live target once, uploading
immutable HLS segments (`seg_00000.ts`, `seg_00001.ts`, ...). Each subscribed
user owns an independent `UserRecordingWindow` `[start_seg_idx .. end_seg_idx]`
so User A can join mid-stream or pause early and immediately receive their own
clipped recording without interrupting Admin or any other active subscriber.
"""
from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime

from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    RecordingSession,
    TelegramObject,
    User,
    UserRecordingWindow,
    UserTarget,
)

log = get_logger("db.recording_windows")

ACTIVE_CAPTURE_STATUSES = ("pending", "claimed", "recording")
_SEG_NAME_RE = re.compile(r"^seg_(\d+)(?:_(?:p|part)(\d+))?\.(?:ts|m4s)$", re.IGNORECASE)


def parse_seg_index(key_or_name: str) -> int | None:
    """Extract numeric segment index from `<prefix>/seg_00123.ts` or `seg_00123_p01.ts`."""
    filename = (key_or_name or "").rsplit("/", 1)[-1].split("?", 1)[0]
    m = _SEG_NAME_RE.match(filename)
    if not m:
        return None
    return int(m.group(1))


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


async def latest_uploaded_seg_index(
    session: AsyncSession,
    session_id: uuid.UUID,
) -> int | None:
    """Return the highest uploaded segment index for `session_id`, or None."""
    from packages.db.models import Platform, Target
    from packages.db.session import storage_key_prefix_filter

    sid = str(session_id)
    filters = [storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/seg_")]
    meta_row = (
        await session.execute(
            select(Platform.code, Target.external_username)
            .select_from(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(Platform, Platform.id == Target.platform_id)
            .where(RecordingSession.id == session_id)
            .limit(1)
        )
    ).first()
    if meta_row is not None and meta_row[0] and meta_row[1]:
        base = f"{meta_row[0]}/{meta_row[1]}/{sid}"
        filters.append(storage_key_prefix_filter(TelegramObject.storage_key, f"{base}/seg_"))
    else:
        filters.append(TelegramObject.storage_key.like(f"%/{sid}/seg_%"))

    keys = (
        await session.execute(
            select(TelegramObject.storage_key)
            .where(
                or_(*filters),
                TelegramObject.state == "uploaded",
            )
            .order_by(TelegramObject.storage_key.desc())
            .limit(8)
        )
    ).scalars().all()
    best: int | None = None
    for key in keys:
        idx = parse_seg_index(key)
        if idx is not None and (best is None or idx > best):
            best = idx
    return best


def _estimate_start_seg_idx(
    rec_session: RecordingSession,
    latest_idx: int | None,
    now: datetime,
) -> int:
    """Compute the first segment index belonging to a user joining `rec_session` at `now`."""
    if latest_idx is not None:
        return latest_idx + 1
    started_at = _ensure_utc(rec_session.started_at)
    if started_at is None:
        return 0
    elapsed = max(0.0, (now - started_at).total_seconds())
    seg_sec = max(1, int(getattr(get_settings(), "hls_segment_seconds", 10) or 10))
    if elapsed < seg_sec * 1.5:
        return 0
    return int(elapsed // seg_sec)


async def open_windows_for_session(
    session: AsyncSession,
    rec_session: RecordingSession,
) -> list[UserRecordingWindow]:
    """Open `recording` windows for every active, non-expired, non-suspended subscriber."""
    now = utc_now()
    admin_emails = getattr(get_settings(), "admin_emails_set", frozenset())
    is_privileged = (
        or_(
            func.lower(User.role).in_(("owner", "admin")),
            func.lower(User.email).in_(admin_emails),
        )
        if admin_emails
        else func.lower(User.role).in_(("owner", "admin"))
    )
    is_super = (
        func.lower(User.email).in_(admin_emails) if admin_emails else func.lower(User.role) == "owner"
    )
    entitled_user = and_(
        or_(User.is_suspended.is_(False), is_super),
        or_(
            is_privileged,
            func.lower(User.plan_tier) == "unlimited",
            User.plan_expires_at.is_(None),
            User.plan_expires_at > now,
        ),
    )
    active_user_ids = (
        await session.execute(
            select(UserTarget.user_id)
            .join(User, User.id == UserTarget.user_id)
            .where(
                UserTarget.target_id == rec_session.target_id,
                UserTarget.status == "active",
                entitled_user,
            )
        )
    ).scalars().all()
    if not active_user_ids:
        return []

    existing_uids = set(
        (
            await session.execute(
                select(UserRecordingWindow.user_id).where(
                    UserRecordingWindow.session_id == rec_session.id,
                    UserRecordingWindow.status == "recording",
                )
            )
        )
        .scalars()
        .all()
    )
    created: list[UserRecordingWindow] = []
    for uid in active_user_ids:
        if uid in existing_uids:
            continue
        win = UserRecordingWindow(
            session_id=rec_session.id,
            user_id=uid,
            target_id=rec_session.target_id,
            started_at=now,
            start_seg_idx=0,
            status="recording",
        )
        session.add(win)
        created.append(win)
    if created:
        await session.flush()
    return created


async def open_user_window_if_live(
    session: AsyncSession,
    user_id: uuid.UUID,
    target_id: uuid.UUID,
) -> UserRecordingWindow | None:
    """When a user adds/resumes a target that is ALREADY recording, open their clip window."""
    active_sess = (
        await session.execute(
            select(RecordingSession)
            .where(
                RecordingSession.target_id == target_id,
                RecordingSession.status.in_(ACTIVE_CAPTURE_STATUSES),
            )
            .order_by(RecordingSession.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if active_sess is None:
        return None

    existing = (
        await session.execute(
            select(UserRecordingWindow)
            .where(
                UserRecordingWindow.session_id == active_sess.id,
                UserRecordingWindow.user_id == user_id,
                UserRecordingWindow.status == "recording",
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    if existing is not None:
        return existing

    now = utc_now()
    latest_idx = await latest_uploaded_seg_index(session, active_sess.id)
    start_idx = _estimate_start_seg_idx(active_sess, latest_idx, now)
    win = UserRecordingWindow(
        session_id=active_sess.id,
        user_id=user_id,
        target_id=target_id,
        started_at=now,
        start_seg_idx=start_idx,
        status="recording",
    )
    session.add(win)
    await session.flush()
    log.info(
        "recording_window.opened_mid_stream",
        window_id=str(win.id),
        session_id=str(active_sess.id),
        user_id=str(user_id),
        start_seg_idx=start_idx,
    )
    return win


async def close_user_window_for_target(
    session: AsyncSession,
    user_id: uuid.UUID,
    target_id: uuid.UUID,
    *,
    stop_session_too: bool,
    cancel_without_clip: bool = False,
    allow_legacy_synth: bool = False,
) -> list[UserRecordingWindow]:
    """Close open capture window(s) for `(user_id, target_id)` on pause/stop/delete.

    - `cancel_without_clip=True` (target deleted): discard open window without creating a clip.
    - `stop_session_too=True` (last active watcher paused): mark `awaiting_session_end` so
      the session's finalizer produces the clip cleanly once final segments finish uploading.
    - `stop_session_too=False` (other watchers like Admin remain active): mark `finalizing`
      so the lightweight window finalizer immediately slices & publishes this user's clip
      without interrupting the live recording.
    """
    now = utc_now()
    active_sessions = (
        await session.execute(
            select(RecordingSession).where(
                RecordingSession.target_id == target_id,
                RecordingSession.status.in_(ACTIVE_CAPTURE_STATUSES),
            )
        )
    ).scalars().all()
    if not active_sessions:
        return []

    active_session_ids = [s.id for s in active_sessions]
    sessions_by_id = {s.id: s for s in active_sessions}

    open_windows = list(
        (
            await session.execute(
                select(UserRecordingWindow).where(
                    UserRecordingWindow.session_id.in_(active_session_ids),
                    UserRecordingWindow.user_id == user_id,
                    UserRecordingWindow.status == "recording",
                )
            )
        )
        .scalars()
        .all()
    )

    # Self-heal legacy in-flight sessions that began before UserRecordingWindow existed:
    # ONLY when caller confirms the subscription was actually active (`allow_legacy_synth=True`)
    # AND this session has ZERO prior UserRecordingWindow rows for anyone/this user (blocking
    # paused/expired/repeat pause/stop abuse from forging free clips from seg_00000).
    if not open_windows and not cancel_without_clip and allow_legacy_synth:
        ut = await session.get(UserTarget, {"user_id": user_id, "target_id": target_id})
        if ut is not None:
            sessions_with_any_window = set(
                (
                    await session.execute(
                        select(UserRecordingWindow.session_id).where(
                            UserRecordingWindow.session_id.in_(active_session_ids),
                        )
                    )
                )
                .scalars()
                .all()
            )
            ut_added = _ensure_utc(ut.added_at)
            seg_sec = max(1, int(getattr(get_settings(), "hls_segment_seconds", 10) or 10))
            for sess in active_sessions:
                if sess.id in sessions_with_any_window:
                    continue
                sess_started = _ensure_utc(sess.started_at) or _ensure_utc(sess.created_at) or now
                eff_start = max(sess_started, ut_added) if ut_added is not None else sess_started
                est_start_idx = max(0, int((eff_start - sess_started).total_seconds() // seg_sec))
                win = UserRecordingWindow(
                    session_id=sess.id,
                    user_id=user_id,
                    target_id=target_id,
                    started_at=eff_start,
                    start_seg_idx=est_start_idx,
                    status="recording",
                )
                session.add(win)
                open_windows.append(win)
            if open_windows:
                await session.flush()

    closed: list[UserRecordingWindow] = []
    for win in open_windows:
        win.ended_at = now
        if cancel_without_clip:
            win.status = "empty"
        elif stop_session_too:
            win.status = "awaiting_session_end"
        else:
            win.status = "finalizing"
            # Leave end_seg_idx unset when live so window_finalize includes the
            # last 1-2 segments already being written up to `ended_at`.
            sess_obj = sessions_by_id.get(win.session_id)
            if sess_obj is not None and sess_obj.status == "pending":
                win.status = "empty"
        session.add(win)
        closed.append(win)

    if closed:
        await session.flush()
        log.info(
            "recording_window.closed",
            user_id=str(user_id),
            target_id=str(target_id),
            count=len(closed),
            stop_session_too=stop_session_too,
            cancel_without_clip=cancel_without_clip,
        )
    return closed

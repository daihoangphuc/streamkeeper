"""Domain/service helpers for Target lifecycle, ownership, locking, and profile enrichment."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import and_, exists, func, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import is_admin_user, is_configured_super_admin, is_owner_privileged
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.plans import resolve_user_entitlements
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)

log = get_logger("api.targets")

ACTIVE_SESSION_STATES = ["pending", "claimed", "recording", "finalizing"]
LIVE_DISPLAY_STATES = ["pending", "claimed", "recording"]

_TARGET_STATE_RESET = {
    "status": "active",
    "consecutive_failures": 0,
    "last_checked_at": None,
    "last_live_at": None,
    # A revived/archived row must not inherit the old live flag: the poller is
    # the only writer that may set it, and archived targets are never polled.
    "is_live": False,
}
_HANDLE_FROM_URL_RE = re.compile(r"/@([A-Za-z0-9_.-]+)")

_stop_locks: dict[UUID, asyncio.Lock] = {}
_stop_waiters: dict[UUID, int] = {}
_BG_TASKS: set[asyncio.Task[Any]] = set()


def spawn_bg_task(coro: Awaitable[Any]) -> asyncio.Task[Any]:
    """Schedule a background task while retaining a strong reference until completion."""
    task = asyncio.create_task(coro)
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)
    return task


@asynccontextmanager
async def stop_lock(target_id: UUID):
    """Per-target mutex serialized on the API event loop with refcounted cleanup."""
    lock = _stop_locks.setdefault(target_id, asyncio.Lock())
    _stop_waiters[target_id] = _stop_waiters.get(target_id, 0) + 1
    try:
        async with lock:
            yield
    finally:
        remaining = _stop_waiters.get(target_id, 1) - 1
        if remaining <= 0:
            _stop_waiters.pop(target_id, None)
            if not lock.locked():
                _stop_locks.pop(target_id, None)
        else:
            _stop_waiters[target_id] = remaining


def clean_metadata(target: Target) -> dict:
    """Drop per-run scratch keys (stale room id, last error) from metadata."""
    meta = dict(target.metadata_json or {})
    for key in ("room_id", "last_error"):
        meta.pop(key, None)
    return meta


async def live_target_ids(session: AsyncSession) -> set[UUID]:
    """Return target IDs marked live in DB or holding an active capture session."""
    session_target_ids = (
        await session.execute(
            select(RecordingSession.target_id).where(
                RecordingSession.status.in_(LIVE_DISPLAY_STATES)
            )
        )
    ).scalars().all()
    db_live_ids = (
        await session.execute(
            select(Target.id).where(Target.is_live.is_(True))
        )
    ).scalars().all()
    return set(session_target_ids) | set(db_live_ids)


async def is_target_live(session: AsyncSession, target: Target) -> bool:
    """Single-target live check without fetching every live target in the DB."""
    if bool(getattr(target, "is_live", False)):
        return True
    active = (
        await session.execute(
            select(RecordingSession.id)
            .where(
                RecordingSession.target_id == target.id,
                RecordingSession.status.in_(LIVE_DISPLAY_STATES),
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    return active is not None


async def get_platform(session: AsyncSession, code: str, lang: str) -> Platform:
    platform = (
        await session.execute(select(Platform).where(Platform.code == code))
    ).scalar_one_or_none()
    if platform is None or not platform.is_enabled:
        raise HTTPException(status_code=404, detail=t("error.platform_not_found", lang, platform=code))
    return platform


def owner_exclusive_target_clause(user: User):
    """SQL predicate: target watched only by owner-privileged accounts other
    than ``user`` (no watcher who is ``user`` or a non-owner account).

    Regular admins must not see or mutate such targets through scope=all,
    mirroring the owner-exclusive recording guard. Correlated on ``Target``.
    """
    admin_emails = sorted(get_settings().admin_emails_set)
    owner_holder = func.lower(User.role) == "owner"
    if admin_emails:
        owner_holder = or_(owner_holder, func.lower(User.email).in_(admin_emails))
    owner_watcher_exists = (
        select(literal(1))
        .select_from(UserTarget)
        .join(User, User.id == UserTarget.user_id)
        .where(
            UserTarget.target_id == Target.id,
            User.id != user.id,
            owner_holder,
        )
        .correlate(Target)
        .exists()
    )
    allowed_watcher_exists = (
        select(literal(1))
        .select_from(UserTarget)
        .join(User, User.id == UserTarget.user_id)
        .where(
            UserTarget.target_id == Target.id,
            # Self or any non-owner watcher means the target is not
            # exclusively the owner's private workspace.
            (User.id == user.id) | ~owner_holder,
        )
        .correlate(Target)
        .exists()
    )
    return owner_watcher_exists & ~allowed_watcher_exists


async def owned_target(
    session: AsyncSession, user: User, target_id: UUID, lang: str
) -> tuple[Target, UserTarget | None]:
    if is_admin_user(user) and not is_owner_privileged(user):
        # Regular admin: owner-exclusive targets are invisible (404, not 403,
        # so existence/metadata does not leak), including mutations such as
        # pause/stop toggle that go through this helper.
        exclusive = (
            await session.execute(
                select(Target.id).where(
                    Target.id == target_id,
                    owner_exclusive_target_clause(user),
                )
            )
        ).scalar_one_or_none()
        if exclusive is not None:
            raise HTTPException(status_code=404, detail=t("error.target_not_found", lang))
    if is_admin_user(user):
        stmt = (
            select(Target, UserTarget)
            .outerjoin(
                UserTarget,
                and_(UserTarget.target_id == Target.id, UserTarget.user_id == user.id),
            )
            .where(Target.id == target_id)
        )
    else:
        stmt = (
            select(Target, UserTarget)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(Target.id == target_id, UserTarget.user_id == user.id)
        )
    row = (await session.execute(stmt)).first()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.target_not_found", lang))
    return row[0], row[1]


async def request_stop(session: AsyncSession, target_id: UUID) -> list[UUID]:
    """Signal cooperative stop for active sessions or release stuck finalizing sessions."""
    active_ids = (
        await session.execute(
            select(RecordingSession.id).where(
                RecordingSession.target_id == target_id,
                RecordingSession.status.in_(ACTIVE_SESSION_STATES),
            )
        )
    ).scalars().all()
    if active_ids:
        now = utc_now()
        await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(active_ids),
                RecordingSession.status == "finalizing",
            )
            .values(
                status="failed",
                phase="failed",
                error_message="stopped by user while finalizing",
                ended_at=now,
            )
        )
        await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(active_ids),
                RecordingSession.status != "finalizing",
                RecordingSession.stop_requested.is_(False),
            )
            .values(stop_requested=True)
        )
    return list(active_ids)


async def revive_target(session: AsyncSession, target: Target) -> None:
    """Reset an existing/archived target row back into a clean active state."""
    for field, value in _TARGET_STATE_RESET.items():
        setattr(target, field, value)
    target.metadata_json = clean_metadata(target)


async def detach_target(session: AsyncSession, target: Target) -> tuple[bool, bool]:
    """Delete or archive a target row when no user watches it any more."""
    remaining = (
        await session.execute(
            select(func.count())
            .select_from(UserTarget)
            .where(UserTarget.target_id == target.id)
        )
    ).scalar_one()
    if remaining:
        return False, False

    session_count = (
        await session.execute(
            select(func.count())
            .select_from(RecordingSession)
            .where(RecordingSession.target_id == target.id)
        )
    ).scalar_one()
    if not session_count:
        await session.delete(target)
        return True, False

    target.status = "archived"
    # Archived targets are never polled again, so without this reset their last
    # is_live value stays frozen forever and /system counts them as live while
    # the overview (which excludes archived rows) does not.
    target.is_live = False
    target.consecutive_failures = 0
    target.last_checked_at = None
    target.last_live_at = None
    target.external_user_id = None
    target.metadata_json = clean_metadata(target)
    return False, True


async def enforce_user_target_cap(session: AsyncSession, user: User) -> int:
    """Pause active targets exceeding the user's current plan quota (or all if suspended).

    Deterministic abuse safeguard: when a subscription is refunded, revoked,
    downgraded, or an account is suspended, excess channels are paused immediately
    and orphan live capture sessions are stopped cleanly without deleting archives.
    """
    is_suspended = bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user)
    if is_admin_user(user) and not is_suspended:
        return 0

    if is_suspended:
        allowed_cap = 0
    else:
        entitlements = resolve_user_entitlements(user, get_settings())
        if entitlements.is_unlimited:
            return 0
        allowed_cap = entitlements.max_targets if entitlements.can_record else 0

    active_rows = (
        await session.execute(
            select(UserTarget)
            .where(UserTarget.user_id == user.id, UserTarget.status == "active")
            .order_by(UserTarget.added_at.asc(), UserTarget.target_id.asc())
        )
    ).scalars().all()

    if len(active_rows) <= allowed_cap:
        return 0

    excess_rows = active_rows[allowed_cap:]
    paused_target_ids: list[UUID] = []
    for ut in excess_rows:
        ut.status = "paused"
        paused_target_ids.append(ut.target_id)
    await session.flush()

    from packages.db.recording_windows import close_user_window_for_target

    for tid in paused_target_ids:
        remaining_active = int(
            (
                await session.execute(
                    select(func.count())
                    .select_from(UserTarget)
                    .where(UserTarget.target_id == tid, UserTarget.status == "active")
                )
            ).scalar_one()
            or 0
        )
        stop_session_too = remaining_active == 0
        await close_user_window_for_target(
            session,
            user.id,
            tid,
            stop_session_too=stop_session_too,
            allow_legacy_synth=True,
        )
        if stop_session_too:
            tgt = await session.get(Target, tid)
            if tgt is not None and tgt.status != "archived":
                tgt.status = "paused"
            await request_stop(session, tid)

    log.info(
        "targets.enforced_cap",
        user_id=str(user.id),
        allowed_cap=allowed_cap,
        paused_count=len(paused_target_ids),
        suspended=is_suspended,
    )
    return len(paused_target_ids)


async def resume_user_paused_targets(
    session: AsyncSession,
    user: User,
    max_targets: int,
) -> int:
    """Resume paused channels up to the user's restored plan cap after check-in renewal."""
    active_count = int(
        (
            await session.execute(
                select(func.count())
                .select_from(UserTarget)
                .where(UserTarget.user_id == user.id, UserTarget.status == "active")
            )
        ).scalar_one()
        or 0
    )
    stmt = (
        select(UserTarget)
        .where(UserTarget.user_id == user.id, UserTarget.status == "paused")
        .order_by(UserTarget.added_at.asc(), UserTarget.target_id.asc())
    )
    if max_targets > 0:
        slots = max(0, max_targets - active_count)
        if slots == 0:
            return 0
        stmt = stmt.limit(slots)

    paused_rows = (await session.execute(stmt)).scalars().all()
    if not paused_rows:
        return 0

    resumed = 0
    for ut in paused_rows:
        tgt = await session.get(Target, ut.target_id)
        if tgt is None or tgt.status == "archived":
            continue
        ut.status = "active"
        if tgt.status == "paused":
            tgt.status = "active"
            tgt.consecutive_failures = 0
        resumed += 1

    if resumed > 0:
        await session.flush()
        log.info(
            "targets.resumed_after_renewal",
            user_id=str(user.id),
            resumed_count=resumed,
            max_targets=max_targets,
        )
    return resumed


_SQLITE_BIND_CHUNK = 500


async def purge_recordings(session: AsyncSession, target_id: UUID) -> list[str]:
    """Queue unowned/unlinked non-deleted recordings of `target_id` for async deletion."""
    return await purge_recordings_for_targets(session, [target_id])


async def purge_recordings_for_targets(
    session: AsyncSession, target_ids: list[UUID]
) -> list[str]:
    """Bulk-queue unowned/unlinked non-deleted recordings across multiple targets."""
    unique_tids = list(dict.fromkeys(target_ids))
    if not unique_tids:
        return []
    still_held = exists(
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
    )
    ids: list[UUID] = []
    for start in range(0, len(unique_tids), _SQLITE_BIND_CHUNK):
        chunk = unique_tids[start : start + _SQLITE_BIND_CHUNK]
        rows = (
            await session.execute(
                select(RecordingFile.id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .where(
                    RecordingSession.target_id.in_(chunk),
                    RecordingFile.state.notin_(("deleted", "deleting")),
                    ~still_held,
                )
            )
        ).scalars().all()
        ids.extend(rows)
    if not ids:
        return []
    unique_ids = list(dict.fromkeys(ids))
    for start in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
        chunk = unique_ids[start : start + _SQLITE_BIND_CHUNK]
        await session.execute(
            update(RecordingFile)
            .where(RecordingFile.id.in_(chunk))
            .values(state="deleting", delete_progress_done=0, delete_error=None)
        )
    return [str(i) for i in unique_ids]


async def mark_unreferenced_recordings_deleting(
    session: AsyncSession,
    candidate_ids: list[UUID],
    *,
    fallback_owner_id: UUID | None = None,
) -> tuple[list[str], set[UUID]]:
    """Bulk-mark candidate RecordingFiles with ZERO UserRecording holders as `deleting`.

    Eliminates per-recording N+1 loops across bulk recording delete, shared-target
    delete, and user deletion. Returns `(newly_queued_id_strings, still_referenced_ids)`.
    """
    unique_ids = list(dict.fromkeys(candidate_ids))
    if not unique_ids:
        return [], set()

    still_referenced: set[UUID] = set()
    for start in range(0, len(unique_ids), _SQLITE_BIND_CHUNK):
        chunk = unique_ids[start : start + _SQLITE_BIND_CHUNK]
        held_rows = (
            await session.execute(
                select(UserRecording.recording_file_id)
                .where(UserRecording.recording_file_id.in_(chunk))
                .distinct()
            )
        ).scalars().all()
        still_referenced.update(held_rows)

    orphaned = [fid for fid in unique_ids if fid not in still_referenced]
    if not orphaned:
        return [], still_referenced

    to_mark: list[UUID] = []
    for start in range(0, len(orphaned), _SQLITE_BIND_CHUNK):
        chunk = orphaned[start : start + _SQLITE_BIND_CHUNK]
        eligible = (
            await session.execute(
                select(RecordingFile.id).where(
                    RecordingFile.id.in_(chunk),
                    RecordingFile.state.notin_(("deleted", "deleting")),
                )
            )
        ).scalars().all()
        to_mark.extend(eligible)

    if not to_mark:
        return [], still_referenced

    for start in range(0, len(to_mark), _SQLITE_BIND_CHUNK):
        chunk = to_mark[start : start + _SQLITE_BIND_CHUNK]
        if fallback_owner_id is not None:
            await session.execute(
                update(RecordingFile)
                .where(
                    RecordingFile.id.in_(chunk),
                    RecordingFile.owner_user_id.is_(None),
                )
                .values(owner_user_id=fallback_owner_id)
            )
        await session.execute(
            update(RecordingFile)
            .where(RecordingFile.id.in_(chunk))
            .values(state="deleting", delete_progress_done=0, delete_error=None)
        )

    return [str(fid) for fid in to_mark], still_referenced


async def enrich_profile(session: AsyncSession, target: Target, platform_row: Platform) -> bool:
    """Best-effort fetch of avatar_url and display_name from the platform adapter."""
    try:
        from apps.api.routers.discovery import get_adapter

        adapter = await get_adapter(session, platform_row)
        if adapter is None:
            return False

        match = None
        get_prof = getattr(adapter, "get_profile", None)
        if callable(get_prof):
            try:
                match = await asyncio.wait_for(get_prof(target.external_username), timeout=4.0)
            except Exception:
                match = None

        if match is None or not match.avatar_url:
            try:
                suggestions = await asyncio.wait_for(
                    adapter.search_profiles(target.external_username, 8), timeout=6.0
                )
                wanted = target.external_username.lower()
                found = next(
                    (s for s in suggestions if (s.username or "").lower() == wanted),
                    None,
                )
                if found is not None:
                    if match is None:
                        match = found
                    else:
                        if not match.avatar_url and found.avatar_url:
                            match.avatar_url = found.avatar_url
                        if not match.display_name and found.display_name:
                            match.display_name = found.display_name
            except Exception:
                pass

        if match is None:
            return False
        changed = False
        if match.avatar_url and match.avatar_url != target.avatar_url:
            target.avatar_url = match.avatar_url
            changed = True
        if match.display_name and match.display_name != target.display_name:
            target.display_name = match.display_name
            changed = True
        return changed
    except Exception as exc:  # noqa: BLE001
        log.info(
            "target.profile_enrich_failed",
            username=target.external_username,
            err=str(exc),
        )
        return False


def normalize_username(raw: str) -> str:
    """Normalize handle from `@user`, `user`, or profile URL."""
    val = (raw or "").strip()
    if not val:
        return ""
    match = _HANDLE_FROM_URL_RE.search(val)
    if match:
        val = match.group(1)
    return val.lstrip("@").strip()


async def enrich_missing_targets_bg(
    target_ids: list[UUID],
    enrich_fn: Callable[[AsyncSession, Target, Platform], Awaitable[bool]] = enrich_profile,
) -> None:
    """Background task to backfill avatar and display_name for targets missing avatars."""
    from packages.db.session import session_scope

    try:
        async with session_scope() as session:
            for idx, tid in enumerate(target_ids):
                if idx > 0:
                    await asyncio.sleep(0.25)
                target = await session.get(Target, tid)
                if target and not target.avatar_url:
                    platform_row = await session.get(Platform, target.platform_id)
                    if platform_row and await enrich_fn(session, target, platform_row):
                        await session.commit()
    except Exception as exc:  # noqa: BLE001
        log.warning("targets.bg_enrich_failed", err=str(exc))

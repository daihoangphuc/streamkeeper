"""Consistent overview counters for live targets, capture sessions and archive storage."""
from __future__ import annotations

import time as time_module
from datetime import datetime, time, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import case, desc, distinct, func, literal, or_, select, union
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, is_admin_user, is_configured_super_admin
from apps.api.routers.recordings import _owned_stmt
from packages.core.logging import get_logger
from packages.db.models import RecordingFile, RecordingSession, Target, User, UserTarget
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/overview", tags=["overview"])
log = get_logger("api.overview")
_STORAGE_CACHE_TTL_SECONDS = 15.0
_STORAGE_CACHE_MAX = 256
_storage_cache: dict[tuple[object, ...], tuple[float, "ArchiveStorageOut"]] = {}


class ArchiveDayOut(BaseModel):
    """One local calendar day in the archive rhythm chart."""

    key: str
    bytes: int
    count: int
    duration: int


class TargetStorageOut(BaseModel):
    """Per-target all-time archive storage breakdown."""

    target_id: str | None = None
    username: str
    display_name: str | None = None
    status: str | None = None
    bytes: int
    count: int


class ArchiveStorageOut(BaseModel):
    """All-time totals plus the per-day window and top targets, from one ownership scope."""

    storage_bytes: int
    storage_count: int
    storage_duration_seconds: int
    days: list[ArchiveDayOut]
    top_targets: list[TargetStorageOut] = Field(default_factory=list)


def _visible_target_scope(user: User, *, scope: str = "mine", active_only: bool = False):
    """Target IDs the caller may see. Archived rows are history tombstones."""
    if scope == "all" and is_admin_user(user):
        return select(Target.id.label("target_id")).where(Target.status != "archived")
    if is_admin_user(user):
        has_any_watcher = (
            select(literal(1))
            .select_from(UserTarget)
            .where(UserTarget.target_id == Target.id)
            .correlate(Target)
            .exists()
        )
        own_filter = (UserTarget.user_id.isnot(None) & (UserTarget.status == "active")) if active_only else UserTarget.user_id.isnot(None)
        unowned_filter = (~has_any_watcher & (Target.status == "active")) if active_only else (~has_any_watcher)
        return (
            select(Target.id.label("target_id"))
            .outerjoin(
                UserTarget,
                (UserTarget.target_id == Target.id) & (UserTarget.user_id == user.id),
            )
            .where(
                Target.status != "archived",
                or_(own_filter, unowned_filter),
            )
        )
    stmt = (
        select(Target.id.label("target_id"))
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(UserTarget.user_id == user.id, Target.status != "archived")
    )
    if active_only:
        stmt = stmt.where(UserTarget.status == "active")
    return stmt


def _archive_totals_stmt(user: User, *, scope: str = "mine"):
    """Archive scope shared by the storage KPI and the diagnostics counters."""
    return (
        _owned_stmt(user, scope=scope)
        .with_only_columns(
            func.coalesce(func.sum(RecordingFile.file_size_bytes), 0).label("bytes"),
            func.count(RecordingFile.id).label("count"),
            func.coalesce(func.sum(RecordingFile.duration_seconds), 0).label("duration"),
        )
        .where(RecordingFile.file_size_bytes > 0)
    )


async def overview_target_count(db: AsyncSession, user: User, *, scope: str = "mine") -> int:
    stmt = select(func.count()).select_from(_visible_target_scope(user, scope=scope).subquery())
    return int((await db.execute(stmt)).scalar_one() or 0)


async def overview_archive_file_count(db: AsyncSession, user: User, *, scope: str = "mine") -> int:
    # Use the same statement as the storage KPI: a second hand-written filter
    # is exactly the drift this refactor is meant to remove.
    row = (await db.execute(_archive_totals_stmt(user, scope=scope))).one()
    return int(row._mapping["count"] or 0)


async def overview_counters(
    db: AsyncSession, user: User, *, scope: str = "mine"
) -> dict[str, int]:
    """Live + recording counters in ONE statement, scoped to visible targets.

    Shared with /api/v1/system/status so the dashboard and the diagnostics page
    can never disagree about what "live" or "recording" means. Archived rows are
    tombstones kept only for recording history: they are excluded from both the
    live union and the recording count.
    """
    target_scope = _visible_target_scope(user, scope=scope)
    active_target_scope = _visible_target_scope(user, scope=scope, active_only=True)

    live_from_sessions = select(RecordingSession.target_id.label("target_id")).where(
        RecordingSession.status.in_(("pending", "claimed", "recording"))
    )
    live_from_flags = select(Target.id.label("target_id")).where(Target.is_live.is_(True))
    live_targets = union(live_from_sessions, live_from_flags).subquery()
    scoped_targets = target_scope.subquery()
    scoped_active_targets = active_target_scope.subquery()
    live_count = select(func.count(distinct(live_targets.c.target_id))).where(
        live_targets.c.target_id.in_(select(scoped_targets.c.target_id))
    ).scalar_subquery()
    recording_count = select(func.count(RecordingSession.id)).where(
        RecordingSession.status == "recording",
        RecordingSession.target_id.in_(select(scoped_active_targets.c.target_id)),
    )
    row = (await db.execute(select(live_count.label("live_count"), recording_count.scalar_subquery().label("recording_count")))).one()
    return {"live_count": int(row.live_count or 0), "recording_count": int(row.recording_count or 0)}


@router.get("/snapshot", response_model=dict[str, int])
async def overview_snapshot(
    scope: str = Query("mine", pattern="^(mine|all)$"),
    db: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
) -> dict[str, int]:
    """Return both counters in one SQL statement so they share one DB snapshot."""
    scope_val = scope if isinstance(scope, str) else "mine"
    result = await overview_counters(db, user, scope=scope_val)
    log.info("overview.snapshot", user_id=str(user.id), **result)
    return result


@router.get("/storage", response_model=ArchiveStorageOut)
async def overview_storage(
    days: int = Query(14, ge=1, le=31),
    # Legacy single offset, kept so older callers still work.
    tz_offset_minutes: int = Query(0, ge=-840, le=840),
    # One offset per local day, plus the offset for the day after the window.
    # JS getTimezoneOffset() at each local midnight, so DST is handled per day.
    tz_offsets_minutes: list[int] = Query(default=[]),
    scope: str = Query("mine", pattern="^(mine|all)$"),
    db: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
) -> ArchiveStorageOut:
    """Return real archive totals and the daily window in one ownership scope.

    The old dashboard derived these numbers in the browser from two different
    paginated arrays (50 newest rows vs up to 1600 chart rows), so the KPI and
    the chart never agreed and the chart silently truncated past 1600 rows.
    Aggregating here makes both panels share the exact same scope as
    GET /api/v1/recordings: same admin/owner visibility, no deleted files and no
    zero-byte ghosts. No LIMIT/OFFSET is applied to the totals.

    ``tz_offsets_minutes`` is JS ``getTimezoneOffset()`` (UTC - local) evaluated
    at each local midnight, with one extra entry for the day after the window.
    Using one offset per day keeps day buckets correct across DST changes.
    ``tz_offset_minutes`` is the legacy single-offset fallback.
    """
    safe_days = max(1, min(31, int(days)))
    if not tz_offsets_minutes:
        offsets = [tz_offset_minutes] * (safe_days + 1)
    elif len(tz_offsets_minutes) != safe_days + 1:
        raise HTTPException(
            status_code=422, detail="tz_offsets_minutes must contain days+1 entries"
        )
    else:
        offsets = tz_offsets_minutes
    if any(offset < -840 or offset > 840 for offset in offsets):
        raise HTTPException(
            status_code=422, detail="tz offsets must be between -840 and 840 minutes"
        )

    cache_key = (
        str(user.id),
        scope,
        safe_days,
        tuple(offsets),
        is_admin_user(user),
        is_configured_super_admin(user),
    )
    now_mono = time_module.monotonic()
    cached = _storage_cache.get(cache_key)
    if cached is not None and cached[0] > now_mono:
        return cached[1].model_copy(deep=True)

    today = datetime.now(timezone(timedelta(minutes=-offsets[safe_days - 1]))).date()
    first_day = today - timedelta(days=safe_days - 1)
    windows: list[tuple[str, datetime, datetime]] = []
    for i in range(safe_days):
        key = (first_day + timedelta(days=i)).isoformat()
        start = datetime.combine(
            first_day + timedelta(days=i),
            time.min,
            tzinfo=timezone(timedelta(minutes=-offsets[i])),
        ).astimezone(timezone.utc)
        end = datetime.combine(
            first_day + timedelta(days=i + 1),
            time.min,
            tzinfo=timezone(timedelta(minutes=-offsets[i + 1])),
        ).astimezone(timezone.utc)
        windows.append((key, start, end))

    # _owned_stmt() is the single source of truth for recording visibility.
    # with_only_columns() keeps every join/filter but replaces the entity select
    # with DB-side aggregates, so COUNT/SUM never see a truncated page.
    scope_val = scope if isinstance(scope, str) else "mine"
    totals = (await db.execute(_archive_totals_stmt(user, scope=scope_val))).one()

    # One SQL GROUP BY returns at most `days` rows instead of pulling every
    # recording in the window into Python. CASE keeps this portable across the
    # SQLite (dev/prod) and Postgres dialects without DATE_TRUNC/STRFTIME forks.
    scoped = _owned_stmt(user, scope=scope_val).subquery()
    day_expr = case(
        *[
            ((scoped.c.created_at >= start) & (scoped.c.created_at < end), key)
            for key, start, end in windows
        ],
        else_=None,
    )
    grouped = (
        await db.execute(
            select(
                day_expr.label("day"),
                func.coalesce(func.sum(scoped.c.file_size_bytes), 0).label("bytes"),
                func.count(scoped.c.id).label("count"),
                func.coalesce(func.sum(scoped.c.duration_seconds), 0).label("duration"),
            )
            .where(
                scoped.c.file_size_bytes > 0,
                scoped.c.created_at >= windows[0][1],
                scoped.c.created_at < windows[-1][2],
            )
            .group_by(day_expr)
        )
    ).all()

    buckets: dict[str, dict[str, str | int]] = {
        key: {"key": key, "bytes": 0, "count": 0, "duration": 0}
        for key, _, _ in windows
    }
    for day, bytes_, count, duration in grouped:
        bucket = buckets.get(day)
        if bucket is None:
            continue
        bucket["bytes"] += int(bytes_ or 0)
        bucket["count"] += int(count or 0)
        bucket["duration"] += int(duration or 0)

    top_target_rows = (
        await db.execute(
            select(
                Target.id.label("target_id"),
                Target.external_username.label("username"),
                Target.display_name.label("display_name"),
                Target.status.label("status"),
                func.coalesce(func.sum(scoped.c.file_size_bytes), 0).label("bytes"),
                func.count(scoped.c.id).label("count"),
            )
            .select_from(scoped)
            .join(RecordingSession, RecordingSession.id == scoped.c.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .where(scoped.c.file_size_bytes > 0)
            .group_by(Target.id, Target.external_username, Target.display_name, Target.status)
            .order_by(desc(func.coalesce(func.sum(scoped.c.file_size_bytes), 0)))
            .limit(8)
        )
    ).all()

    result = ArchiveStorageOut(
        storage_bytes=int(totals.bytes or 0),
        storage_count=int(totals.count or 0),
        storage_duration_seconds=int(totals.duration or 0),
        days=[
            ArchiveDayOut(
                key=str(b["key"]),
                bytes=int(b["bytes"]),
                count=int(b["count"]),
                duration=int(b["duration"]),
            )
            for b in buckets.values()
        ],
        top_targets=[
            TargetStorageOut(
                target_id=str(row.target_id),
                username=str(row.username),
                display_name=row.display_name,
                status=str(row.status) if row.status is not None else None,
                bytes=int(row.bytes or 0),
                count=int(row.count or 0),
            )
            for row in top_target_rows
        ],
    )
    log.info(
        "overview.storage",
        user_id=str(user.id),
        days=days,
        count=result.storage_count,
        bytes=result.storage_bytes,
    )
    if len(_storage_cache) >= _STORAGE_CACHE_MAX:
        expired = [key for key, (expires_at, _) in _storage_cache.items() if expires_at <= now_mono]
        for key in expired:
            _storage_cache.pop(key, None)
        while len(_storage_cache) >= _STORAGE_CACHE_MAX:
            _storage_cache.pop(next(iter(_storage_cache)), None)
    _storage_cache[cache_key] = (now_mono + _STORAGE_CACHE_TTL_SECONDS, result)
    return result

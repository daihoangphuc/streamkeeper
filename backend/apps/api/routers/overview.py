"""Consistent overview counters for live targets and active capture sessions."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import distinct, func, select, union
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user, is_admin_user
from packages.core.logging import get_logger
from packages.db.models import RecordingSession, Target, User, UserTarget
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/overview", tags=["overview"])
log = get_logger("api.overview")


@router.get("/snapshot", response_model=dict[str, int])
async def overview_snapshot(
    db: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
) -> dict[str, int]:
    """Return both counters in one SQL statement so they share one DB snapshot."""
    if is_admin_user(user):
        target_scope = select(Target.id.label("target_id")).where(Target.status != "archived")
    else:
        target_scope = (select(Target.id.label("target_id")).join(UserTarget, UserTarget.target_id == Target.id)
                        .where(UserTarget.user_id == user.id))

    live_from_sessions = select(RecordingSession.target_id.label("target_id")).where(
        RecordingSession.status.in_(("pending", "claimed", "recording"))
    )
    live_from_flags = select(Target.id.label("target_id")).where(Target.is_live.is_(True))
    live_targets = union(live_from_sessions, live_from_flags).subquery()
    scoped_targets = target_scope.subquery()
    live_count = select(func.count(distinct(live_targets.c.target_id))).where(
        live_targets.c.target_id.in_(select(scoped_targets.c.target_id))
    ).scalar_subquery()
    # Keep the recording counter inside the same visible target scope as live_count.
    # This excludes orphaned historical sessions for archived targets while still
    # allowing admins to see recordings for targets owned by every account.
    recording_count = select(func.count(RecordingSession.id)).where(
        RecordingSession.status == "recording",
        RecordingSession.target_id.in_(select(scoped_targets.c.target_id)),
    )
    row = (await db.execute(select(live_count.label("live_count"), recording_count.scalar_subquery().label("recording_count")))).one()
    result = {"live_count": int(row.live_count or 0), "recording_count": int(row.recording_count or 0)}
    log.info("overview.snapshot", user_id=str(user.id), **result)
    return result

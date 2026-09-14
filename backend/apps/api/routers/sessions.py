"""GET /api/v1/sessions/{id}"""
from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.schemas import SessionOut
from packages.core.i18n import t
from packages.db.models import RecordingSession, Target, User, UserTarget
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/sessions", tags=["sessions"])


@router.get("", response_model=list[SessionOut])
async def list_sessions_batch(
    request: Request,
    ids: str | None = None,
    target_id: UUID | None = None,
    limit: int = 100,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Batch fetch sessions by comma-separated IDs or by target_id.

    Eliminates client-side N+1 roundtrips on Overview/Recordings pages.
    """
    if user.role in ("owner", "admin"):
        stmt = (
            select(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
        )
    else:
        stmt = (
            select(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user.id)
        )
    if ids:
        raw_ids = [s.strip() for s in ids.split(",") if s.strip()]
        valid_uuids = []
        for raw in raw_ids:
            try:
                valid_uuids.append(UUID(raw))
            except (ValueError, TypeError):
                continue
        if valid_uuids:
            stmt = stmt.where(RecordingSession.id.in_(valid_uuids))
        else:
            return []
    elif target_id:
        stmt = stmt.where(RecordingSession.target_id == target_id)

    # Clamp de chan gia tri am: SQLite coi LIMIT am la "khong gioi han", nen
    # limit=-1 truoc day tra toan bo session cua user thay vi bao loi.
    stmt = stmt.order_by(RecordingSession.created_at.desc()).limit(max(1, min(limit, 200)))
    rows = (await session.execute(stmt)).scalars().all()
    return [SessionOut.from_model(r) for r in rows]


@router.get("/{session_id}", response_model=SessionOut)
async def get_session_detail(
    session_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    if user.role in ("owner", "admin"):
        stmt = (
            select(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
            .where(RecordingSession.id == session_id)
        )
    else:
        stmt = (
            select(RecordingSession)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(RecordingSession.id == session_id, UserTarget.user_id == user.id)
        )
    row = (await session.execute(stmt)).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.session_not_found", request.state.lang))
    return SessionOut.from_model(row)

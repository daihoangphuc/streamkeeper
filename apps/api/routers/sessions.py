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


@router.get("/{session_id}", response_model=SessionOut)
async def get_session_detail(
    session_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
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

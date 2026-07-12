"""Recordings: list/browse/download(presigned)/delete (spec FR8)."""
from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import RedirectResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.schemas import RecordingOut
from packages.core.i18n import t
from packages.db.models import RecordingFile, RecordingSession, Target, User, UserTarget
from packages.db.session import get_session
from packages.storage import get_storage

router = APIRouter(prefix="/api/v1/recordings", tags=["recordings"])


def _owned_stmt(user: User):
    return (
        select(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(UserTarget.user_id == user.id)
    )


async def _owned_recording(session: AsyncSession, user: User, recording_id: UUID, lang: str) -> RecordingFile:
    row = (
        await session.execute(_owned_stmt(user).where(RecordingFile.id == recording_id))
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
    return row


@router.get("", response_model=list[RecordingOut])
async def list_recordings(
    request: Request,
    target_id: UUID | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    stmt = _owned_stmt(user)
    if target_id is not None:
        stmt = stmt.where(Target.id == target_id)
    stmt = stmt.order_by(RecordingFile.created_at.desc()).limit(limit).offset(offset)
    rows = (await session.execute(stmt)).scalars().all()
    return [RecordingOut.from_model(f) for f in rows]


@router.get("/{recording_id}", response_model=RecordingOut)
async def get_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    return RecordingOut.from_model(row)


@router.get("/{recording_id}/download")
async def download_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    url = await get_storage().presign_download(row.storage_key, download=True)
    if not redirect:
        # Browser fetch() can send the Bearer header but cannot read a cross-origin
        # 302 Location, so the SPA asks for the presigned URL as JSON instead.
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.get("/{recording_id}/thumbnail")
async def thumbnail_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if not row.thumbnail_key:
        raise HTTPException(
            status_code=404, detail=t("error.thumbnail_not_found", request.state.lang)
        )
    url = await get_storage().presign_download(row.thumbnail_key)
    if not redirect:
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.delete("/{recording_id}")
async def delete_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    await get_storage().delete(row.storage_key, row.thumbnail_key or "")
    await session.delete(row)
    await session.commit()
    return {"detail": "deleted"}

"""Targets CRUD + per-target sessions (spec FR1, FR9, FR13)."""
from __future__ import annotations

from uuid import UUID

from arq import create_pool
from arq.connections import RedisSettings
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.schemas import SessionOut, TargetCreate, TargetOut, TargetUpdate
from packages.core.i18n import t
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingSession, Target, User, UserTarget
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/targets", tags=["targets"])

_ACTIVE_SESSION_STATES = ["pending", "claimed", "recording", "finalizing"]


async def _live_target_ids(session: AsyncSession) -> set[UUID]:
    rows = (
        await session.execute(
            select(RecordingSession.target_id).where(
                RecordingSession.status.in_(_ACTIVE_SESSION_STATES)
            )
        )
    ).scalars().all()
    return set(rows)


async def _get_platform(session: AsyncSession, code: str, lang: str) -> Platform:
    platform = (
        await session.execute(select(Platform).where(Platform.code == code))
    ).scalar_one_or_none()
    if platform is None or not platform.is_enabled:
        raise HTTPException(status_code=404, detail=t("error.platform_not_found", lang, platform=code))
    return platform


async def _owned_target(session: AsyncSession, user: User, target_id: UUID, lang: str) -> Target:
    stmt = (
        select(Target)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(Target.id == target_id, UserTarget.user_id == user.id)
    )
    target = (await session.execute(stmt)).scalar_one_or_none()
    if target is None:
        raise HTTPException(status_code=404, detail=t("error.target_not_found", lang))
    return target


@router.post("", response_model=TargetOut, status_code=201)
async def create_target(
    body: TargetCreate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    lang = request.state.lang
    platform = await _get_platform(session, body.platform, lang)
    username = body.username.lstrip("@").strip()
    target = (
        await session.execute(
            select(Target).where(
                Target.platform_id == platform.id, Target.external_username == username
            )
        )
    ).scalar_one_or_none()
    if target is None:
        target = Target(platform_id=platform.id, external_username=username)
        session.add(target)
        await session.flush()
    link = await session.get(UserTarget, {"user_id": user.id, "target_id": target.id})
    if link is None:
        session.add(UserTarget(user_id=user.id, target_id=target.id))
    await session.commit()
    return TargetOut.from_model(target, platform.code)


@router.get("", response_model=list[TargetOut])
async def list_targets(
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    stmt = (
        select(Target)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(UserTarget.user_id == user.id)
        .order_by(Target.created_at)
    )
    targets = (await session.execute(stmt)).scalars().all()
    live_ids = await _live_target_ids(session)
    return [TargetOut.from_model(x, x.platform.code, x.id in live_ids) for x in targets]


@router.get("/{target_id}", response_model=TargetOut)
async def get_target(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    target = await _owned_target(session, user, target_id, request.state.lang)
    live_ids = await _live_target_ids(session)
    return TargetOut.from_model(target, target.platform.code, target.id in live_ids)


@router.patch("/{target_id}", response_model=TargetOut)
async def update_target(
    target_id: UUID,
    body: TargetUpdate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    lang = request.state.lang
    target = await _owned_target(session, user, target_id, lang)
    if body.enabled is not None:
        target.status = "active" if body.enabled else "paused"
    if body.quality_pref is not None:
        target.quality_pref = body.quality_pref.value
    if body.check_interval_seconds is not None:
        target.check_interval_seconds = body.check_interval_seconds
    await session.commit()
    return TargetOut.from_model(target, target.platform.code)


@router.delete("/{target_id}")
async def delete_target(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    lang = request.state.lang
    target = await _owned_target(session, user, target_id, lang)
    link = await session.get(UserTarget, {"user_id": user.id, "target_id": target.id})
    if link is not None:
        await session.delete(link)
    await session.commit()
    return {"detail": t("target.deleted", lang)}


@router.get("/{target_id}/sessions", response_model=list[SessionOut])
async def list_target_sessions(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    target = await _owned_target(session, user, target_id, request.state.lang)
    rows = (
        await session.execute(
            select(RecordingSession)
            .where(RecordingSession.target_id == target.id)
            .order_by(RecordingSession.created_at.desc())
        )
    ).scalars().all()
    return [SessionOut.from_model(s) for s in rows]


@router.post("/{target_id}/stop")
async def stop_target_recording(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Manually stop any in-progress recording for this target *now* and keep the
    footage captured so far -- no need to wait for the streamer to go offline.

    The target is also paused so the poller does not immediately open a fresh
    session for the still-live stream; re-enable the target to resume monitoring.
    """
    lang = request.state.lang
    target = await _owned_target(session, user, target_id, lang)
    active_ids = (
        await session.execute(
            select(RecordingSession.id).where(
                RecordingSession.target_id == target.id,
                RecordingSession.status.in_(_ACTIVE_SESSION_STATES),
            )
        )
    ).scalars().all()
    # Pause monitoring so a still-live stream is not re-claimed seconds later.
    target.status = "paused"
    await session.commit()
    # Signal the recorder worker (a long-running loop, not an ARQ job) via Redis.
    redis = await create_pool(RedisSettings.from_dsn(get_settings().redis_url))
    try:
        for sid in active_ids:
            await redis.set(f"sk:stop:{sid}", "1", ex=21600)
    finally:
        await redis.aclose()
    return {
        "detail": t("target.stop_requested", lang),
        "stopped_sessions": [str(s) for s in active_ids],
    }

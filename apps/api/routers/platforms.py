"""GET /api/v1/platforms"""
from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.schemas import PlatformOut
from packages.db.models import Platform, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/platforms", tags=["platforms"])


@router.get("", response_model=list[PlatformOut])
async def list_platforms(
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    rows = (await session.execute(select(Platform).order_by(Platform.code))).scalars().all()
    return [
        PlatformOut(code=p.code, display_name=p.display_name, is_enabled=p.is_enabled)
        for p in rows
    ]

"""User management and personal storage settings endpoints."""
from __future__ import annotations

from typing import Any
from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import User
from packages.db.session import get_session
from packages.telegram.userbot import auto_create_channel_for_user, verify_channel_access

router = APIRouter(prefix="/api/v1/users", tags=["users"])
log = get_logger("api.users")


class UserProfileOut(BaseModel):
    id: str
    email: str
    name: str | None = None
    picture: str | None = None
    role: str
    auth_subject: str | None = None
    auth_type: str = "api_key"


class UserStorageSettingsOut(BaseModel):
    telegram_chat_id: str | None
    has_custom_bot_token: bool
    is_configured: bool
    bot_pool_size: int
    system_default_chat_id: str | None


@router.get("/me", response_model=UserProfileOut)
async def get_current_user_profile(
    user: User = Depends(get_current_user),
    request: Request = None,
) -> UserProfileOut:
    auth_type = getattr(request.state, "auth_type", "api_key") if request else "api_key"
    return UserProfileOut(
        id=str(user.id),
        email=user.email,
        name=user.name,
        picture=user.picture,
        role=user.role,
        auth_subject=user.auth_subject,
        auth_type=auth_type,
    )


class UserStorageUpdateIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None


class TestStorageIn(BaseModel):
    telegram_chat_id: str | None = None
    telegram_bot_token: str | None = None


@router.get("/me/storage", response_model=UserStorageSettingsOut)
async def get_storage_settings(
    user: User = Depends(get_current_user),
) -> UserStorageSettingsOut:
    settings = get_settings()
    pool_size = len(settings.bot_tokens_pool)
    return UserStorageSettingsOut(
        telegram_chat_id=user.telegram_chat_id,
        has_custom_bot_token=bool(user.telegram_bot_token and user.telegram_bot_token.strip()),
        is_configured=bool(user.telegram_chat_id and user.telegram_chat_id.strip()),
        bot_pool_size=pool_size,
        system_default_chat_id=settings.telegram_chat_id,
    )


@router.put("/me/storage", response_model=UserStorageSettingsOut)
@router.patch("/me/storage", response_model=UserStorageSettingsOut)
@router.post("/me/storage", response_model=UserStorageSettingsOut)
async def update_storage_settings(
    payload: UserStorageUpdateIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> UserStorageSettingsOut:
    user.telegram_chat_id = payload.telegram_chat_id.strip() if payload.telegram_chat_id else None
    if payload.telegram_bot_token is not None:
        token_clean = payload.telegram_bot_token.strip()
        user.telegram_bot_token = token_clean if token_clean else None

    await db.commit()
    await db.refresh(user)

    settings = get_settings()
    pool_size = len(settings.bot_tokens_pool)
    return UserStorageSettingsOut(
        telegram_chat_id=user.telegram_chat_id,
        has_custom_bot_token=bool(user.telegram_bot_token and user.telegram_bot_token.strip()),
        is_configured=bool(user.telegram_chat_id and user.telegram_chat_id.strip()),
        bot_pool_size=pool_size,
        system_default_chat_id=settings.telegram_chat_id,
    )


@router.post("/me/storage/test", response_model=dict[str, Any])
async def test_storage_connection(
    payload: TestStorageIn | None = None,
    user: User = Depends(get_current_user),
) -> dict[str, Any]:
    chat_id = payload.telegram_chat_id if payload and payload.telegram_chat_id else user.telegram_chat_id
    bot_token = payload.telegram_bot_token if payload and payload.telegram_bot_token else user.telegram_bot_token

    if not chat_id or not str(chat_id).strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui long nhap Telegram Chat/Channel ID de kiem tra.",
        )

    res = await verify_channel_access(chat_id=str(chat_id).strip(), bot_token=bot_token)
    if not res.get("ok"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Kiem tra ket noi that bai: {res.get('error', 'Khong the gui tin nhan den kenh')}",
        )
    return res


@router.post("/me/storage/auto-create", response_model=dict[str, Any])
async def auto_create_channel(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> dict[str, Any]:
    res = await auto_create_channel_for_user(user.email)
    if res.get("status") == "ok" and res.get("chat_id"):
        user.telegram_chat_id = res["chat_id"]
        await db.commit()
        await db.refresh(user)

    return res
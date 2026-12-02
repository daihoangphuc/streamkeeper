"""Webhooks CRUD (spec FR10)."""
from __future__ import annotations

import asyncio
import secrets
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import is_admin_user, require_role
from apps.api.schemas import WebhookCreate, WebhookOut
from packages.core.i18n import t
from packages.core.net import is_safe_url
from packages.core.security import encrypt_db_secret
from packages.core.settings import get_settings
from packages.db.models import Target, User, UserTarget, Webhook
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/webhooks", tags=["webhooks"])
_is_safe_url = is_safe_url  # Retained alias for test monkeypatching.


@router.post("", response_model=WebhookOut, status_code=201)
async def create_webhook(
    body: WebhookCreate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(require_role(["admin", "owner"])),
):
    url_str = str(body.url)
    # getaddrinfo la I/O dong bo (DNS): day xuong thread de khong chan event
    # loop cua API khi resolver cham hoac treo.
    if not await asyncio.to_thread(_is_safe_url, url_str):
        raise HTTPException(
            status_code=422,
            detail=t("error.unsafe_webhook_url", request.state.lang),
        )
    if body.target_id is not None:
        if is_admin_user(user):
            exists_target = await session.get(Target, body.target_id)
            if exists_target is None:
                raise HTTPException(status_code=404, detail=t("error.target_not_found", request.state.lang))
        else:
            owned = await session.get(UserTarget, {"user_id": user.id, "target_id": body.target_id})
            if owned is None:
                raise HTTPException(status_code=404, detail=t("error.target_not_found", request.state.lang))
    secret = body.secret or get_settings().default_webhook_secret or secrets.token_urlsafe(24)
    stored_secret = encrypt_db_secret(secret) or secret
    webhook = Webhook(
        user_id=user.id,
        target_id=body.target_id,
        url=url_str,
        event_types=[e.value for e in body.event_types],
        secret=stored_secret,
    )
    session.add(webhook)
    await session.commit()
    await session.refresh(webhook)
    return WebhookOut.from_model(webhook)



@router.get("", response_model=list[WebhookOut])
async def list_webhooks(
    session: AsyncSession = Depends(get_session),
    user: User = Depends(require_role(["admin", "owner"])),
):
    rows = (
        await session.execute(select(Webhook).where(Webhook.user_id == user.id))
    ).scalars().all()
    return [WebhookOut.from_model(w) for w in rows]


@router.delete("/{webhook_id}")
async def delete_webhook(
    webhook_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(require_role(["admin", "owner"])),
):
    webhook = (
        await session.execute(
            select(Webhook).where(Webhook.id == webhook_id, Webhook.user_id == user.id)
        )
    ).scalar_one_or_none()
    if webhook is None:
        raise HTTPException(status_code=404, detail=t("error.webhook_not_found", request.state.lang))
    await session.delete(webhook)
    await session.commit()
    return {"detail": "deleted"}

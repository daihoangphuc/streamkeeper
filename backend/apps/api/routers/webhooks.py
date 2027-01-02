"""Webhooks CRUD (spec FR10)."""
from __future__ import annotations

import asyncio
import secrets
from typing import Any
from uuid import UUID

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import is_admin_user, require_role
from apps.api.schemas import WebhookCreate, WebhookOut
from apps.postprocess_worker.notify import build_webhook_request
from packages.core.i18n import t
from packages.core.net import create_ssrf_safe_transport, is_safe_url
from packages.core.security import decrypt_db_secret, encrypt_db_secret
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


@router.post("/{webhook_id}/test", response_model=dict[str, Any])
async def test_webhook(
    webhook_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(require_role(["admin", "owner"])),
) -> dict[str, Any]:
    webhook = (
        await session.execute(
            select(Webhook).where(Webhook.id == webhook_id, Webhook.user_id == user.id)
        )
    ).scalar_one_or_none()
    if webhook is None:
        raise HTTPException(status_code=404, detail=t("error.webhook_not_found", request.state.lang))

    session.expunge(webhook)
    await session.commit()  # release pool slot before webhook HTTP IO
    if not await asyncio.to_thread(_is_safe_url, webhook.url):
        raise HTTPException(
            status_code=422,
            detail=t("error.unsafe_webhook_url", request.state.lang),
        )

    try:
        signing_secret = decrypt_db_secret(webhook.secret) or ""
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail="Stored webhook secret could not be decrypted; recreate the webhook.",
        ) from exc

    provider, wire_body, headers = build_webhook_request(
        webhook.url,
        "webhook.test",
        webhook.target_id,
        {
            "message": "Test notification from StreamKeeper",
            "webhook_id": str(webhook.id),
        },
        signing_secret,
    )

    transport = create_ssrf_safe_transport()
    try:
        async with httpx.AsyncClient(
            transport=transport, timeout=10.0, follow_redirects=False
        ) as client:
            resp = await client.post(webhook.url, content=wire_body, headers=headers)
            status_code = resp.status_code
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status_code=502,
            detail=f"Webhook test delivery failed ({provider}): {exc}",
        ) from exc

    if status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=f"Webhook endpoint returned HTTP {status_code} ({provider})",
        )
    return {
        "ok": True,
        "provider": provider,
        "status_code": status_code,
    }

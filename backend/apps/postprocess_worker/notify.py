"""Webhook notifications with HMAC-SHA256 signatures (spec FR10).

Generic webhook delivery; extensible to Telegram/Discord by adding a sender that
translates the same event payload to their message format.
"""
from __future__ import annotations

import hashlib
import hmac
import json

import httpx
from sqlalchemy import or_, select

from packages.core.logging import get_logger
from packages.db.models import Webhook
from packages.db.session import session_scope

log = get_logger("notify")


def _sign(secret: str, body: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()


async def dispatch_event(event_type: str, target_id, payload: dict) -> None:
    async with session_scope() as session:
        stmt = select(Webhook).where(
            Webhook.is_enabled.is_(True),
            or_(Webhook.target_id == target_id, Webhook.target_id.is_(None)),
        )
        hooks = (await session.execute(stmt)).scalars().all()

    body = json.dumps(
        {
            "event": event_type,
            "target_id": str(target_id) if target_id else None,
            "data": payload,
        }
    ).encode("utf-8")

    async with httpx.AsyncClient(timeout=10.0) as client:
        for hook in hooks:
            if event_type not in (hook.event_types or []):
                continue
            headers = {
                "Content-Type": "application/json",
                "X-StreamKeeper-Event": event_type,
                "X-StreamKeeper-Signature": _sign(hook.secret, body),
            }
            try:
                await client.post(hook.url, content=body, headers=headers)
            except Exception as exc:  # noqa: BLE001
                log.warning("notify.failed", url=hook.url, err=str(exc))

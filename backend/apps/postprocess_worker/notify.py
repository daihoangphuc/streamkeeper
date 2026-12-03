"""Webhook notifications with HMAC-SHA256 signatures (spec FR10).

Generic webhook delivery; extensible to Telegram/Discord by adding a sender that
translates the same event payload to their message format.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import socket

import httpx
from sqlalchemy import func, or_, select

from packages.core.logging import get_logger
from packages.core.net import create_ssrf_safe_transport, is_safe_url
from packages.core.security import decrypt_db_secret
from packages.core.settings import get_settings
from packages.db.models import User, UserTarget, Webhook
from packages.db.session import session_scope

log = get_logger("notify")


def _is_safe_url(url: str) -> bool:
    """Block SSRF: refuse non-HTTP(S) schemes and private/loopback/link-local hosts."""
    return is_safe_url(url, getaddrinfo_fn=socket.getaddrinfo)


def _sign(secret: str, body: bytes) -> str:
    return hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()


async def dispatch_event(
    event_type: str,
    target_id,
    payload: dict,
    *,
    user_ids=None,
) -> None:
    if user_ids is not None:
        uid_list = list(dict.fromkeys(user_ids))
        if not uid_list:
            return
    else:
        uid_list = None

    settings = get_settings()
    admin_emails = getattr(settings, "admin_emails_set", frozenset())

    async with session_scope() as session:
        allowed_user_ids = uid_list
        if allowed_user_ids is None and target_id is not None:
            watcher_ids = list(
                (
                    await session.execute(
                        select(UserTarget.user_id).where(UserTarget.target_id == target_id)
                    )
                )
                .scalars()
                .all()
            )
            super_admin_q = select(User.id).where(func.lower(User.role) == "owner")
            if admin_emails:
                super_admin_q = select(User.id).where(
                    or_(
                        func.lower(User.role) == "owner",
                        func.lower(User.email).in_(admin_emails),
                    )
                )
            super_admin_ids = list((await session.execute(super_admin_q)).scalars().all())
            allowed_user_ids = list(dict.fromkeys([*watcher_ids, *super_admin_ids]))
            if not allowed_user_ids:
                return

        if allowed_user_ids is not None:
            stmt = select(Webhook).where(
                Webhook.is_enabled.is_(True),
                Webhook.user_id.in_(allowed_user_ids),
                or_(Webhook.target_id == target_id, Webhook.target_id.is_(None)),
            )
        else:
            stmt = select(Webhook).where(
                Webhook.is_enabled.is_(True),
                or_(Webhook.target_id == target_id, Webhook.target_id.is_(None)),
            )
        hooks = (await session.execute(stmt)).scalars().all()

    matching = [h for h in hooks if event_type in (h.event_types or [])]
    if not matching:
        return

    body = json.dumps(
        {
            "event": event_type,
            "target_id": str(target_id) if target_id else None,
            "data": payload,
        }
    ).encode("utf-8")

    transport = create_ssrf_safe_transport(getaddrinfo_fn=socket.getaddrinfo)
    async with httpx.AsyncClient(
        transport=transport, timeout=10.0, follow_redirects=False
    ) as client:
        for hook in matching:
            # getaddrinfo la DNS dong bo co the treo vai giay khi resolver
            # cham: chay truc tiep trong ham async nay se chan toan bo event
            # loop cua worker (cung dang giu heartbeat recorder va ffmpeg
            # supervision). Day xuong thread de loop luon thoang.
            if not await asyncio.to_thread(_is_safe_url, hook.url):
                log.warning("notify.blocked_unsafe_url", url=hook.url)
                continue
            try:
                signing_secret = decrypt_db_secret(hook.secret) or ""
            except ValueError as exc:
                log.warning("notify.secret_decrypt_failed", url=hook.url, err=str(exc))
                continue
            headers = {
                "Content-Type": "application/json",
                "X-StreamKeeper-Event": event_type,
                "X-StreamKeeper-Signature": _sign(signing_secret, body),
            }
            for attempt in range(3):
                if attempt > 0 and not await asyncio.to_thread(_is_safe_url, hook.url):
                    log.warning("notify.blocked_unsafe_url_on_retry", url=hook.url)
                    break
                try:
                    if hasattr(client, "stream"):
                        async with client.stream(
                            "POST", hook.url, content=body, headers=headers
                        ) as resp:
                            status_code = getattr(resp, "status_code", None)
                    else:
                        resp = await client.post(hook.url, content=body, headers=headers)
                        status_code = getattr(resp, "status_code", None)
                    if isinstance(status_code, int) and status_code in (429, 500, 502, 503, 504) and attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    break
                except httpx.TransportError as exc:
                    if attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    log.warning("notify.failed", url=hook.url, err=str(exc))
                except Exception as exc:  # noqa: BLE001
                    log.warning("notify.failed", url=hook.url, err=str(exc))
                    break

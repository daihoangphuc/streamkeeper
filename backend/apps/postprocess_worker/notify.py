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
from datetime import UTC, datetime
from typing import Literal
from urllib.parse import parse_qs, urlsplit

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


WebhookProvider = Literal["discord", "slack", "ntfy", "generic"]

_DISCORD_HOSTS = frozenset(
    {"discord.com", "discordapp.com", "canary.discord.com", "ptb.discord.com"}
)
_SLACK_HOSTS = frozenset({"hooks.slack.com", "hooks.gov-slack.com"})

_EVENT_META: dict[str, tuple[str, int, str, str]] = {
    # event_type: (human_title, discord_color, ntfy_priority, ntfy_tags)
    "recording.started": ("Recording Started", 0x3B82F6, "default", "clapper,radio"),
    "recording.finished": ("Recording Finished", 0x10B981, "default", "white_check_mark,film_frames"),
    "recording.failed": ("Recording Failed", 0xEF4444, "high", "rotating_light,warning"),
    "target.error": ("Target Error", 0xF59E0B, "high", "warning"),
    "webhook.test": ("StreamKeeper Test Ping", 0x6366F1, "default", "bell,white_check_mark"),
}


def detect_webhook_provider(url: str) -> WebhookProvider:
    """Detect native open-standard notification target format from webhook URL."""
    try:
        parsed = urlsplit((url or "").strip())
    except Exception:  # noqa: BLE001
        return "generic"
    host = (parsed.hostname or "").lower()
    path = parsed.path or ""
    query = parse_qs(parsed.query)
    fmt_override = (query.get("format", [""])[0] or "").strip().lower()
    if fmt_override == "ntfy" or host == "ntfy.sh" or host.endswith(".ntfy.sh"):
        return "ntfy"
    if host in _DISCORD_HOSTS and "/api/webhooks/" in path:
        return "discord"
    if host in _SLACK_HOSTS:
        return "slack"
    return "generic"


def _summarize_fields(event_type: str, target_id, payload: dict) -> list[tuple[str, str]]:
    fields: list[tuple[str, str]] = [("Event", event_type)]
    if target_id:
        fields.append(("Target", str(target_id)))
    for key, label in (
        ("username", "Creator"),
        ("platform", "Platform"),
        ("session_id", "Session"),
        ("recording_id", "Recording"),
        ("duration_seconds", "Duration (s)"),
        ("storage_key", "Storage Key"),
        ("error", "Error"),
        ("message", "Message"),
    ):
        val = payload.get(key)
        if val is not None and str(val).strip():
            fields.append((label, str(val)[:256]))
    return fields


def _redacted_webhook_url(url: str) -> str:
    """Scheme+host+provider only: webhook path/query is itself a credential
    (Discord/Slack) and must never reach logs."""
    try:
        parsed = urlsplit((url or "").strip())
        host = parsed.hostname or "?"
        scheme = parsed.scheme or "?"
    except Exception:  # noqa: BLE001
        return "?://? (unparseable)"
    return f"{scheme}://{host} ({detect_webhook_provider(url)})"

def build_webhook_request(
    url: str,
    event_type: str,
    target_id,
    payload: dict,
    signing_secret: str,
) -> tuple[WebhookProvider, bytes, dict[str, str]]:
    """Build `(provider, wire_body, headers)` for Discord, Slack, ntfy, or generic JSON."""
    provider = detect_webhook_provider(url)
    title, discord_color, ntfy_priority, ntfy_tags = _EVENT_META.get(
        event_type, (f"StreamKeeper: {event_type}", 0x64748B, "default", "bell")
    )
    fields = _summarize_fields(event_type, target_id, payload)
    now_iso = datetime.now(UTC).isoformat()

    if provider == "discord":
        wire_obj = {
            "username": "StreamKeeper",
            "embeds": [
                {
                    "title": f"StreamKeeper · {title}",
                    "color": discord_color,
                    "fields": [
                        {"name": k, "value": f"`{v}`", "inline": len(v) < 40}
                        for k, v in fields[:10]
                    ],
                    "timestamp": now_iso,
                }
            ],
        }
        body = json.dumps(wire_obj).encode("utf-8")
        headers = {"Content-Type": "application/json"}
    elif provider == "slack":
        summary_text = f"StreamKeeper · {title} ({event_type})"
        wire_obj = {
            "text": summary_text,
            "blocks": [
                {
                    "type": "header",
                    "text": {"type": "plain_text", "text": f"StreamKeeper · {title}", "emoji": True},
                },
                {
                    "type": "section",
                    "fields": [
                        {"type": "mrkdwn", "text": f"*{k}:*\n`{v}`"} for k, v in fields[:10]
                    ],
                },
            ],
        }
        body = json.dumps(wire_obj).encode("utf-8")
        headers = {"Content-Type": "application/json"}
    elif provider == "ntfy":
        lines = [f"{k}: {v}" for k, v in fields]
        body = "\n".join(lines).encode("utf-8")
        headers = {
            "Content-Type": "text/plain; charset=utf-8",
            "Title": f"StreamKeeper - {title}",
            "Priority": ntfy_priority,
            "Tags": ntfy_tags,
        }
    else:
        body = json.dumps(
            {
                "event": event_type,
                "target_id": str(target_id) if target_id else None,
                "data": payload,
            }
        ).encode("utf-8")
        headers = {"Content-Type": "application/json"}

    headers["X-StreamKeeper-Event"] = event_type
    headers["X-StreamKeeper-Signature"] = _sign(signing_secret, body)
    return provider, body, headers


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
                log.warning("notify.blocked_unsafe_url", url=_redacted_webhook_url(hook.url))
                continue
            try:
                signing_secret = decrypt_db_secret(hook.secret) or ""
            except ValueError as exc:
                log.warning("notify.secret_decrypt_failed", url=_redacted_webhook_url(hook.url), err=str(exc))
                continue
            _provider, wire_body, headers = build_webhook_request(
                hook.url, event_type, target_id, payload, signing_secret
            )
            for attempt in range(3):
                if attempt > 0 and not await asyncio.to_thread(_is_safe_url, hook.url):
                    log.warning("notify.blocked_unsafe_url_on_retry", url=_redacted_webhook_url(hook.url))
                    break
                try:
                    if hasattr(client, "stream"):
                        async with client.stream(
                            "POST", hook.url, content=wire_body, headers=headers
                        ) as resp:
                            status_code = getattr(resp, "status_code", None)
                    else:
                        resp = await client.post(hook.url, content=wire_body, headers=headers)
                        status_code = getattr(resp, "status_code", None)
                    if isinstance(status_code, int) and status_code in (429, 500, 502, 503, 504) and attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    break
                except httpx.TransportError as exc:
                    if attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    log.warning("notify.failed", url=_redacted_webhook_url(hook.url), err=str(exc))
                except Exception as exc:  # noqa: BLE001
                    log.warning("notify.failed", url=_redacted_webhook_url(hook.url), err=str(exc))
                    break

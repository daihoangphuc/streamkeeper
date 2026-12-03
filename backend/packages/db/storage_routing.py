"""Helper to resolve and pin immutable BYOS storage credentials per RecordingSession."""
from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.security import decrypt_db_secret, encrypt_db_secret
from packages.db.models import RecordingSession, User, UserTarget

log = get_logger("db.storage_routing")


def _safe_decrypt_token(raw_token: str | None, *, context_id: str) -> tuple[str | None, bool]:
    """Return `(plaintext_or_none, ok)`. Never fall back to None silently when decryption fails."""
    if not raw_token or not str(raw_token).strip():
        return None, True
    try:
        dec = decrypt_db_secret(raw_token)
        return (dec.strip() if dec and str(dec).strip() else None), True
    except ValueError as exc:
        log.warning(
            "storage_routing.bot_token_decrypt_failed",
            session_id=context_id,
            err=str(exc),
        )
        return None, False


async def resolve_initial_session_storage_credentials(
    db: AsyncSession,
    target_id: uuid.UUID,
    *,
    context_id: str = "",
) -> tuple[str | None, str | None]:
    """Compute initial `(chat_id, bot_token)` from currently entitled/active watchers of `target_id`.

    Shared multi-tenant targets default to the shared System Telegram pool unless
    every watcher explicitly shares the exact same custom chat AND bot token.
    """
    watchers = (
        await db.execute(
            select(User.id, User.telegram_chat_id, User.telegram_bot_token, UserTarget.status)
            .join(UserTarget, UserTarget.user_id == User.id)
            .where(UserTarget.target_id == target_id)
            .order_by(
                User.auth_subject.isnot(None).desc(),
                UserTarget.added_at.desc(),
            )
        )
    ).all()
    if not watchers:
        return None, None

    if len(watchers) > 1:
        active_watchers = [w for w in watchers if (w[3] or "active") == "active"]
        pool = active_watchers or watchers
        if len(watchers) > 1:
            normalized_pairs: set[tuple[str, str]] = set()
            for _, raw_chat, raw_tok, _ in watchers:
                c_val = raw_chat.strip() if raw_chat and str(raw_chat).strip() else ""
                dec_tok, dec_ok = _safe_decrypt_token(raw_tok, context_id=context_id)
                if not dec_ok:
                    return None, None
                normalized_pairs.add((c_val, dec_tok or ""))
            if len(normalized_pairs) != 1 or any(c == "" for c, _ in normalized_pairs):
                return None, None
        selected = pool[0]
    else:
        selected = watchers[0]

    raw_chat, raw_bot_token = selected[1], selected[2]
    chat_id = raw_chat.strip() if raw_chat and str(raw_chat).strip() else None
    if not chat_id:
        return None, None
    bot_token, dec_ok = _safe_decrypt_token(raw_bot_token, context_id=context_id)
    if not dec_ok:
        return chat_id, None
    return chat_id, bot_token


async def pin_session_storage_routing(
    db: AsyncSession,
    rec_session: RecordingSession,
) -> tuple[str | None, str | None]:
    """Snapshot routing onto `rec_session` once so mid-stream watcher changes never split-brain."""
    mode = getattr(rec_session, "storage_mode", None)
    context_id = str(getattr(rec_session, "id", ""))
    if mode == "system":
        return None, None
    if mode == "byos":
        bot_token, dec_ok = _safe_decrypt_token(
            getattr(rec_session, "storage_bot_token", None), context_id=context_id
        )
        raw_chat = getattr(rec_session, "storage_chat_id", None)
        chat = raw_chat.strip() if raw_chat else None
        return (chat, bot_token if dec_ok else None) if chat else (None, None)

    chat_id, bot_token = await resolve_initial_session_storage_credentials(
        db, rec_session.target_id, context_id=str(rec_session.id)
    )
    rec_session.storage_mode = "byos" if chat_id else "system"
    rec_session.storage_chat_id = chat_id
    rec_session.storage_bot_token = encrypt_db_secret(bot_token) if (chat_id and bot_token) else None
    db.add(rec_session)
    return chat_id, bot_token


async def get_session_storage_credentials(
    db: AsyncSession,
    session_id: uuid.UUID,
) -> tuple[str | None, str | None]:
    """Resolve immutable Telegram `(chat_id, bot_token)` for `session_id`."""
    rec_sess = await db.get(RecordingSession, session_id)
    if rec_sess is None:
        return None, None

    if rec_sess.storage_mode == "system":
        return None, None
    if rec_sess.storage_mode == "byos":
        bot_token, dec_ok = _safe_decrypt_token(
            rec_sess.storage_bot_token, context_id=str(session_id)
        )
        chat = rec_sess.storage_chat_id.strip() if rec_sess.storage_chat_id else None
        return (chat, bot_token if dec_ok else None) if chat else (None, None)

    # Legacy pre-snapshot session (storage_mode IS NULL): derive from current watchers.
    return await resolve_initial_session_storage_credentials(
        db, rec_sess.target_id, context_id=str(session_id)
    )

"""Helper to resolve storage credentials (chat_id, bot_token) for sessions based on target ownership."""
from __future__ import annotations

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.security import decrypt_db_secret
from packages.db.models import RecordingSession, User, UserTarget

log = get_logger("db.storage_routing")


async def get_session_storage_credentials(
    db: AsyncSession,
    session_id: uuid.UUID,
) -> tuple[str | None, str | None]:
    """Resolves custom telegram (chat_id, bot_token) for the user owning the session's target.

    Returns (telegram_chat_id, telegram_bot_token) or (None, None) if not configured.
    """
    stmt = (
        select(User.telegram_chat_id, User.telegram_bot_token)
        .join(UserTarget, UserTarget.user_id == User.id)
        .join(RecordingSession, RecordingSession.target_id == UserTarget.target_id)
        .where(
            RecordingSession.id == session_id,
            User.telegram_chat_id.isnot(None),
        )
        .order_by(
            User.auth_subject.isnot(None).desc(),
            UserTarget.added_at.desc(),
        )
    )
    res = (await db.execute(stmt)).first()
    if not res:
        return None, None
    chat_id, raw_bot_token = res[0], res[1]
    bot_token: str | None = None
    if raw_bot_token:
        try:
            bot_token = decrypt_db_secret(raw_bot_token)
        except ValueError as exc:
            log.warning(
                "storage_routing.bot_token_decrypt_failed",
                session_id=str(session_id),
                err=str(exc),
            )
    return (
        chat_id.strip() if chat_id and str(chat_id).strip() else None,
        bot_token.strip() if bot_token and str(bot_token).strip() else None,
    )

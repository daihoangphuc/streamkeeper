"""API-key authentication (spec FR12). Keys are stored only as SHA-256 hashes."""
from __future__ import annotations

import hashlib
import secrets

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.i18n import t
from packages.db.models import User
from packages.db.session import get_session


def hash_api_key(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_api_key() -> str:
    return "sk_" + secrets.token_urlsafe(32)


async def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    session: AsyncSession = Depends(get_session),
) -> User:
    lang = getattr(request.state, "lang", "en")
    if not authorization:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    raw = parts[1].strip()
    result = await session.execute(select(User).where(User.api_key_hash == hash_api_key(raw)))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))
    return user


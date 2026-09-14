"""Authentication layer: Dual-Auth supporting Auth0 OIDC JWT & API-keys."""
from __future__ import annotations

import hashlib
import secrets
from collections.abc import Callable

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth0 import check_user_permission, get_or_sync_auth0_user, verify_auth0_jwt
from packages.core.i18n import t
from packages.core.settings import get_settings
from packages.db.models import User
from packages.db.session import get_session


def hash_api_key(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_api_key() -> str:
    return "sk_" + secrets.token_urlsafe(32)


def is_jwt_token(raw: str) -> bool:
    """Check if token matches JWT structure (header.payload.signature)."""
    parts = raw.split(".")
    return len(parts) == 3 and all(len(p) > 0 for p in parts)


async def authenticate_credential(
    session: AsyncSession,
    raw: str,
    id_token: str | None = None,
    hint_email: str | None = None,
) -> tuple[User, str]:
    """Authenticate credential (either Auth0 JWT or legacy API key).
    Returns (user, auth_type).
    """
    settings = get_settings()
    from apps.api.auth0 import _TEST_JWKS_OVERRIDE

    # 1. Dual-Auth: Nếu token có cấu trúc JWT và Auth0 được cấu hình (hoặc test override đang bật)
    if is_jwt_token(raw) and (settings.auth0_domain.strip() or _TEST_JWKS_OVERRIDE is not None):
        try:
            payload = await verify_auth0_jwt(raw)
            user = await get_or_sync_auth0_user(
                session,
                payload,
                raw_token=raw,
                id_token=id_token,
                hint_email=hint_email,
            )
            return user, "auth0_jwt"
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(status_code=401, detail=f"Token verification failed: {exc}")

    # 2. Dual-Auth: Fallback về API-Key Authentication
    result = await session.execute(select(User).where(User.api_key_hash == hash_api_key(raw)))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid API key")

    return user, "api_key"


async def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    x_auth0_id_token: str | None = Header(default=None, alias="X-Auth0-Id-Token"),
    x_auth0_user_email: str | None = Header(default=None, alias="X-Auth0-User-Email"),
    session: AsyncSession = Depends(get_session),
) -> User:
    lang = getattr(request.state, "lang", "en")
    if not authorization:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    raw = parts[1].strip()
    try:
        user, auth_type = await authenticate_credential(
            session,
            raw,
            id_token=x_auth0_id_token,
            hint_email=x_auth0_user_email,
        )
        request.state.auth_type = auth_type
        return user
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))


@property
def _admin_emails() -> set[str]:
    return get_settings().admin_emails_set


ADMIN_EMAILS = get_settings().admin_emails_set


def require_role(allowed_roles: list[str] | str) -> Callable:
    """FastAPI dependency to enforce User roles."""
    roles = [allowed_roles] if isinstance(allowed_roles, str) else allowed_roles

    async def _role_checker(user: User = Depends(get_current_user)) -> User:
        admin_emails = get_settings().admin_emails_set
        if (user.email and user.email.strip().lower() in admin_emails) or user.role == "owner" or user.role in roles:
            return user
        raise HTTPException(status_code=403, detail="Forbidden: insufficient role")
    return _role_checker


"""Authentication layer: Dual-Auth supporting Auth0 OIDC JWT & API-keys."""
from __future__ import annotations

import hashlib
import secrets
import threading
import time
from collections.abc import Callable
from uuid import UUID

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth0 import (
    get_or_sync_auth0_user,
    is_google_jwt,
    verify_auth0_jwt,
    verify_google_id_token,
)
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import User
from packages.db.session import get_session

log = get_logger("api.auth")


def hash_api_key(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def generate_api_key() -> str:
    return "sk_" + secrets.token_urlsafe(32)


# ---- API-key auth cache ----------------------------------------------------
# Key = SHA-256 digest of the raw key (never the raw key itself).
# Value = (monotonic expiry, immutable scalar snapshot of the User row).
# A snapshot is returned as a transient User: handlers that MUTATE a user must
# re-fetch it from the DB by id (see users.py::update_storage_settings). In-process
# revocations call invalidate_api_key_cache(); out-of-process changes (bootstrap
# CLI) become visible after at most api_key_cache_ttl_seconds.
_API_KEY_CACHE: dict[str, tuple[float, dict]] = {}
_OIDC_TOKEN_CACHE: dict[str, tuple[float, str, dict]] = {}
_API_KEY_CACHE_MAX = 1024
_API_KEY_CACHE_LOCK = threading.Lock()
_API_KEY_SNAPSHOT_FIELDS = (
    "id", "email", "name", "picture", "api_key_hash", "role",
    "plan_tier", "max_targets_override", "plan_expires_at",
    "is_suspended", "suspended_reason",
    "telegram_chat_id", "telegram_bot_token", "auth_subject",
)


def invalidate_api_key_cache(user_id: UUID | str | None = None) -> None:
    """Drop cached user snapshots (API-key & OIDC JWT), optionally only for one user."""
    target = str(user_id) if user_id is not None else None
    with _API_KEY_CACHE_LOCK:
        if target is None:
            _API_KEY_CACHE.clear()
            _OIDC_TOKEN_CACHE.clear()
            return
        for cache in (_API_KEY_CACHE, _OIDC_TOKEN_CACHE):
            stale = [key for key, item in cache.items() if str(item[-1].get("id")) == target]
            for key in stale:
                cache.pop(key, None)


def _prune_cache_locked(cache: dict, cutoff: float) -> None:
    if len(cache) <= _API_KEY_CACHE_MAX:
        return
    for old_key, item in list(cache.items()):
        if item[0] <= cutoff:
            cache.pop(old_key, None)
    while len(cache) > _API_KEY_CACHE_MAX:
        cache.pop(next(iter(cache)))


def _api_key_cache_get(key_hash: str) -> User | None:
    now = time.monotonic()
    with _API_KEY_CACHE_LOCK:
        entry = _API_KEY_CACHE.get(key_hash)
        if entry is None:
            return None
        expires_at, snapshot = entry
        if expires_at <= now:
            _API_KEY_CACHE.pop(key_hash, None)
            return None
    return User(**snapshot)


def _api_key_cache_put(key_hash: str, user: User) -> None:
    ttl = float(get_settings().api_key_cache_ttl_seconds)
    if ttl <= 0:
        return
    snapshot = {field: getattr(user, field, None) for field in _API_KEY_SNAPSHOT_FIELDS}
    now = time.monotonic()
    with _API_KEY_CACHE_LOCK:
        _API_KEY_CACHE[key_hash] = (now + ttl, snapshot)
        _prune_cache_locked(_API_KEY_CACHE, now)


def _oidc_cache_get(token_hash: str) -> tuple[User, str] | None:
    now = time.monotonic()
    with _API_KEY_CACHE_LOCK:
        entry = _OIDC_TOKEN_CACHE.get(token_hash)
        if entry is None:
            return None
        expires_at, auth_type, snapshot = entry
        if expires_at <= now:
            _OIDC_TOKEN_CACHE.pop(token_hash, None)
            return None
    return User(**snapshot), auth_type


def _oidc_cache_put(
    token_hash: str,
    user: User,
    auth_type: str,
    token_exp: float | int | None = None,
) -> None:
    ttl = float(get_settings().api_key_cache_ttl_seconds)
    if isinstance(token_exp, (int, float)):
        ttl = min(ttl, max(0.0, float(token_exp) - time.time()))
    if ttl <= 0:
        return
    snapshot = {field: getattr(user, field, None) for field in _API_KEY_SNAPSHOT_FIELDS}
    now = time.monotonic()
    with _API_KEY_CACHE_LOCK:
        _OIDC_TOKEN_CACHE[token_hash] = (now + ttl, auth_type, snapshot)
        _prune_cache_locked(_OIDC_TOKEN_CACHE, now)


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

    # 1. Dual-Auth: Google OIDC ID Token (direct) hoặc Auth0 JWT (legacy fallback)
    if is_jwt_token(raw):
        oidc_hash = hash_api_key(f"{raw}:{id_token or ''}") if _TEST_JWKS_OVERRIDE is None else None
        if oidc_hash is not None:
            cached_oidc = _oidc_cache_get(oidc_hash)
            if cached_oidc is not None:
                return cached_oidc

        if (settings.google_client_id.strip() or _TEST_JWKS_OVERRIDE is not None) and is_google_jwt(raw):
            try:
                payload = await verify_google_id_token(raw)
                user = await get_or_sync_auth0_user(
                    session,
                    payload,
                    hint_email=hint_email,
                )
                if oidc_hash is not None:
                    _oidc_cache_put(oidc_hash, user, "google_oidc", payload.get("exp"))
                return user, "google_oidc"
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("auth.google_token_error", error=str(exc))
                raise HTTPException(status_code=401, detail="Google token verification failed")

        if settings.auth0_domain.strip() or _TEST_JWKS_OVERRIDE is not None:
            try:
                payload = await verify_auth0_jwt(raw)
                user = await get_or_sync_auth0_user(
                    session,
                    payload,
                    raw_token=raw,
                    id_token=id_token,
                    hint_email=hint_email,
                )
                if oidc_hash is not None:
                    _oidc_cache_put(oidc_hash, user, "auth0_jwt", payload.get("exp"))
                return user, "auth0_jwt"
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("auth.oidc_token_error", error=str(exc))
                raise HTTPException(status_code=401, detail="Token verification failed")

    # 2. Dual-Auth: Fallback về API-Key Authentication
    key_hash = hash_api_key(raw)
    cached = _api_key_cache_get(key_hash)
    if cached is not None:
        return cached, "api_key"

    result = await session.execute(select(User).where(User.api_key_hash == key_hash))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid API key")

    _api_key_cache_put(key_hash, user)
    # Return a snapshot too, so cached and uncached calls have identical semantics
    # (in particular: no session-bound instance that mutation handlers could rely on).
    return User(**{field: getattr(user, field, None) for field in _API_KEY_SNAPSHOT_FIELDS}), "api_key"


def is_configured_super_admin(user: User) -> bool:
    """Return True if user's email is explicitly listed in ADMIN_EMAILS."""
    email = (getattr(user, "email", None) or "").strip().lower()
    return bool(email and email in get_settings().admin_emails_set)


def is_owner_privileged(user: User) -> bool:
    """Return True if user holds the owner role or is listed in ADMIN_EMAILS."""
    role = (getattr(user, "role", None) or "").strip().lower()
    return role == "owner" or is_configured_super_admin(user)


def is_admin_user(user: User) -> bool:
    """Return True if user holds the owner/admin role or is listed in ADMIN_EMAILS."""
    role = (getattr(user, "role", None) or "").strip().lower()
    if role in ("owner", "admin"):
        return True
    return is_configured_super_admin(user)


def ensure_not_suspended(user: User, lang: str = "en") -> User:
    """Reject actions for suspended accounts while never locking out ADMIN_EMAILS owners."""
    if bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user):
        reason = (getattr(user, "suspended_reason", None) or "").strip()
        base_msg = (
            "Tài khoản của bạn đã bị tạm ngưng do vi phạm điều khoản sử dụng."
            if lang == "vi"
            else "Your account has been suspended due to a policy violation."
        )
        detail = f"{base_msg} ({reason})" if reason else base_msg
        raise HTTPException(status_code=403, detail=detail)
    return user


def ensure_writer(user: User) -> User:
    """Reject mutations from suspended or read-only viewer accounts."""
    ensure_not_suspended(user)
    role = (getattr(user, "role", None) or "").strip().lower()
    if role == "viewer" and not is_admin_user(user):
        raise HTTPException(status_code=403, detail="Forbidden: read-only viewer role")
    return user


async def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    x_auth0_id_token: str | None = Header(default=None, alias="X-Auth0-Id-Token"),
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
        )
        request.state.auth_type = auth_type
        return user
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))


def require_role(allowed_roles: list[str] | str) -> Callable:
    """FastAPI dependency to enforce User roles and active (non-suspended) status."""
    roles = [allowed_roles] if isinstance(allowed_roles, str) else allowed_roles

    async def _role_checker(user: User = Depends(get_current_user)) -> User:
        ensure_not_suspended(user)
        email = (user.email or "").strip().lower()
        if (
            (email and email in get_settings().admin_emails_set)
            or user.role == "owner"
            or user.role in roles
        ):
            return user
        raise HTTPException(status_code=403, detail="Forbidden: insufficient role")
    return _role_checker


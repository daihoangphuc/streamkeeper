"""Authentication layer: Dual-Auth supporting Google OIDC JWT & API keys."""
from __future__ import annotations

import hashlib
import hmac
import secrets
import threading
import time
from collections.abc import Callable
from uuid import UUID

from fastapi import Depends, Header, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.oidc import (
    get_or_sync_oidc_user,
    is_google_jwt,
    verify_google_id_token,
)
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import User
from packages.db.session import get_session, is_pool_timeout_error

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
    "privacy_consent_at", "privacy_policy_version", "created_at",
    "telegram_chat_id", "telegram_bot_token", "auth_subject",
)


def invalidate_api_key_cache(
    user_id: UUID | str | None = None,
    *,
    auth_subject: str | None = None,
    email: str | None = None,
) -> None:
    """Drop cached user snapshots (API-key & OIDC JWT), optionally scoped to one user."""
    target = str(user_id) if user_id is not None else None
    norm_sub = auth_subject.strip() if isinstance(auth_subject, str) and auth_subject.strip() else None
    norm_email = email.strip().lower() if isinstance(email, str) and email.strip() else None
    with _API_KEY_CACHE_LOCK:
        if target is None and norm_sub is None and norm_email is None:
            _API_KEY_CACHE.clear()
            _OIDC_TOKEN_CACHE.clear()
            return
        for cache in (_API_KEY_CACHE, _OIDC_TOKEN_CACHE):
            stale = []
            for key, item in cache.items():
                snap = item[-1]
                if (
                    (target is not None and str(snap.get("id")) == target)
                    or (norm_sub is not None and snap.get("auth_subject") == norm_sub)
                    or (
                        norm_email is not None
                        and str(snap.get("email") or "").strip().lower() == norm_email
                    )
                ):
                    stale.append(key)
            for key in stale:
                cache.pop(key, None)


def verify_session_meta_header(raw_header: str | None, secret: str) -> int | None:
    """Verify HMAC-signed `X-SK-Session-Meta: <created_at>.<hex_sig>` from Cloudflare Worker."""
    if not raw_header or not secret:
        return None
    raw = raw_header.strip()
    dot = raw.find(".")
    if dot <= 0:
        return None
    ts_str = raw[:dot]
    sig = raw[dot + 1 :].lower()
    if not ts_str.isdigit() or len(sig) != 64:
        return None
    created_at = int(ts_str)
    if created_at <= 0:
        return None
    expected = hmac.new(
        secret.encode("utf-8"),
        f"sk-sess-meta:{created_at}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(sig, expected):
        return None
    return created_at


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
    hint_email: str | None = None,
    session_created_at: int | None = None,
) -> tuple[User, str]:
    """Authenticate credential (either Google OIDC ID token or API key).
    Returns (user, auth_type).
    """
    settings = get_settings()
    from apps.api.oidc import _TEST_JWKS_OVERRIDE

    # 1. Dual-Auth: Google OIDC ID Token (direct)
    if is_jwt_token(raw):
        oidc_hash = hash_api_key(raw) if _TEST_JWKS_OVERRIDE is None else None
        if oidc_hash is not None:
            cached_oidc = _oidc_cache_get(oidc_hash)
            if cached_oidc is not None:
                return cached_oidc

        if (settings.google_client_id.strip() or _TEST_JWKS_OVERRIDE is not None) and is_google_jwt(raw):
            try:
                payload = await verify_google_id_token(raw)
                user = await get_or_sync_oidc_user(
                    session,
                    payload,
                    hint_email=hint_email,
                    session_created_at=session_created_at,
                )
                if oidc_hash is not None:
                    _oidc_cache_put(oidc_hash, user, "google_oidc", payload.get("exp"))
                return user, "google_oidc"
            except HTTPException:
                raise
            except Exception as exc:
                log.warning("auth.google_token_error", error=str(exc))
                raise HTTPException(status_code=401, detail="Google token verification failed")

    # 2. Dual-Auth: Fallback về API-Key Authentication
    key_hash = hash_api_key(raw)
    cached = _api_key_cache_get(key_hash)
    if cached is not None:
        return cached, "api_key"

    result = await session.execute(select(User).where(User.api_key_hash == key_hash))
    user = result.scalar_one_or_none()
    if user is None:
        raise HTTPException(
            status_code=401,
            detail="Unauthorized: Invalid API key",
            headers={"X-SK-Clear-Session": "1"},
        )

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
    _ = lang
    if bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user):
        reason = (getattr(user, "suspended_reason", None) or "").strip()
        base_msg = "Your account has been suspended due to a policy violation."
        detail = f"{base_msg} ({reason})" if reason else base_msg
        raise HTTPException(status_code=403, detail=detail, headers={"X-SK-Account-Suspended": "1"})
    return user


def ensure_writer(user: User) -> User:
    """Reject mutations from suspended or read-only viewer accounts."""
    ensure_not_suspended(user)
    role = (getattr(user, "role", None) or "").strip().lower()
    if role == "viewer" and not is_admin_user(user):
        raise HTTPException(status_code=403, detail="Forbidden: read-only viewer role")
    return user


async def get_current_user_allow_suspended(
    request: Request,
    authorization: str | None = Header(default=None),
    session: AsyncSession = Depends(get_session),
) -> User:
    """Authenticate caller without rejecting suspended accounts (for `/users/me`)."""
    lang = getattr(request.state, "lang", "en")
    if not authorization:
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))

    raw = parts[1].strip()
    session_created_at = verify_session_meta_header(
        request.headers.get("x-sk-session-meta"),
        get_settings().secret_key,
    )
    try:
        user, auth_type = await authenticate_credential(
            session, raw, session_created_at=session_created_at
        )
        request.state.auth_type = auth_type
        # Release the SQLite QueuePool connection as soon as the user lookup is
        # done. Routes that stream media or wait on Telegram HTTP I/O otherwise
        # keep the FastAPI-cached session (and its pool slot) pinned for the
        # whole request, starving node heartbeat/claim-job on a 2+2 pool.
        # AsyncSession transparently starts a fresh transaction on the next query.
        await session.commit()
        return user
    except HTTPException:
        raise
    except Exception as exc:
        # Pool exhaustion is a transient 503 (global handler), not bad
        # credentials: masking it as 401 made clients drop sessions and
        # retry-storm the origin during the 2027-01-02 incident.
        if is_pool_timeout_error(exc):
            raise
        raise HTTPException(status_code=401, detail=t("error.unauthorized", lang))


async def get_current_user(
    request: Request,
    authorization: str | None = Header(default=None),
    session: AsyncSession = Depends(get_session),
) -> User:
    lang = getattr(request.state, "lang", "en")
    user = await get_current_user_allow_suspended(
        request=request, authorization=authorization, session=session
    )
    ensure_not_suspended(user, lang)
    return user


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


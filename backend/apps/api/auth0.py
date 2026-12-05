"""Auth0 OIDC / OAuth 2.0 Token Verification, JIT Provisioning, RBAC & Audit Logging."""
from __future__ import annotations

import asyncio
import re
import time
from typing import Any
from uuid import UUID

import httpx
import jwt
from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.plans import PLAN_FREE, PLAN_UNLIMITED, default_trial_expires_at
from packages.core.settings import get_settings
from packages.db.models import AuditLog, User, UserRecording, UserTarget

log = get_logger("auth0")

# Cache JWKS public keys: domain -> (keys_dict, last_fetched_timestamp)
_JWKS_CACHE: dict[str, tuple[dict[str, Any], float]] = {}
_JWKS_LAST_FORCE_REFRESH: dict[str, float] = {}
_RSA_KEY_CACHE: dict[tuple[str, str], Any] = {}
_JWKS_TTL_SECONDS = 86400.0  # 24 hours
_JWKS_FORCE_REFRESH_COOLDOWN_SECONDS = 60.0
_RSA_KEY_CACHE_MAX = 64
_jwks_lock = asyncio.Lock()

# Test override helper for unit tests (mock jwks)
_TEST_JWKS_OVERRIDE: dict[str, Any] | None = None
_channel_creation_in_progress: set[str] = set()
_channel_creation_cooldown: dict[str, float] = {}
_CHANNEL_CREATION_COOLDOWN_SECONDS = 3600.0
_CHANNEL_CREATION_COOLDOWN_MAX = 2048
_BG_TASKS: set[asyncio.Task[Any]] = set()


def set_test_jwks_override(jwks: dict[str, Any] | None) -> None:
    global _TEST_JWKS_OVERRIDE
    _TEST_JWKS_OVERRIDE = jwks


GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs"
GOOGLE_ISSUERS = ("https://accounts.google.com", "accounts.google.com")
_AUTH0_DOMAIN_RE = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


def _validate_auth0_domain(domain: str) -> str:
    clean = (domain or "").strip().rstrip("/")
    if not clean or not _AUTH0_DOMAIN_RE.fullmatch(clean):
        raise HTTPException(status_code=500, detail="Auth0 domain configuration is invalid")
    return clean


def _is_strict_email_verified(value: Any) -> bool:
    """Return True strictly when the OIDC `email_verified` claim is boolean `True`."""
    return type(value) is bool and value is True


async def _fetch_jwks_url(cache_key: str, url: str, *, force_refresh: bool = False) -> dict[str, Any]:
    if _TEST_JWKS_OVERRIDE is not None:
        return _TEST_JWKS_OVERRIDE

    now = time.monotonic()
    cached = _JWKS_CACHE.get(cache_key)
    can_force = force_refresh and (
        now - _JWKS_LAST_FORCE_REFRESH.get(cache_key, -_JWKS_FORCE_REFRESH_COOLDOWN_SECONDS)
        >= _JWKS_FORCE_REFRESH_COOLDOWN_SECONDS
    )
    if cached and (now - cached[1] < _JWKS_TTL_SECONDS) and not can_force:
        return cached[0]

    async with _jwks_lock:
        # Double-check inside lock
        now = time.monotonic()
        cached = _JWKS_CACHE.get(cache_key)
        can_force = force_refresh and (
            now - _JWKS_LAST_FORCE_REFRESH.get(cache_key, -_JWKS_FORCE_REFRESH_COOLDOWN_SECONDS)
            >= _JWKS_FORCE_REFRESH_COOLDOWN_SECONDS
        )
        if cached and (now - cached[1] < _JWKS_TTL_SECONDS) and not can_force:
            return cached[0]
        if can_force:
            _JWKS_LAST_FORCE_REFRESH[cache_key] = now

        last_exc: Exception | None = None
        async with httpx.AsyncClient(timeout=10.0) as client:
            for attempt in range(3):
                try:
                    resp = await client.get(url)
                    if resp.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    resp.raise_for_status()
                    data = resp.json()
                    _JWKS_CACHE[cache_key] = (data, time.monotonic())
                    for old_key in [k for k in _RSA_KEY_CACHE if k[0] == cache_key]:
                        _RSA_KEY_CACHE.pop(old_key, None)
                    return data
                except (httpx.TransportError, httpx.HTTPStatusError, ValueError) as exc:
                    last_exc = exc
                    if attempt < 2:
                        await asyncio.sleep(0.25 * (2**attempt))
                        continue
                    break
        log.error("oidc.jwks_fetch_failed", cache_key=cache_key, error=str(last_exc))
        raise HTTPException(status_code=503, detail="Unable to verify token (OIDC JWKS unavailable)")


async def _fetch_jwks(domain: str, *, force_refresh: bool = False) -> dict[str, Any]:
    if _TEST_JWKS_OVERRIDE is not None:
        return _TEST_JWKS_OVERRIDE
    safe_domain = _validate_auth0_domain(domain)
    return await _fetch_jwks_url(
        safe_domain,
        f"https://{safe_domain}/.well-known/jwks.json",
        force_refresh=force_refresh,
    )


def _get_rsa_public_key(cache_key: str, kid: str, jwk: dict[str, Any], error_prefix: str) -> Any:
    cache_lookup = (cache_key, kid)
    if _TEST_JWKS_OVERRIDE is None:
        cached = _RSA_KEY_CACHE.get(cache_lookup)
        if cached is not None:
            return cached
    try:
        public_key = jwt.algorithms.RSAAlgorithm.from_jwk(jwk)
    except Exception as exc:
        log.warning("oidc.invalid_public_key", cache_key=cache_key, kid=kid, error=str(exc))
        raise HTTPException(status_code=401, detail=error_prefix)
    if _TEST_JWKS_OVERRIDE is None:
        if len(_RSA_KEY_CACHE) >= _RSA_KEY_CACHE_MAX:
            _RSA_KEY_CACHE.clear()
        _RSA_KEY_CACHE[cache_lookup] = public_key
    return public_key


def is_google_jwt(token: str) -> bool:
    """Return True if an unverified JWT carries a Google OIDC issuer."""
    try:
        claims = jwt.decode(
            token,
            options={"verify_signature": False, "verify_exp": False, "verify_aud": False},
        )
    except jwt.PyJWTError:
        return False
    return claims.get("iss") in GOOGLE_ISSUERS


async def verify_google_id_token(token: str) -> dict[str, Any]:
    """Verify a Google OIDC RS256 ID token against Google's public JWKS."""
    settings = get_settings()
    expected_client_id = settings.google_client_id.strip()
    if not expected_client_id and _TEST_JWKS_OVERRIDE is None:
        raise HTTPException(status_code=500, detail="Google OAuth client_id is not configured")

    try:
        unverified_header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        log.debug("google_oidc.invalid_token_header", error=str(exc))
        raise HTTPException(status_code=401, detail="Invalid token header")

    kid = unverified_header.get("kid")
    if not kid:
        raise HTTPException(status_code=401, detail="Token header missing 'kid'")

    jwks = await _fetch_jwks_url("google_oidc", GOOGLE_JWKS_URL)
    matching_key = next((k for k in jwks.get("keys", []) if k.get("kid") == kid), None)
    if not matching_key and _TEST_JWKS_OVERRIDE is None:
        jwks = await _fetch_jwks_url("google_oidc", GOOGLE_JWKS_URL, force_refresh=True)
        matching_key = next((k for k in jwks.get("keys", []) if k.get("kid") == kid), None)
    if not matching_key:
        raise HTTPException(status_code=401, detail="Token signature key not found in Google JWKS")

    public_key = _get_rsa_public_key("google_oidc", kid, matching_key, "Invalid Google public key format")

    decode_kwargs: dict[str, Any] = {
        "algorithms": ["RS256"],
        "issuer": list(GOOGLE_ISSUERS),
        "options": {
            "verify_signature": True,
            "verify_exp": True,
            "verify_iss": True,
            "verify_aud": bool(expected_client_id),
        },
    }
    if expected_client_id:
        decode_kwargs["audience"] = expected_client_id

    try:
        payload = jwt.decode(token, public_key, **decode_kwargs)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Google token has expired")
    except jwt.InvalidAudienceError:
        raise HTTPException(status_code=401, detail="Invalid Google token audience")
    except jwt.InvalidIssuerError:
        raise HTTPException(status_code=401, detail="Invalid Google token issuer")
    except jwt.PyJWTError as exc:
        log.debug("google_oidc.verification_failed", error=str(exc))
        raise HTTPException(status_code=401, detail="Google token verification failed")

    raw_sub = str(payload.get("sub") or "").strip()
    if not raw_sub:
        raise HTTPException(status_code=401, detail="Google token missing 'sub' subject claim")
    if payload.get("email") and not _is_strict_email_verified(payload.get("email_verified")):
        raise HTTPException(status_code=401, detail="Google account email is not verified")
    if not raw_sub.startswith("google|"):
        payload["sub"] = f"google|{raw_sub}"
    return payload


async def _decode_and_verify_rs256(
    token: str,
    *,
    expected_audience: str | None,
    verify_aud: bool,
) -> dict[str, Any]:
    settings = get_settings()
    domain = settings.auth0_domain.strip().rstrip("/")
    if not domain and _TEST_JWKS_OVERRIDE is None:
        raise HTTPException(status_code=500, detail="Auth0 domain is not configured")
    if domain:
        domain = _validate_auth0_domain(domain)

    try:
        unverified_header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        log.debug("auth0.invalid_token_header", error=str(exc))
        raise HTTPException(status_code=401, detail="Invalid token header")

    kid = unverified_header.get("kid")
    if not kid:
        raise HTTPException(status_code=401, detail="Token header missing 'kid'")

    jwks = await _fetch_jwks(domain)
    keys = jwks.get("keys", [])
    matching_key = next((k for k in keys if k.get("kid") == kid), None)
    if not matching_key and _TEST_JWKS_OVERRIDE is None:
        jwks = await _fetch_jwks(domain, force_refresh=True)
        keys = jwks.get("keys", [])
        matching_key = next((k for k in keys if k.get("kid") == kid), None)
    if not matching_key:
        raise HTTPException(status_code=401, detail="Token signature key not found in JWKS")

    public_key = _get_rsa_public_key(domain, kid, matching_key, "Invalid public key format")

    expected_issuer = settings.auth0_issuer.strip() or (f"https://{domain}/" if domain else "")
    decode_kwargs: dict[str, Any] = {
        "algorithms": settings.auth0_algorithms or ["RS256"],
        "options": {
            "verify_signature": True,
            "verify_exp": True,
            "verify_iss": bool(expected_issuer),
            "verify_aud": verify_aud and bool(expected_audience),
        },
    }
    if expected_issuer:
        decode_kwargs["issuer"] = expected_issuer
    if verify_aud and expected_audience:
        decode_kwargs["audience"] = expected_audience

    try:
        return jwt.decode(token, public_key, **decode_kwargs)
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token has expired")
    except jwt.InvalidAudienceError:
        raise HTTPException(status_code=401, detail="Invalid token audience")
    except jwt.InvalidIssuerError:
        raise HTTPException(status_code=401, detail="Invalid token issuer")
    except jwt.PyJWTError as exc:
        log.debug("auth0.verification_failed", error=str(exc))
        raise HTTPException(status_code=401, detail="Token verification failed")


async def verify_auth0_jwt(token: str) -> dict[str, Any]:
    """Verify Auth0 RS256 access JWT against JWKS, issuer, audience, and expiry."""
    settings = get_settings()
    expected_audience = settings.auth0_audience.strip() or None
    if settings.env == "production" and not expected_audience:
        raise HTTPException(status_code=500, detail="Auth0 audience is not configured")
    return await _decode_and_verify_rs256(
        token,
        expected_audience=expected_audience,
        verify_aud=bool(expected_audience),
    )


async def verify_auth0_id_token(id_token: str, expected_sub: str) -> dict[str, Any] | None:
    """Cryptographically verify an Auth0 ID token against JWKS, issuer, exp, and subject."""
    settings = get_settings()
    client_id = settings.auth0_client_id.strip() or None
    try:
        claims = await _decode_and_verify_rs256(
            id_token,
            expected_audience=client_id,
            verify_aud=bool(client_id),
        )
    except HTTPException as exc:
        log.warning("auth0.invalid_id_token", detail=exc.detail)
        return None
    if claims.get("sub") != expected_sub:
        log.warning("auth0.id_token_sub_mismatch", expected_sub=expected_sub)
        return None
    return claims


async def _fetch_userinfo(domain: str, raw_token: str) -> dict[str, Any] | None:
    safe_domain = _validate_auth0_domain(domain)
    url = f"https://{safe_domain}/userinfo"
    async with httpx.AsyncClient(timeout=5.0) as client:
        for attempt in range(3):
            try:
                resp = await client.get(url, headers={"Authorization": f"Bearer {raw_token}"})
                if resp.status_code == 200:
                    return resp.json()
                if resp.status_code in (429, 500, 502, 503, 504) and attempt < 2:
                    await asyncio.sleep(0.25 * (2**attempt))
                    continue
                return None
            except httpx.TransportError as exc:
                if attempt < 2:
                    await asyncio.sleep(0.25 * (2**attempt))
                    continue
                log.warning("auth0.fetch_userinfo_failed", error=str(exc))
                return None
    return None


async def get_or_sync_auth0_user(
    session: AsyncSession,
    payload: dict[str, Any],
    raw_token: str | None = None,
    id_token: str | None = None,
    hint_email: str | None = None,
) -> User:
    """Just-In-Time (JIT) provisioning / synchronization of Auth0 user in local database."""
    sub = payload.get("sub")
    if not sub:
        raise HTTPException(status_code=401, detail="Token missing 'sub' subject claim")

    settings = get_settings()
    claim_ns = settings.auth0_claim_namespace.rstrip("/")

    # Extract profile claims only from cryptographically verified sources.
    email = (
        payload.get("email")
        or (payload.get(f"{claim_ns}/email") if claim_ns else None)
        or payload.get("https://streamkeeper/email")
    )
    email_verified = _is_strict_email_verified(payload.get("email_verified")) if email else False
    name = (
        payload.get("name")
        or payload.get("nickname")
        or (payload.get(f"{claim_ns}/name") if claim_ns else None)
        or payload.get("https://streamkeeper/name")
    )
    picture = (
        payload.get("picture")
        or (payload.get(f"{claim_ns}/picture") if claim_ns else None)
        or payload.get("https://streamkeeper/picture")
    )

    # Verify id_token RS256 signature via JWKS instead of decoding unverified claims.
    if (not email or not name or not picture) and id_token:
        id_payload = await verify_auth0_id_token(id_token, sub)
        if id_payload:
            if not email and id_payload.get("email"):
                email = id_payload.get("email")
                email_verified = _is_strict_email_verified(id_payload.get("email_verified"))
            if not name:
                name = id_payload.get("name") or id_payload.get("nickname")
            if not picture:
                picture = id_payload.get("picture")

    # Fall back to Auth0 /userinfo endpoint (bound to the verified access token).
    if not email and raw_token:
        domain = settings.auth0_domain.strip().rstrip("/")
        if domain and _TEST_JWKS_OVERRIDE is None:
            uinfo = await _fetch_userinfo(domain, raw_token)
            if uinfo:
                u_email = uinfo.get("email")
                if u_email:
                    email = u_email
                    email_verified = _is_strict_email_verified(uinfo.get("email_verified"))
                if not name:
                    name = uinfo.get("name") or uinfo.get("nickname")
                if not picture:
                    picture = uinfo.get("picture")

    if isinstance(email, str):
        email = email.strip().lower()
    if hint_email and hint_email.strip().lower() != (email or ""):
        log.warning("auth0.hint_email_ignored", sub=sub)

    # 1. Look up by auth_subject (highest confidence)
    stmt = select(User).where(User.auth_subject == sub)
    user = (await session.execute(stmt)).scalar_one_or_none()

    # 2. Link by email ONLY when the email claim is verified
    if user is None and email and email_verified:
        stmt_email = select(User).where(User.email == email, User.auth_subject.is_(None))
        user = (await session.execute(stmt_email)).scalar_one_or_none()
        if user is not None:
            user.auth_subject = sub
            if name and not user.name:
                user.name = name
            if picture and not user.picture:
                user.picture = picture
            session.add(user)
            await session.commit()
            await session.refresh(user)

    # 3. JIT Provision new user if completely absent
    admin_emails = settings.admin_emails_set
    trusted_email = email if (email and email_verified) else None
    user_email = trusted_email or f"{sub.replace('|', '_')}@auth0.user"
    is_admin = bool(trusted_email and trusted_email in admin_emails)
    initial_role = "owner" if is_admin else "member"

    if user is None:
        user = User(
            auth_subject=sub,
            email=user_email,
            name=name,
            picture=picture,
            role=initial_role,
            plan_tier=PLAN_UNLIMITED if is_admin else PLAN_FREE,
            plan_expires_at=None if is_admin else default_trial_expires_at(),
            api_key_hash=None,
        )
        session.add(user)
        await session.commit()
        await session.refresh(user)
        log.info("auth0.user_provisioned", sub=sub, email=user_email, role=initial_role)
    else:
        updated = False
        if trusted_email and user.email != trusted_email and "@auth0.user" in user.email:
            # Merge only an unlinked placeholder account (auth_subject IS NULL) to prevent takeover.
            old_user = (
                await session.execute(
                    select(User).where(
                        User.email == trusted_email,
                        User.id != user.id,
                        User.auth_subject.is_(None),
                    )
                )
            ).scalar_one_or_none()
            if old_user is not None:
                existing_target_ids = set(
                    (
                        await session.execute(
                            select(UserTarget.target_id).where(UserTarget.user_id == user.id)
                        )
                    ).scalars().all()
                )
                old_targets = (
                    await session.execute(
                        select(UserTarget).where(UserTarget.user_id == old_user.id)
                    )
                ).scalars().all()
                for ut in old_targets:
                    if ut.target_id not in existing_target_ids:
                        existing_target_ids.add(ut.target_id)
                        session.add(
                            UserTarget(
                                user_id=user.id,
                                target_id=ut.target_id,
                                status=ut.status,
                                quality_pref=ut.quality_pref,
                                check_interval_seconds=ut.check_interval_seconds,
                            )
                        )
                existing_rec_ids = set(
                    (
                        await session.execute(
                            select(UserRecording.recording_file_id).where(
                                UserRecording.user_id == user.id
                            )
                        )
                    ).scalars().all()
                )
                old_recs = (
                    await session.execute(
                        select(UserRecording).where(UserRecording.user_id == old_user.id)
                    )
                ).scalars().all()
                for ur in old_recs:
                    if ur.recording_file_id not in existing_rec_ids:
                        existing_rec_ids.add(ur.recording_file_id)
                        session.add(
                            UserRecording(
                                user_id=user.id,
                                recording_file_id=ur.recording_file_id,
                            )
                        )

                await session.execute(delete(UserTarget).where(UserTarget.user_id == old_user.id))
                await session.execute(delete(UserRecording).where(UserRecording.user_id == old_user.id))
                await session.delete(old_user)
                await session.flush()

            user.email = trusted_email
            updated = True

        # Check conflict safeguard before checking admin promotion
        current_email_norm = (user.email or "").strip().lower()
        can_promote = bool(
            "@auth0.user" not in current_email_norm
            and current_email_norm in admin_emails
            and (trusted_email is None or current_email_norm == trusted_email)
        )
        if can_promote and user.role != "owner":
            user.role = "owner"
            if user.plan_tier in (None, PLAN_FREE):
                user.plan_tier = PLAN_UNLIMITED
                user.plan_expires_at = None
            updated = True
        if name and user.name != name:
            user.name = name
            updated = True
        if picture and user.picture != picture:
            user.picture = picture
            updated = True
        if updated:
            session.add(user)
            await session.commit()
            await session.refresh(user)

    # 4. Auto-create Telegram channel for non-admin user in background task (with cooldown)
    from apps.api.auth import is_admin_user

    user_key = str(user.id)
    now_mono = time.monotonic()
    last_attempt = _channel_creation_cooldown.get(user_key, -_CHANNEL_CREATION_COOLDOWN_SECONDS)
    if (
        not user.telegram_chat_id
        and user.email
        and not is_admin_user(user)
        and bool(getattr(settings, "telegram_api_id", None) and getattr(settings, "telegram_api_hash", None))
        and user_key not in _channel_creation_in_progress
        and (now_mono - last_attempt >= _CHANNEL_CREATION_COOLDOWN_SECONDS)
    ):
        if len(_channel_creation_cooldown) >= _CHANNEL_CREATION_COOLDOWN_MAX:
            expired = [
                k for k, ts in _channel_creation_cooldown.items()
                if now_mono - ts >= _CHANNEL_CREATION_COOLDOWN_SECONDS
            ]
            for k in expired:
                _channel_creation_cooldown.pop(k, None)
            while len(_channel_creation_cooldown) >= _CHANNEL_CREATION_COOLDOWN_MAX:
                _channel_creation_cooldown.pop(next(iter(_channel_creation_cooldown)), None)
        _channel_creation_cooldown[user_key] = now_mono
        _channel_creation_in_progress.add(user_key)
        target_uid = user.id
        target_email = user.email

        async def _bg_create_channel(target_user_id: UUID, target_mail: str, lock_key: str) -> None:
            try:
                from packages.db.session import session_scope
                from packages.telegram.userbot import auto_create_channel_for_user

                async with session_scope() as check_session:
                    target_u = await check_session.get(User, target_user_id)
                    if not target_u or target_u.telegram_chat_id:
                        return

                chan_res = await auto_create_channel_for_user(target_mail)
                if chan_res.get("status") == "ok" and chan_res.get("chat_id"):
                    async with session_scope() as bg_session:
                        target_u = await bg_session.get(User, target_user_id)
                        if target_u and not target_u.telegram_chat_id:
                            target_u.telegram_chat_id = chan_res["chat_id"]
                            await bg_session.commit()
                            log.info("auth0.auto_channel_created_bg", email=target_mail, chat_id=chan_res["chat_id"])
            except Exception as exc:
                log.warning("auth0.auto_channel_bg_failed", email=target_mail, error=str(exc))
            finally:
                _channel_creation_in_progress.discard(lock_key)

        bg_task = asyncio.create_task(_bg_create_channel(target_uid, target_email, user_key))
        _BG_TASKS.add(bg_task)
        bg_task.add_done_callback(_BG_TASKS.discard)

    return user


async def check_user_permission(
    session: AsyncSession | None,
    user: User,
    required_perm: str,
    token_payload: dict[str, Any] | None = None,
) -> bool:
    """Check if the user/token possesses the required permission.
    Owner/Admin users have full wild-card access.
    Also checks token scopes/permissions and DB RolePermission mappings.
    """
    from apps.api.auth import is_admin_user

    if is_admin_user(user):
        return True

    if token_payload:
        permissions = token_payload.get("permissions", [])
        if "admin:*" in permissions or required_perm in permissions:
            return True

        scopes = token_payload.get("scope", "").split()
        if "admin:*" in scopes or required_perm in scopes:
            return True

    if session and user.role:
        from packages.db.models import Permission, Role, RolePermission

        stmt = (
            select(Permission.code)
            .join(RolePermission, Permission.id == RolePermission.permission_id)
            .join(Role, Role.id == RolePermission.role_id)
            .where(Role.name == user.role)
        )
        res = await session.execute(stmt)
        role_perms = set(res.scalars().all())
        if "admin:*" in role_perms or required_perm in role_perms:
            return True

    return False


async def record_audit_log(
    session: AsyncSession,
    user_id: UUID | None,
    action: str,
    resource_type: str,
    resource_id: str | None = None,
    payload_json: dict[str, Any] | None = None,
    ip_address: str | None = None,
) -> AuditLog:
    """Record an immutable audit log entry."""
    entry = AuditLog(
        user_id=user_id,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        payload_json=payload_json,
        ip_address=ip_address,
    )
    session.add(entry)
    await session.flush()
    return entry

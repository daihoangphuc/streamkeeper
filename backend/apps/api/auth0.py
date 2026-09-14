"""Auth0 OIDC / OAuth 2.0 Token Verification, JIT Provisioning, RBAC & Audit Logging."""
from __future__ import annotations

import asyncio
import time
from typing import Any
from uuid import UUID

import httpx
import jwt
from fastapi import HTTPException, Request
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import AuditLog, Target, User, UserRecording, UserTarget

log = get_logger("auth0")

# Cache JWKS public keys: domain -> (keys_dict, last_fetched_timestamp)
_JWKS_CACHE: dict[str, tuple[dict[str, Any], float]] = {}
_JWKS_TTL_SECONDS = 86400.0  # 24 hours
_jwks_lock = asyncio.Lock()

# Test override helper for unit tests (mock jwks)
_TEST_JWKS_OVERRIDE: dict[str, Any] | None = None
_channel_creation_in_progress: set[str] = set()


def set_test_jwks_override(jwks: dict[str, Any] | None) -> None:
    global _TEST_JWKS_OVERRIDE
    _TEST_JWKS_OVERRIDE = jwks


async def _fetch_jwks(domain: str) -> dict[str, Any]:
    if _TEST_JWKS_OVERRIDE is not None:
        return _TEST_JWKS_OVERRIDE

    now = time.monotonic()
    cached = _JWKS_CACHE.get(domain)
    if cached and (now - cached[1] < _JWKS_TTL_SECONDS):
        return cached[0]

    async with _jwks_lock:
        # Double-check inside lock
        cached = _JWKS_CACHE.get(domain)
        if cached and (now - cached[1] < _JWKS_TTL_SECONDS):
            return cached[0]

        url = f"https://{domain}/.well-known/jwks.json"
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.get(url)
                resp.raise_for_status()
                data = resp.json()
                _JWKS_CACHE[domain] = (data, now)
                return data
        except Exception as exc:
            log.error("auth0.jwks_fetch_failed", domain=domain, error=str(exc))
            raise HTTPException(status_code=503, detail="Unable to verify token (Auth0 JWKS unavailable)")


async def verify_auth0_jwt(token: str) -> dict[str, Any]:
    """Verify Auth0 RS256 JWT against JWKS, issuer, audience, and expiry."""
    settings = get_settings()
    domain = settings.auth0_domain.strip().rstrip("/")
    if not domain and _TEST_JWKS_OVERRIDE is None:
        raise HTTPException(status_code=500, detail="Auth0 domain is not configured")

    try:
        unverified_header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail=f"Invalid token header: {exc}")

    kid = unverified_header.get("kid")
    if not kid:
        raise HTTPException(status_code=401, detail="Token header missing 'kid'")

    jwks = await _fetch_jwks(domain)
    keys = jwks.get("keys", [])
    matching_key = next((k for k in keys if k.get("kid") == kid), None)
    if not matching_key:
        raise HTTPException(status_code=401, detail="Token signature key not found in JWKS")

    try:
        public_key = jwt.algorithms.RSAAlgorithm.from_jwk(matching_key)
    except Exception as exc:
        raise HTTPException(status_code=401, detail=f"Invalid public key format: {exc}")

    expected_issuer = settings.auth0_issuer.strip() or f"https://{domain}/"
    expected_audience = settings.auth0_audience.strip() or None

    decode_kwargs: dict[str, Any] = {
        "algorithms": settings.auth0_algorithms or ["RS256"],
        "options": {
            "verify_signature": True,
            "verify_exp": True,
            "verify_iss": bool(expected_issuer),
            "verify_aud": bool(expected_audience),
        },
    }
    if expected_issuer:
        decode_kwargs["issuer"] = expected_issuer
    if expected_audience:
        decode_kwargs["audience"] = expected_audience

    try:
        payload = jwt.decode(token, public_key, **decode_kwargs)
        return payload
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Token has expired")
    except jwt.InvalidAudienceError:
        raise HTTPException(status_code=401, detail="Invalid token audience")
    except jwt.InvalidIssuerError:
        raise HTTPException(status_code=401, detail="Invalid token issuer")
    except jwt.PyJWTError as exc:
        raise HTTPException(status_code=401, detail=f"Token verification failed: {exc}")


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

    # Claim email might be in payload or custom namespace
    email = (
        payload.get("email")
        or payload.get("https://streamkeeper/email")
        or payload.get("https://streamkeeper.phucndh.site/email")
    )
    name = (
        payload.get("name")
        or payload.get("nickname")
        or payload.get("https://streamkeeper/name")
        or payload.get("https://streamkeeper.phucndh.site/name")
    )
    picture = (
        payload.get("picture")
        or payload.get("https://streamkeeper/picture")
        or payload.get("https://streamkeeper.phucndh.site/picture")
    )

    # If email missing, check id_token payload
    if not email and id_token:
        try:
            id_payload = jwt.decode(id_token, options={"verify_signature": False})
            if id_payload.get("sub") == sub or not sub:
                if not email and id_payload.get("email"):
                    email = id_payload.get("email")
                if not name:
                    name = id_payload.get("name") or id_payload.get("nickname")
                if not picture:
                    picture = id_payload.get("picture")
        except Exception:
            pass

    # If email still missing, check hint_email
    if not email and hint_email and "@" in hint_email:
        email = hint_email.strip().lower()

    # If email is not in the Access Token or ID Token, fetch userinfo from Auth0
    if not email and raw_token:
        settings = get_settings()
        domain = settings.auth0_domain.strip()
        if domain and _TEST_JWKS_OVERRIDE is None:
            try:
                async with httpx.AsyncClient(timeout=5.0) as client:
                    resp = await client.get(
                        f"https://{domain}/userinfo",
                        headers={"Authorization": f"Bearer {raw_token}"},
                    )
                    if resp.status_code == 200:
                        uinfo = resp.json()
                        email = uinfo.get("email")
                        if not name:
                            name = uinfo.get("name") or uinfo.get("nickname")
                        if not picture:
                            picture = uinfo.get("picture")
            except Exception as exc:
                log.warning("auth0.fetch_userinfo_failed", error=str(exc))

    # 1. Look up by auth_subject (highest confidence)
    stmt = select(User).where(User.auth_subject == sub)
    user = (await session.execute(stmt)).scalar_one_or_none()

    # 2. Look up by email if not found by sub (Account Linking)
    if user is None and email:
        stmt_email = select(User).where(User.email == email)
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
    admin_emails = get_settings().admin_emails_set
    user_email = email or f"{sub.replace('|', '_')}@auth0.user"
    is_admin = bool(user_email and user_email.strip().lower() in admin_emails)
    initial_role = "owner" if is_admin else "member"

    if user is None:
        user = User(
            auth_subject=sub,
            email=user_email,
            name=name,
            picture=picture,
            role=initial_role,
            api_key_hash=None,
        )
        session.add(user)
        await session.commit()
        await session.refresh(user)
        log.info("auth0.user_provisioned", sub=sub, email=user_email, role=initial_role)
    else:
        updated = False
        if email and user.email != email and "@auth0.user" in user.email:
            # Check if an old legacy user exists with this email
            old_user = (
                await session.execute(
                    select(User).where(User.email == email, User.id != user.id)
                )
            ).scalar_one_or_none()
            if old_user is not None:
                # Merge old_user's targets to this user
                old_targets = (
                    await session.execute(
                        select(UserTarget).where(UserTarget.user_id == old_user.id)
                    )
                ).scalars().all()
                for ut in old_targets:
                    existing_link = await session.get(
                        UserTarget, {"user_id": user.id, "target_id": ut.target_id}
                    )
                    if not existing_link:
                        session.add(
                            UserTarget(
                                user_id=user.id,
                                target_id=ut.target_id,
                                status=ut.status,
                                quality_pref=ut.quality_pref,
                                check_interval_seconds=ut.check_interval_seconds,
                            )
                        )
                # Merge recordings
                old_recs = (
                    await session.execute(
                        select(UserRecording).where(UserRecording.user_id == old_user.id)
                    )
                ).scalars().all()
                for ur in old_recs:
                    existing_rec = await session.get(
                        UserRecording,
                        {"user_id": user.id, "recording_file_id": ur.recording_file_id},
                    )
                    if not existing_rec:
                        session.add(
                            UserRecording(
                                user_id=user.id,
                                recording_file_id=ur.recording_file_id,
                            )
                        )

                # Delete old user's links and old user to free up the email and avoid conflicts
                await session.execute(delete(UserTarget).where(UserTarget.user_id == old_user.id))
                await session.execute(delete(UserRecording).where(UserRecording.user_id == old_user.id))
                await session.delete(old_user)
                await session.flush()

            user.email = email
            updated = True
        if user.email and user.email.strip().lower() in admin_emails and user.role not in ("owner", "admin"):
            user.role = "owner"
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

    # 4. For Owner / Admin users: ensure all existing targets in DB are linked to this user in UserTarget
    if user.role in ("owner", "admin") or (user.email and user.email.strip().lower() in admin_emails):
        all_target_ids = (await session.execute(select(Target.id))).scalars().all()
        added_links = False
        for tid in all_target_ids:
            existing_link = await session.get(UserTarget, {"user_id": user.id, "target_id": tid})
            if not existing_link:
                session.add(
                    UserTarget(
                        user_id=user.id,
                        target_id=tid,
                        status="active",
                        quality_pref="best",
                        check_interval_seconds=30,
                    )
                )
                added_links = True
        if added_links:
            await session.commit()
            await session.refresh(user)

    # 4. Auto-create Telegram channel for user in background task (non-blocking)
    user_key = str(user.id)
    if not user.telegram_chat_id and user.email and user_key not in _channel_creation_in_progress:
        _channel_creation_in_progress.add(user_key)
        target_uid = user.id
        target_email = user.email

        async def _bg_create_channel(target_user_id: UUID, target_mail: str, lock_key: str) -> None:
            try:
                from packages.telegram.userbot import auto_create_channel_for_user
                from packages.db.session import session_scope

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

        asyncio.create_task(_bg_create_channel(target_uid, target_email, user_key))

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
    ADMIN_EMAILS = {"nguyendaihoangphuc24@gmail.com"}
    if (user.email and user.email.strip().lower() in ADMIN_EMAILS) or user.role in ("owner", "admin"):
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

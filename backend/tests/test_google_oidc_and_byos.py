"""Tests for direct Google OAuth 2.0 / OIDC JWT verification, JIT provisioning, and Free BYOS guard."""
from __future__ import annotations

import base64
import time
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException

from apps.api.auth import authenticate_credential
from apps.api.auth0 import is_google_jwt, set_test_jwks_override, verify_google_id_token
from apps.api.routers import targets
from apps.api.schemas import TargetBulkCreate, TargetCreate
from packages.core.plans import PLAN_FREE, PLAN_PRO, PLAN_UNLIMITED
from packages.core.settings import get_settings
from packages.db.models import Base, Platform, User
from packages.db.session import engine, ensure_schema_compatibility, session_scope


def _int_to_b64url(val: int) -> str:
    byte_len = (val.bit_length() + 7) // 8
    return base64.urlsafe_b64encode(val.to_bytes(byte_len, "big")).rstrip(b"=").decode("ascii")


@pytest.fixture(scope="module")
def google_rsa_keys():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub = private_key.public_key().public_numbers()
    kid = "google-test-key-1"
    jwks = {
        "keys": [
            {
                "kty": "RSA",
                "use": "sig",
                "kid": kid,
                "alg": "RS256",
                "n": _int_to_b64url(pub.n),
                "e": _int_to_b64url(pub.e),
            }
        ]
    }
    return {"private_pem": private_pem, "jwks": jwks, "kid": kid}


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _sign_google_token(keys: dict, payload: dict) -> str:
    return jwt.encode(
        payload,
        keys["private_pem"],
        algorithm="RS256",
        headers={"kid": keys["kid"]},
    )


@pytest.mark.asyncio
async def test_google_id_token_verification_and_jit_provisioning(google_rsa_keys, monkeypatch):
    await _setup_db()
    client_id = "639804421045-test.apps.googleusercontent.com"
    admin_email = f"owner_{uuid4().hex[:6]}@gmail.com"
    monkeypatch.setenv("GOOGLE_CLIENT_ID", client_id)
    monkeypatch.setenv("ADMIN_EMAILS", admin_email)
    get_settings.cache_clear()
    set_test_jwks_override(google_rsa_keys["jwks"])

    now = int(time.time())
    try:
        member_email = f"google_user_{uuid4().hex[:6]}@gmail.com"
        member_token = _sign_google_token(
            google_rsa_keys,
            {
                "iss": "https://accounts.google.com",
                "aud": client_id,
                "sub": f"10987654321_{uuid4().hex[:6]}",
                "email": member_email,
                "email_verified": True,
                "name": "Google Member",
                "exp": now + 3600,
                "iat": now,
            },
        )
        assert is_google_jwt(member_token) is True

        verified = await verify_google_id_token(member_token)
        assert verified["sub"].startswith("google|")
        assert verified["email"] == member_email

        async with session_scope() as session:
            user, auth_type = await authenticate_credential(session, member_token)
            assert auth_type == "google_oidc"
            assert user.email == member_email
            assert user.role == "member"
            assert user.plan_tier == PLAN_FREE

        # Admin email promoted to owner + unlimited
        admin_token = _sign_google_token(
            google_rsa_keys,
            {
                "iss": "accounts.google.com",
                "aud": client_id,
                "sub": f"999999_{uuid4().hex[:6]}",
                "email": admin_email,
                "email_verified": True,
                "name": "Site Owner",
                "exp": now + 3600,
                "iat": now,
            },
        )
        async with session_scope() as session:
            admin_user, auth_type = await authenticate_credential(session, admin_token)
            assert auth_type == "google_oidc"
            assert admin_user.role == "owner"
            assert admin_user.plan_tier == PLAN_UNLIMITED

        # Pre-existing DB row with role="admin" whose email is in ADMIN_EMAILS upgrades to "owner"
        admin_existing_email = f"env_adm_{uuid4().hex[:6]}@gmail.com"
        monkeypatch.setenv("ADMIN_EMAILS", f"{admin_email},{admin_existing_email}")
        get_settings.cache_clear()
        async with session_scope() as session:
            session.add(
                User(
                    email=admin_existing_email,
                    role="admin",
                    plan_tier=PLAN_FREE,
                    auth_subject=f"google|existing_{uuid4().hex[:6]}",
                )
            )
            await session.commit()

        async with session_scope() as session:
            from sqlalchemy import select as sa_select

            existing_u = (
                await session.execute(sa_select(User).where(User.email == admin_existing_email))
            ).scalar_one()
            sub_existing = existing_u.auth_subject.removeprefix("google|")

        existing_token = _sign_google_token(
            google_rsa_keys,
            {
                "iss": "https://accounts.google.com",
                "aud": client_id,
                "sub": sub_existing,
                "email": admin_existing_email,
                "email_verified": True,
                "name": "Promoted Admin",
                "exp": now + 3600,
                "iat": now,
            },
        )
        async with session_scope() as session:
            promoted, _ = await authenticate_credential(session, existing_token)
            assert promoted.role == "owner"
            assert promoted.plan_tier == PLAN_UNLIMITED

        # Wrong audience -> 401
        wrong_aud = _sign_google_token(
            google_rsa_keys,
            {
                "iss": "https://accounts.google.com",
                "aud": "other-client.apps.googleusercontent.com",
                "sub": "12345",
                "exp": now + 3600,
            },
        )
        with pytest.raises(HTTPException) as exc_aud:
            await verify_google_id_token(wrong_aud)
        assert exc_aud.value.status_code == 401

        # Expired token -> 401
        expired = _sign_google_token(
            google_rsa_keys,
            {
                "iss": "https://accounts.google.com",
                "aud": client_id,
                "sub": "12345",
                "exp": now - 60,
            },
        )
        with pytest.raises(HTTPException) as exc_exp:
            await verify_google_id_token(expired)
        assert exc_exp.value.status_code == 401
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_require_byos_storage_for_free_plan():
    await _setup_db()
    settings = get_settings()
    orig = settings.require_byos_storage_for_free
    settings.require_byos_storage_for_free = True
    req = MagicMock()
    req.state = SimpleNamespace(lang="vi")

    try:
        async with session_scope() as session:
            plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
            free_no_tg = User(
                email=f"fnotg_{uuid4().hex[:6]}@ex.com",
                role="member",
                plan_tier=PLAN_FREE,
                telegram_chat_id=None,
            )
            pro_no_tg = User(
                email=f"pnotg_{uuid4().hex[:6]}@ex.com",
                role="member",
                plan_tier=PLAN_PRO,
                telegram_chat_id=None,
            )
            session.add_all([plat, free_no_tg, pro_no_tg])
            await session.flush()

            # Free user without Telegram BYOS -> blocked (400)
            with pytest.raises(HTTPException) as exc_free:
                await targets.create_target(
                    TargetCreate(platform=plat.code, username=f"u_{uuid4().hex[:4]}"),
                    req,
                    session,
                    free_no_tg,
                )
            assert exc_free.value.status_code == 400

            with pytest.raises(HTTPException) as exc_bulk:
                await targets.create_targets_bulk(
                    TargetBulkCreate(platform=plat.code, usernames=[f"b_{uuid4().hex[:4]}"]),
                    req,
                    session,
                    free_no_tg,
                )
            assert exc_bulk.value.status_code == 400

            # Once Telegram BYOS is linked -> allowed
            free_no_tg.telegram_chat_id = "-1001234567890"
            created = await targets.create_target(
                TargetCreate(platform=plat.code, username=f"ok_{uuid4().hex[:4]}"),
                req,
                session,
                free_no_tg,
            )
            assert created.username.startswith("ok_")

            # Pro user without Telegram BYOS -> allowed
            pro_created = await targets.create_target(
                TargetCreate(platform=plat.code, username=f"pro_{uuid4().hex[:4]}"),
                req,
                session,
                pro_no_tg,
            )
            assert pro_created.username.startswith("pro_")
    finally:
        settings.require_byos_storage_for_free = orig

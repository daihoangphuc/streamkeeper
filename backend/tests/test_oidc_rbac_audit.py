"""Comprehensive test suite for Google OIDC, RBAC, Dual-Auth, and Audit Logs."""
from __future__ import annotations

import base64
import hashlib
import time
from unittest.mock import MagicMock
from uuid import uuid4

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from sqlalchemy import select

from apps.api.auth import authenticate_credential, require_role
from apps.api.oidc import (
    check_user_permission,
    get_or_sync_oidc_user,
    set_test_jwks_override,
    verify_google_id_token,
)
from apps.api.routers.audit import list_audit_logs
from apps.api.routers.organizations import OrgCreateIn, create_organization, list_user_organizations
from apps.api.routers.recordings import cancel_export_job
from apps.api.routers.users import (
    get_storage_settings,
)
from apps.api.routers.users import (
    test_storage_connection as call_test_storage_connection,
)
from packages.core.settings import get_settings
from packages.db.models import (
    Base,
    Permission,
    Role,
    RolePermission,
    User,
)
from packages.db.session import engine, session_scope


def int_to_b64url(val: int) -> str:
    byte_len = (val.bit_length() + 7) // 8
    return base64.urlsafe_b64encode(val.to_bytes(byte_len, "big")).rstrip(b"=").decode("ascii")


@pytest.fixture(scope="module")
def rsa_keys():
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub = private_key.public_key().public_numbers()
    kid = "test-google-oidc-key-1"
    jwk = {
        "kty": "RSA",
        "use": "sig",
        "kid": kid,
        "alg": "RS256",
        "n": int_to_b64url(pub.n),
        "e": int_to_b64url(pub.e),
    }
    jwks = {"keys": [jwk]}
    return {"private_pem": private_pem, "jwks": jwks, "kid": kid}


@pytest.fixture(autouse=True)
async def setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    from packages.db.session import ensure_schema_compatibility
    await ensure_schema_compatibility()


class DummyRequest:
    def __init__(self, host: str = "127.0.0.1"):
        self.client = MagicMock()
        self.client.host = host
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.mark.asyncio
async def test_google_oidc_jwt_verification_and_jit_provisioning(rsa_keys, monkeypatch):
    """Test standard RS256 Google ID token verification and Just-In-Time user provisioning."""
    client_id = "639804421045-rbac-test.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_CLIENT_ID", client_id)
    get_settings.cache_clear()
    set_test_jwks_override(rsa_keys["jwks"])
    try:
        now = int(time.time())
        sub_raw = f"test_user_{uuid4().hex[:8]}"
        email = f"alice_{uuid4().hex[:6]}@example.com"
        payload = {
            "iss": "https://accounts.google.com",
            "aud": client_id,
            "sub": sub_raw,
            "email": email,
            "email_verified": True,
            "name": "Alice Tester",
            "picture": "https://example.com/alice.png",
            "exp": now + 3600,
            "iat": now,
        }

        token = jwt.encode(
            payload,
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )

        # 1. Verify token directly
        verified = await verify_google_id_token(token)
        assert verified["sub"] == f"google|{sub_raw}"
        assert verified["email"] == email

        # 2. JIT User Provisioning
        async with session_scope() as session:
            user = await get_or_sync_oidc_user(session, verified)
            assert user.auth_subject == f"google|{sub_raw}"
            assert user.email == email
            assert user.name == "Alice Tester"
            assert user.role in ("member", "operator")
            user_id = user.id

        # 3. Call again with updated profile
        payload["name"] = "Alice SuperTester"
        updated_token = jwt.encode(
            payload,
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )
        verified_updated = await verify_google_id_token(updated_token)

        async with session_scope() as session:
            user_again = await get_or_sync_oidc_user(session, verified_updated)
            assert user_again.id == user_id
            assert user_again.name == "Alice SuperTester"
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_google_oidc_account_linking(rsa_keys, monkeypatch):
    """Test linking a Google OIDC subject to an existing legacy API key user with the same email."""
    client_id = "639804421045-link-test.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_CLIENT_ID", client_id)
    get_settings.cache_clear()
    set_test_jwks_override(rsa_keys["jwks"])
    try:
        email = f"bob_{uuid4().hex[:6]}@example.com"

        async with session_scope() as session:
            legacy_user = User(
                email=email,
                api_key_hash=hashlib.sha256(b"secret-legacy-key").hexdigest(),
                role="admin",
            )
            session.add(legacy_user)
            await session.flush()
            legacy_id = legacy_user.id

        sub_raw = f"998877_{uuid4().hex[:6]}"
        payload = {
            "iss": "https://accounts.google.com",
            "aud": client_id,
            "sub": sub_raw,
            "email": email,
            "email_verified": True,
            "name": "Bob Linked",
            "exp": int(time.time()) + 3600,
        }
        token = jwt.encode(
            payload,
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )
        verified = await verify_google_id_token(token)

        async with session_scope() as session:
            linked_user = await get_or_sync_oidc_user(session, verified)
            assert linked_user.id == legacy_id
            assert linked_user.auth_subject == f"google|{sub_raw}"
            assert linked_user.name == "Bob Linked"
            # Preserves admin role
            assert linked_user.role == "admin"
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_google_oidc_jwt_expired_and_invalid_claims(rsa_keys, monkeypatch):
    """Test that expired tokens or wrong audience/issuer are rejected with 401."""
    client_id = "639804421045-invalid-test.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_CLIENT_ID", client_id)
    get_settings.cache_clear()
    set_test_jwks_override(rsa_keys["jwks"])
    try:
        now = int(time.time())

        # 1. Expired token
        expired_token = jwt.encode(
            {
                "iss": "https://accounts.google.com",
                "aud": client_id,
                "sub": "expired_user",
                "exp": now - 300,
            },
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )
        with pytest.raises(HTTPException) as exc_info:
            await verify_google_id_token(expired_token)
        assert exc_info.value.status_code == 401
        assert "expired" in exc_info.value.detail.lower()

        # 2. Invalid Audience
        bad_aud_token = jwt.encode(
            {
                "iss": "https://accounts.google.com",
                "aud": "wrong-client.apps.googleusercontent.com",
                "sub": "wrong_aud_user",
                "exp": now + 3600,
            },
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )
        with pytest.raises(HTTPException) as exc_info:
            await verify_google_id_token(bad_aud_token)
        assert exc_info.value.status_code == 401
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_dual_auth_api_key_and_google_jwt(rsa_keys, monkeypatch):
    """Test that Dual-Auth correctly dispatches both static API key and Google OIDC JWT."""
    client_id = "639804421045-dual-test.apps.googleusercontent.com"
    monkeypatch.setenv("GOOGLE_CLIENT_ID", client_id)
    get_settings.cache_clear()
    set_test_jwks_override(rsa_keys["jwks"])
    try:
        raw_api_key = f"sk_live_legacy_{uuid4().hex[:10]}"
        key_hash = hashlib.sha256(raw_api_key.encode("utf-8")).hexdigest()

        async with session_scope() as session:
            user_key = User(
                email=f"apikey_user_{uuid4().hex[:6]}@example.com",
                api_key_hash=key_hash,
                role="operator",
            )
            session.add(user_key)
            await session.flush()
            api_user_id = user_key.id

        # A. Authenticate via API Key
        async with session_scope() as session:
            auth_user_1, auth_type_1 = await authenticate_credential(session, raw_api_key)
            assert auth_user_1.id == api_user_id
            assert auth_type_1 == "api_key"

        # B. Authenticate via Google OIDC JWT
        sub_raw = f"dual_jwt_{uuid4().hex[:6]}"
        jwt_token = jwt.encode(
            {
                "iss": "https://accounts.google.com",
                "aud": client_id,
                "sub": sub_raw,
                "email": f"jwt_user_{uuid4().hex[:6]}@example.com",
                "email_verified": True,
                "exp": int(time.time()) + 3600,
            },
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )

        async with session_scope() as session:
            auth_user_2, auth_type_2 = await authenticate_credential(session, jwt_token)
            assert auth_user_2.auth_subject == f"google|{sub_raw}"
            assert auth_type_2 == "google_oidc"

        # C. Non-Google JWT (e.g., legacy Auth0 issuer) must be rejected with 401
        non_google_jwt = jwt.encode(
            {
                "iss": "https://legacy.auth0.example/",
                "aud": "https://api.example.com",
                "sub": "auth0|legacy_user",
                "exp": int(time.time()) + 3600,
            },
            rsa_keys["private_pem"],
            algorithm="RS256",
            headers={"kid": rsa_keys["kid"]},
        )
        async with session_scope() as session:
            with pytest.raises(HTTPException) as exc_non_google:
                await authenticate_credential(session, non_google_jwt)
            assert exc_non_google.value.status_code == 401
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_rbac_roles_and_permissions():
    """Test RBAC role dependencies and granular database permission checks."""
    user_viewer = User(email="viewer@example.com", role="viewer")
    user_admin = User(email="admin@example.com", role="admin")

    role_checker = require_role(["admin", "owner"])

    # Viewer should be forbidden
    with pytest.raises(HTTPException) as exc_info:
        await role_checker(user=user_viewer)
    assert exc_info.value.status_code == 403

    # Admin should be allowed
    res_admin = await role_checker(user=user_admin)
    assert res_admin.email == "admin@example.com"

    # Granular permission check
    async with session_scope() as session:
        perm_code = f"targets:write_{uuid4().hex[:6]}"
        role_editor = Role(id=uuid4(), name=f"editor_{uuid4().hex[:6]}")
        perm_target_write = Permission(id=uuid4(), code=perm_code)
        session.add_all([role_editor, perm_target_write])
        await session.flush()

        rp = RolePermission(role_id=role_editor.id, permission_id=perm_target_write.id)
        user_editor = User(email=f"ed_{uuid4().hex[:6]}@example.com", role=role_editor.name)
        session.add_all([rp, user_editor])
        await session.flush()

        # Check has permission
        has_perm = await check_user_permission(session, user_editor, perm_code)
        assert has_perm is True

        # Check doesn't have permission
        has_read_logs = await check_user_permission(session, user_editor, "audit:read")
        assert has_read_logs is False


@pytest.mark.asyncio
async def test_audit_logging_and_organization_router():
    """Test organization creation with automatic audit log entry and audit log queries."""
    async with session_scope() as session:
        owner_user = User(email=f"owner_{uuid4().hex[:6]}@example.com", role="owner")
        viewer_user = User(email=f"viewer_{uuid4().hex[:6]}@example.com", role="viewer")
        session.add_all([owner_user, viewer_user])
        await session.flush()
        owner_id = owner_user.id

    req = DummyRequest(host="192.168.1.100")

    # 1. Create Organization via endpoint
    async with session_scope() as session:
        user = await session.get(User, owner_id)
        org = await create_organization(
            payload=OrgCreateIn(name="Acme Media Group"),
            request=req,
            user=user,
            db=session,
        )
        assert org.name == "Acme Media Group"
        assert org.role == "owner"
        org_id = org.id

    # 2. List user organizations
    async with session_scope() as session:
        user = await session.get(User, owner_id)
        orgs = await list_user_organizations(user=user, db=session)
        assert any(o.id == org_id for o in orgs)

    # 3. Query audit logs via router
    async with session_scope() as session:
        user_owner = await session.get(User, owner_id)
        logs_res = await list_audit_logs(
            limit=50,
            offset=0,
            action="organization:create",
            user_id=str(owner_id),
            _user=user_owner,
            db=session,
        )
        assert logs_res.total >= 1
        found = next((log for log in logs_res.items if log.resource_id == org_id), None)
        assert found is not None
        assert found.action == "organization:create"
        assert found.ip_address == "192.168.1.100"
        assert found.details["name"] == "Acme Media Group"

    # 4. Viewer should be blocked from querying audit logs by require_role dependency
    role_checker = require_role(["admin", "owner"])
    with pytest.raises(HTTPException) as exc_info:
        await role_checker(user=viewer_user)
    assert exc_info.value.status_code == 403


@pytest.mark.asyncio
async def test_owner_visibility_without_user_target():
    """Verify owner and admin can view targets, sessions, and recordings without requiring UserTarget links."""
    from apps.api.routers.recordings import _owned_stmt
    from apps.api.routers.sessions import list_sessions_batch
    from apps.api.routers.targets import get_target, list_targets
    from packages.db.models import Platform, RecordingFile, RecordingSession, Target

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one_or_none()
        if not plat:
            plat = Platform(code="tiktok", display_name="TikTok", adapter_class="pkg.test", is_enabled=True)
            session.add(plat)
            await session.flush()

        target_id = uuid4()
        target = Target(
            id=target_id,
            platform_id=plat.id,
            external_username=f"testuser_{uuid4().hex[:6]}",
            status="active",
        )
        session.add(target)
        await session.flush()

        sess_id = uuid4()
        rec_sess = RecordingSession(
            id=sess_id,
            target_id=target_id,
            status="completed",
        )
        session.add(rec_sess)
        await session.flush()

        rec_file_id = uuid4()
        rec_file = RecordingFile(
            id=rec_file_id,
            session_id=sess_id,
            storage_key="test/video.mp4",
            format="mp4",
            state="active",
        )
        session.add(rec_file)

        owner_user = User(
            id=uuid4(),
            email=f"owner_{uuid4().hex[:6]}@test.com",
            role="owner",
        )
        member_user = User(
            id=uuid4(),
            email=f"member_{uuid4().hex[:6]}@test.com",
            role="member",
        )
        session.add_all([owner_user, member_user])
        await session.commit()

    dummy_req = DummyRequest()

    async with session_scope() as session:
        owner = await session.get(User, owner_user.id)
        targets = await list_targets(request=dummy_req, session=session, user=owner)
        assert any(t.id == target_id for t in targets)

        target_out = await get_target(target_id=target_id, request=dummy_req, session=session, user=owner)
        assert target_out.id == target_id

        sessions_out = await list_sessions_batch(
            request=dummy_req,
            target_id=target_id,
            session=session,
            user=owner,
        )
        assert any(s.id == sess_id for s in sessions_out)

        rec_rows = (await session.execute(_owned_stmt(owner).where(RecordingFile.id == rec_file_id))).all()
        assert len(rec_rows) == 1

    async with session_scope() as session:
        member = await session.get(User, member_user.id)
        member_targets = await list_targets(request=dummy_req, session=session, user=member)
        assert not any(t.id == target_id for t in member_targets)

        with pytest.raises(HTTPException) as exc_info:
            await get_target(target_id=target_id, request=dummy_req, session=session, user=member)
        assert exc_info.value.status_code == 404

        member_sessions = await list_sessions_batch(
            request=dummy_req,
            target_id=target_id,
            session=session,
            user=member,
        )
        assert len(member_sessions) == 0

        member_rec_rows = (await session.execute(_owned_stmt(member).where(RecordingFile.id == rec_file_id))).all()
        assert len(member_rec_rows) == 0


@pytest.mark.asyncio
async def test_non_admin_storage_redaction_and_viewer_write_guards(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "telegram_chat_id", "-100999888777")
    monkeypatch.setattr(settings, "telegram_bot_token", "123:abc")
    monkeypatch.setattr(settings, "telegram_bot_tokens", "123:abc,456:def")

    async with session_scope() as session:
        member = User(
            email=f"member_{uuid4().hex[:6]}@ex.com",
            role="member",
            api_key_hash=f"h_{uuid4().hex}",
        )
        owner = User(
            email=f"owner_{uuid4().hex[:6]}@ex.com",
            role="owner",
            api_key_hash=f"h_{uuid4().hex}",
        )
        viewer = User(
            email=f"viewer_{uuid4().hex[:6]}@ex.com",
            role="viewer",
            api_key_hash=f"h_{uuid4().hex}",
        )
        session.add_all([member, owner, viewer])
        await session.flush()

        member_storage = await get_storage_settings(user=member)
        assert member_storage.system_default_chat_id is None
        assert member_storage.bot_pool_size == 0

        owner_storage = await get_storage_settings(user=owner)
        assert owner_storage.system_default_chat_id == "-100999888777"
        assert owner_storage.bot_pool_size == 2

        dummy_req = MagicMock()
        dummy_req.state = MagicMock(lang="en", correlation_id="cid")
        dummy_req.client = None
        dummy_req.headers = {}

        with pytest.raises(HTTPException) as exc_test_conn:
            await call_test_storage_connection(payload=None, user=viewer)
        assert exc_test_conn.value.status_code == 403

        with pytest.raises(HTTPException) as exc_org:
            await create_organization(
                payload=OrgCreateIn(name="Viewer Org"),
                request=dummy_req,
                user=viewer,
                db=session,
            )
        assert exc_org.value.status_code == 403

        with pytest.raises(HTTPException) as exc_cancel:
            await cancel_export_job(job_id="missing-job", user=viewer)
        assert exc_cancel.value.status_code == 403

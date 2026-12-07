"""Tests for per-user SaaS plans, target quotas, MP4 export gating, and expiry fallback."""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.responses import Response

from apps.api.auth import authenticate_credential, generate_api_key, hash_api_key
from apps.api.oidc import get_or_sync_oidc_user
from apps.api.routers import recordings, targets, users
from apps.api.schemas import TargetBulkCreate, TargetCreate
from packages.core.plans import (
    FREE_MAX_TARGETS,
    FREE_TRIAL_DAYS,
    PLAN_EXPIRED,
    PLAN_FREE,
    PLAN_PRO,
    PLAN_STUDIO,
    PLAN_UNLIMITED,
    PRO_MAX_TARGETS,
    STUDIO_MAX_TARGETS,
    resolve_user_entitlements,
)
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    User,
    UserRecording,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


@pytest.fixture(autouse=True)
def _enable_billing_mode(monkeypatch):
    monkeypatch.setattr(get_settings(), "billing_mode", "enabled")


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _dummy_request(lang: str = "en"):
    req = MagicMock()
    req.state = SimpleNamespace(lang=lang, auth_type="api_key")
    return req


@pytest.mark.asyncio
async def test_free_plan_limits_targets_and_blocks_mp4_export():
    await _setup_db()
    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        free_user = User(
            email=f"free_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, free_user])
        await session.flush()

        # Create 2 allowed targets on Free plan
        req = _dummy_request("en")
        for i in range(FREE_MAX_TARGETS):
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"free_t{i}_{uuid4().hex[:4]}"),
                req,
                session,
                free_user,
            )

        # 3rd single target exceeds quota -> 400
        with pytest.raises(HTTPException) as exc_single:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"free_over_{uuid4().hex[:4]}"),
                req,
                session,
                free_user,
            )
        assert exc_single.value.status_code == 400
        assert "quota exceeded" in str(exc_single.value.detail).lower()

        # Bulk create adding new link exceeds quota -> 400
        with pytest.raises(HTTPException) as exc_bulk:
            await targets.create_targets_bulk(
                TargetBulkCreate(platform=plat.code, usernames=[f"bulk_over_{uuid4().hex[:4]}"]),
                req,
                session,
                free_user,
            )
        assert exc_bulk.value.status_code == 400

        # Export MP4 and direct download blocked with 403 for Free user
        rec_id = uuid4()
        with pytest.raises(HTTPException) as exc_export:
            await recordings.create_export_job(rec_id, req, Response(), session, free_user)
        assert exc_export.value.status_code == 403

        with pytest.raises(HTTPException) as exc_dl:
            await recordings.download_recording(rec_id, req, True, session, free_user)
        assert exc_dl.value.status_code == 403


@pytest.mark.asyncio
async def test_pro_plan_allows_ten_targets_and_mp4_export():
    await _setup_db()
    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        pro_user = User(
            email=f"pro_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_PRO,
            plan_expires_at=utc_now() + timedelta(days=30),
        )
        session.add_all([plat, pro_user])
        await session.flush()

        req = _dummy_request("en")
        res = await targets.create_targets_bulk(
            TargetBulkCreate(
                platform=plat.code,
                usernames=[f"pro_{i}_{uuid4().hex[:4]}" for i in range(PRO_MAX_TARGETS)],
            ),
            req,
            session,
            pro_user,
        )
        assert res.created_count == PRO_MAX_TARGETS
        assert res.quota_limit == PRO_MAX_TARGETS

        # 11th target exceeds Pro limit -> 400
        with pytest.raises(HTTPException) as exc_pro_over:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"pro_over_{uuid4().hex[:4]}"),
                req,
                session,
                pro_user,
            )
        assert exc_pro_over.value.status_code == 400

        # Attach an owned MP4 recording and confirm Pro passes the 403 export gate
        owned_target_id = res.created[0].id
        rs = RecordingSession(target_id=owned_target_id, status="finished")
        session.add(rs)
        await session.flush()
        rf = RecordingFile(session_id=rs.id, storage_key=f"test/{uuid4().hex}/v.mp4", format="mp4")
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=pro_user.id, recording_file_id=rf.id))
        await session.flush()

        # create_export_job reaches format check ("only HLS recordings need export") instead of 403
        with pytest.raises(HTTPException) as exc_format:
            await recordings.create_export_job(rf.id, req, Response(), session, pro_user)
        assert exc_format.value.status_code == 400

        dl = await recordings.download_recording(rf.id, req, False, session, pro_user)
        assert "url" in dl


@pytest.mark.asyncio
async def test_expired_pro_locks_recording_and_owner_stays_unlimited():
    await _setup_db()
    expired_pro = User(
        email=f"exp_{uuid4().hex[:6]}@ex.com",
        role="member",
        plan_tier=PLAN_PRO,
        max_targets_override=25,
        plan_expires_at=utc_now() - timedelta(days=1),
    )
    ent_exp = resolve_user_entitlements(expired_pro)
    assert ent_exp.configured_plan_tier == PLAN_PRO
    assert ent_exp.plan_tier == PLAN_EXPIRED
    assert ent_exp.is_plan_expired is True
    assert ent_exp.can_record is False
    assert ent_exp.is_unlimited is False
    assert ent_exp.max_targets == 0
    assert ent_exp.can_export_mp4 is False

    owner = User(
        email=f"owner_{uuid4().hex[:6]}@ex.com",
        role="owner",
        plan_tier=PLAN_UNLIMITED,
        plan_expires_at=utc_now() - timedelta(days=1),
    )
    ent_owner = resolve_user_entitlements(owner)
    assert ent_owner.plan_tier == PLAN_UNLIMITED
    assert ent_owner.is_plan_expired is False
    assert ent_owner.is_unlimited is True
    assert ent_owner.can_record is True
    assert ent_owner.max_targets == 0
    assert ent_owner.can_export_mp4 is True


@pytest.mark.asyncio
async def test_admin_update_plan_override_and_cache_invalidation():
    await _setup_db()
    raw_key = generate_api_key()
    async with session_scope() as session:
        admin = User(email=f"adm_{uuid4().hex[:6]}@ex.com", role="admin", plan_tier=PLAN_UNLIMITED)
        member = User(
            email=f"mem_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(raw_key),
        )
        session.add_all([admin, member])
        await session.commit()

        # Populate API key cache as free
        authed, _ = await authenticate_credential(session, raw_key)
        req = _dummy_request("vi")
        me_before = await users.get_current_user_profile(req, authed, session)
        assert me_before.plan_tier == PLAN_FREE
        assert me_before.max_targets == FREE_MAX_TARGETS
        assert me_before.can_export_mp4 is False

        # Upgrade member to Pro with custom override=15
        future_exp = utc_now() + timedelta(days=30)
        updated = await users.update_user(
            user_id=str(member.id),
            payload=users.UserUpdateIn(
                plan_tier=PLAN_PRO,
                max_targets_override=15,
                plan_expires_at=future_exp,
            ),
            current_user=admin,
            db=session,
        )
        assert updated.plan_tier == PLAN_PRO
        assert updated.max_targets == 15
        assert updated.max_targets_override == 15
        assert updated.can_export_mp4 is True

        # Re-authenticate: cache must have been invalidated immediately
        authed_after, _ = await authenticate_credential(session, raw_key)
        me_after = await users.get_current_user_profile(req, authed_after, session)
        assert me_after.plan_tier == PLAN_PRO
        assert me_after.max_targets == 15
        assert me_after.can_export_mp4 is True

        # Clear override and expiry -> falls back to Pro default (10)
        cleared = await users.update_user(
            user_id=str(member.id),
            payload=users.UserUpdateIn(max_targets_override=None, plan_expires_at=None),
            current_user=admin,
            db=session,
        )
        assert cleared.max_targets_override is None
        assert cleared.plan_expires_at is None
        assert cleared.max_targets == PRO_MAX_TARGETS


@pytest.mark.asyncio
async def test_oidc_jit_assigns_free_or_unlimited_plan(monkeypatch):
    await _setup_db()
    admin_email = f"root_{uuid4().hex[:6]}@ex.com"
    monkeypatch.setenv("ADMIN_EMAILS", admin_email)
    get_settings.cache_clear()
    try:
        async with session_scope() as session:
            member_user = await get_or_sync_oidc_user(
                session,
                {
                    "sub": f"google|mem_{uuid4().hex[:8]}",
                    "email": f"jit_{uuid4().hex[:6]}@ex.com",
                    "email_verified": True,
                },
            )
            assert member_user.role == "member"
            assert member_user.plan_tier == PLAN_FREE
            assert member_user.plan_expires_at is not None
            ent_member = resolve_user_entitlements(member_user)
            assert ent_member.is_trial is True
            assert ent_member.trial_days_remaining == FREE_TRIAL_DAYS

            admin_user = await get_or_sync_oidc_user(
                session,
                {
                    "sub": f"google|adm_{uuid4().hex[:8]}",
                    "email": admin_email,
                    "email_verified": True,
                },
            )
            assert admin_user.role == "owner"
            assert admin_user.plan_tier == PLAN_UNLIMITED
            assert admin_user.plan_expires_at is None
    finally:
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_studio_plan_enforces_35_target_cap_and_unlocks_mp4():
    await _setup_db()
    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        studio_user = User(
            email=f"studio_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            plan_expires_at=utc_now() + timedelta(days=30),
        )
        session.add_all([plat, studio_user])
        await session.flush()

        ent = resolve_user_entitlements(studio_user)
        assert ent.plan_tier == PLAN_STUDIO
        assert ent.max_targets == STUDIO_MAX_TARGETS == 35
        assert ent.can_export_mp4 is True

        req = _dummy_request("en")
        res = await targets.create_targets_bulk(
            TargetBulkCreate(
                platform=plat.code,
                usernames=[f"studio_{i}_{uuid4().hex[:4]}" for i in range(STUDIO_MAX_TARGETS)],
            ),
            req,
            session,
            studio_user,
        )
        assert res.created_count == STUDIO_MAX_TARGETS
        assert res.quota_limit == STUDIO_MAX_TARGETS

        # 36th target exceeds Studio 35-channel stability cap -> 400
        with pytest.raises(HTTPException) as exc_over:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"studio_over_{uuid4().hex[:4]}"),
                req,
                session,
                studio_user,
            )
        assert exc_over.value.status_code == 400
        assert "quota exceeded" in str(exc_over.value.detail).lower()

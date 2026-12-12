"""End-to-end regression suite for ad-supported Free 7-day active check-in renewal."""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.middleware import RateLimitMiddleware
from apps.api.routers import targets, users
from apps.api.schemas import TargetCreate
from apps.worker.plan_expiry import enforce_expired_plans_once
from packages.core.plans import PLAN_EXPIRED, PLAN_FREE, PLAN_UNLIMITED, default_trial_expires_at
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import AuditLog, Base, Platform, Target, User, UserTarget
from packages.db.session import engine, ensure_schema_compatibility, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _dummy_request(lang: str = "en"):
    req = MagicMock()
    req.state = SimpleNamespace(lang=lang, auth_type="google_oidc")
    req.headers = {"cf-connecting-ip": "198.51.100.25"}
    req.client = SimpleNamespace(host="198.51.100.25")
    return req


@pytest.mark.asyncio
async def test_free_checkin_renewal_lifecycle_prevents_stacking_and_resumes_paused_targets(
    monkeypatch,
):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "hidden")
    monkeypatch.setattr(settings, "free_trial_enforced", True)
    monkeypatch.setattr(settings, "free_checkin_enabled", True)
    monkeypatch.setattr(settings, "free_checkin_days", 7)
    monkeypatch.setattr(settings, "free_checkin_window_days", 3)
    monkeypatch.setattr(settings, "free_max_targets", 2)

    req = _dummy_request("en")
    async with session_scope() as session:
        plat = Platform(code=f"tk_chk_{uuid4().hex[:5]}", display_name="TikTok", adapter_class="dummy")
        member = User(
            email=f"checkin_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, member])
        await session.flush()

        # 1) Fresh 7-day user: check-in enabled, not yet inside final 3-day window -> 409
        prof0 = await users.get_current_user_profile(req, member, session)
        assert prof0.free_checkin_enabled is True
        assert prof0.can_renew_free is False
        assert prof0.next_free_checkin_at is not None
        assert prof0.free_checkin_days == 7
        assert prof0.free_checkin_window_days == 3

        with pytest.raises(HTTPException) as exc_early:
            await users.renew_my_free_access(req, member, session)
        assert exc_early.value.status_code == 409

        # 2) Inside final 3 days -> eligible; renewal resets to now+7d (no stacking)
        member.plan_expires_at = utc_now() + timedelta(days=2)
        await session.commit()
        prof_window = await users.get_current_user_profile(req, member, session)
        assert prof_window.can_renew_free is True

        before_renew = utc_now()
        renew_active = await users.renew_my_free_access(req, member, session)
        assert renew_active.ok is True
        assert renew_active.renewed_days == 7
        assert renew_active.resumed_targets == 0
        delta_days = (as_utc(renew_active.plan_expires_at) - before_renew).total_seconds() / 86400.0
        assert 6.95 <= delta_days <= 7.05
        assert renew_active.profile.can_renew_free is False

        # Immediately attempting to stack another +7d must be rejected with 409
        with pytest.raises(HTTPException) as exc_stack:
            await users.renew_my_free_access(req, member, session)
        assert exc_stack.value.status_code == 409

        # 3) Create 2 channels, expire account, run sweeper to pause both channels
        t1 = await targets.create_target(
            TargetCreate(platform=plat.code, username=f"chk1_{uuid4().hex[:4]}"),
            req,
            session,
            member,
        )
        t2 = await targets.create_target(
            TargetCreate(platform=plat.code, username=f"chk2_{uuid4().hex[:4]}"),
            req,
            session,
            member,
        )
        member.plan_expires_at = utc_now() - timedelta(hours=2)
        await session.commit()
        member_id = member.id
        t1_id, t2_id = t1.id, t2.id

    paused = await enforce_expired_plans_once(settings)
    assert paused >= 2

    async with session_scope() as session:
        db_member = await session.get(User, member_id)
        assert db_member is not None
        exp_prof = await users.get_current_user_profile(req, db_member, session)
        assert exp_prof.plan_tier == PLAN_EXPIRED
        assert exp_prof.is_plan_expired is True
        assert exp_prof.can_record is False
        assert exp_prof.can_export_mp4 is False
        assert exp_prof.can_renew_free is True

        # 4) Renew after expiry -> restores full Free access + auto-resumes both paused channels!
        renew_expired = await users.renew_my_free_access(req, db_member, session)
        assert renew_expired.ok is True
        assert renew_expired.renewed_days == 7
        assert renew_expired.resumed_targets == 2
        assert renew_expired.profile.plan_tier == PLAN_FREE
        assert renew_expired.profile.is_plan_expired is False
        assert renew_expired.profile.can_record is True
        assert renew_expired.profile.can_export_mp4 is True
        assert renew_expired.profile.can_renew_free is False

        for tid in (t1_id, t2_id):
            ut = await session.get(UserTarget, {"user_id": member_id, "target_id": tid})
            tgt = await session.get(Target, tid)
            assert ut is not None and ut.status == "active"
            assert tgt is not None and tgt.status == "active"

        audit_rows = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.user_id == member_id,
                    AuditLog.action == "subscription.free_checkin_renewed",
                )
            )
        ).scalars().all()
        assert len(audit_rows) == 2
        assert audit_rows[-1].payload_json.get("resumed_targets") == 2


@pytest.mark.asyncio
async def test_free_checkin_blocks_billing_enabled_suspended_disabled_and_admin(monkeypatch):
    await _setup_db()
    settings = get_settings()
    req = _dummy_request("en")

    async with session_scope() as session:
        member = User(
            email=f"chk_block_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=utc_now() - timedelta(days=1),
        )
        suspended = User(
            email=f"chk_susp_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=utc_now() - timedelta(days=1),
            is_suspended=True,
            suspended_reason="abuse",
        )
        admin = User(
            email=f"chk_adm_{uuid4().hex[:6]}@example.com",
            role="owner",
            plan_tier=PLAN_UNLIMITED,
        )
        session.add_all([member, suspended, admin])
        await session.commit()

        # Paid billing mode enabled -> free self-renewal blocked with 403
        monkeypatch.setattr(settings, "billing_mode", "enabled")
        monkeypatch.setattr(settings, "free_checkin_enabled", True)
        with pytest.raises(HTTPException) as exc_paid:
            await users.renew_my_free_access(req, member, session)
        assert exc_paid.value.status_code == 403

        # Explicitly disabled via FREE_CHECKIN_ENABLED=false -> 403
        monkeypatch.setattr(settings, "billing_mode", "hidden")
        monkeypatch.setattr(settings, "free_checkin_enabled", False)
        with pytest.raises(HTTPException) as exc_off:
            await users.renew_my_free_access(req, member, session)
        assert exc_off.value.status_code == 403

        # Suspended account -> 403
        monkeypatch.setattr(settings, "free_checkin_enabled", True)
        with pytest.raises(HTTPException) as exc_susp:
            await users.renew_my_free_access(req, suspended, session)
        assert exc_susp.value.status_code == 403

        # Admin unlimited account -> 400
        with pytest.raises(HTTPException) as exc_adm:
            await users.renew_my_free_access(req, admin, session)
        assert exc_adm.value.status_code == 400


def test_renew_free_endpoint_classified_in_billing_write_rate_limit_tier():
    settings = get_settings()
    tier, per_client, per_ip = RateLimitMiddleware._classify_route(
        "POST",
        "/api/v1/users/me/renew-free",
        {},
        settings,
        180,
    )
    assert tier == "billing_write"
    assert per_client <= 10
    assert per_ip >= 20

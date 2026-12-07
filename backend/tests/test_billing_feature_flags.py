"""Regression suite for progressive billing rollout feature flags.

Verifies `BILLING_MODE` (`hidden` | `beta` | `enabled`), `BILLING_BETA_EMAILS`,
`FREE_TRIAL_ENFORCED`, `FREE_MAX_TARGETS`, and `FREE_CAN_EXPORT_MP4` across
entitlements, targets, MP4 export gating, billing API endpoints, and poller/worker.
"""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.responses import Response

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import billing, recordings, targets, users
from apps.api.schemas import TargetCreate
from apps.worker.plan_expiry import enforce_expired_plans_once
from packages.core.plans import (
    FREE_TRIAL_DAYS,
    PLAN_EXPIRED,
    PLAN_FREE,
    default_trial_expires_at,
    is_billing_enabled_for_user,
    resolve_user_entitlements,
)
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Base,
    PaymentOrder,
    Platform,
    RecordingFile,
    RecordingSession,
    User,
    UserRecording,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _dummy_request(lang: str = "en"):
    req = MagicMock()
    req.state = SimpleNamespace(lang=lang, auth_type="api_key")
    req.headers = {}
    return req


def test_default_settings_hide_billing_and_keep_7d_2target_trial():
    fresh = Settings(env="development", secret_key="dev-secret", database_url="sqlite+aiosqlite:///:memory:")
    assert fresh.normalized_billing_mode == "hidden"
    assert fresh.free_trial_enforced is True
    assert fresh.free_max_targets == 2
    assert fresh.free_can_export_mp4_override is None


@pytest.mark.asyncio
async def test_hidden_mode_7d_trial_includes_mp4_export_and_expires_both(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "hidden")
    monkeypatch.setattr(settings, "free_trial_enforced", True)
    monkeypatch.setattr(settings, "free_max_targets", 2)
    monkeypatch.setattr(settings, "free_can_export_mp4", "")

    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        member = User(
            email=f"hidden_trial_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, member])
        await session.flush()

        req = _dummy_request("en")
        prof = await users.get_current_user_profile(req, member, session)
        assert prof.billing_enabled is False
        assert prof.billing_mode == "hidden"
        assert prof.free_trial_enforced is True
        assert prof.plan_tier == PLAN_FREE
        assert prof.is_trial is True
        assert prof.trial_days_remaining == FREE_TRIAL_DAYS
        assert prof.max_targets == 2
        assert prof.can_record is True
        assert prof.can_export_mp4 is True

        # Create 2 targets (allowed) + recording for MP4 export check
        t1 = await targets.create_target(
            TargetCreate(platform=plat.code, username=f"ht1_{uuid4().hex[:4]}"),
            req,
            session,
            member,
        )
        await targets.create_target(
            TargetCreate(platform=plat.code, username=f"ht2_{uuid4().hex[:4]}"),
            req,
            session,
            member,
        )

        # 3rd target exceeds 2-target limit with neutral message (no paid plan branding)
        with pytest.raises(HTTPException) as exc_quota:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"ht3_{uuid4().hex[:4]}"),
                req,
                session,
                member,
            )
        assert exc_quota.value.status_code == 400
        assert "quota exceeded" in str(exc_quota.value.detail).lower()
        assert "pro" not in str(exc_quota.value.detail).lower()

        rs = RecordingSession(target_id=t1.id, status="finished")
        session.add(rs)
        await session.flush()
        rf = RecordingFile(
            session_id=rs.id,
            storage_key=f"hidden/{uuid4().hex}/video.mp4",
            format="mp4",
            state="ready",
            file_size_bytes=2048,
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=member.id, recording_file_id=rf.id))
        await session.commit()

        # Active 7-day trial passes MP4 export gate when billing is hidden
        dl = await recordings.download_recording(rf.id, req, False, session, member)
        assert dl["url"]

        # Self-serve billing endpoints are blocked with 403 while billing is hidden
        with pytest.raises(HTTPException) as exc_order:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="polar"),
                req,
                member,
                session,
            )
        assert exc_order.value.status_code == 403

        with pytest.raises(HTTPException) as exc_portal:
            await billing.create_billing_portal_session(req, member)
        assert exc_portal.value.status_code == 403

        # After 7 days expire: BOTH recording & MP4 export stop, and messages do not mention Pro/Studio
        member.plan_expires_at = utc_now() - timedelta(minutes=5)
        await session.commit()

        ent_exp = resolve_user_entitlements(member, settings)
        assert ent_exp.plan_tier == PLAN_EXPIRED
        assert ent_exp.is_plan_expired is True
        assert ent_exp.can_record is False
        assert ent_exp.max_targets == 0
        assert ent_exp.can_export_mp4 is False

        with pytest.raises(HTTPException) as exc_exp_target:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"ht4_{uuid4().hex[:4]}"),
                req,
                session,
                member,
            )
        assert exc_exp_target.value.status_code == 403
        assert "pro or studio" not in str(exc_exp_target.value.detail).lower()

        with pytest.raises(HTTPException) as exc_exp_mp4:
            await recordings.create_export_job(rf.id, req, Response(), session, member)
        assert exc_exp_mp4.value.status_code == 403
        assert "pro" not in str(exc_exp_mp4.value.detail).lower()

    # Background sweeper pauses expired trial targets (runs in its own session_scope)
    paused_count = await enforce_expired_plans_once(settings)
    assert paused_count >= 2


@pytest.mark.asyncio
async def test_beta_mode_enables_billing_only_for_allowlisted_emails(monkeypatch):
    await _setup_db()
    settings = get_settings()
    beta_email = f"beta_{uuid4().hex[:6]}@ex.com"
    regular_email = f"regular_{uuid4().hex[:6]}@ex.com"
    monkeypatch.setattr(settings, "billing_mode", "beta")
    monkeypatch.setattr(settings, "billing_beta_emails", f" {beta_email.upper()} , other@ex.com ")
    monkeypatch.setattr(settings, "free_can_export_mp4", "")

    async with session_scope() as session:
        admin = User(email=f"admin_{uuid4().hex[:6]}@ex.com", role="owner")
        beta_user = User(
            email=beta_email,
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
        )
        regular_user = User(
            email=regular_email,
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
        )
        session.add_all([admin, beta_user, regular_user])
        await session.commit()

        assert is_billing_enabled_for_user(beta_user, settings) is True
        assert is_billing_enabled_for_user(regular_user, settings) is False
        assert is_billing_enabled_for_user(None, settings) is False

        # Regular user in beta mode still gets 7-day MP4 export and cannot access checkout
        ent_regular = resolve_user_entitlements(regular_user, settings)
        assert ent_regular.can_export_mp4 is True

        # Beta user sees real Pro paywall (can_export_mp4=False) and can reach checkout flow
        ent_beta = resolve_user_entitlements(beta_user, settings)
        assert ent_beta.can_export_mp4 is False

        req = _dummy_request("en")
        with pytest.raises(HTTPException) as exc_regular:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="polar"),
                req,
                regular_user,
                session,
            )
        assert exc_regular.value.status_code == 403

        # Beta user passes the billing_enabled gate (only fails with 503 if Polar keys unset)
        monkeypatch.setattr(settings, "polar_access_token", "")
        with pytest.raises(HTTPException) as exc_beta:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="polar"),
                req,
                beta_user,
                session,
            )
        assert exc_beta.value.status_code == 503

        # Admin billing summary remains operational regardless of billing_mode
        summary = await billing.get_admin_billing_summary(_admin=admin, db=session)
        assert summary.users.total_users >= 3

        # Pending order cancel is blocked for non-beta users, allowed for admin
        po = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=regular_user.id,
            plan_tier="pro",
            billing_cycle="monthly",
            amount_vnd=599,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            expires_at=utc_now() + timedelta(minutes=30),
        )
        session.add(po)
        await session.commit()

        with pytest.raises(HTTPException) as exc_cancel_regular:
            await billing.cancel_billing_order(po.order_code, regular_user, session)
        assert exc_cancel_regular.value.status_code == 403

        cancelled_by_admin = await billing.cancel_billing_order(po.order_code, admin, session)
        assert cancelled_by_admin.status == "cancelled"


@pytest.mark.asyncio
async def test_optional_overrides_for_mp4_quota_and_freemium_mode(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "hidden")
    monkeypatch.setattr(settings, "free_trial_enforced", False)
    monkeypatch.setattr(settings, "free_max_targets", 5)
    monkeypatch.setattr(settings, "free_can_export_mp4", "false")

    past_trial_user = User(
        email=f"freemium_{uuid4().hex[:6]}@ex.com",
        role="member",
        plan_tier=PLAN_FREE,
        plan_expires_at=utc_now() - timedelta(days=30),
    )
    ent = resolve_user_entitlements(past_trial_user, settings)
    assert ent.plan_tier == PLAN_FREE
    assert ent.is_plan_expired is False
    assert ent.is_trial is False
    assert ent.can_record is True
    assert ent.max_targets == 5
    assert ent.can_export_mp4 is False

    plans_out = await billing.get_billing_plans()
    assert plans_out.billing_mode == "hidden"
    assert plans_out.billing_enabled is False
    free_plan = next(p for p in plans_out.plans if p.id == PLAN_FREE)
    assert free_plan.max_targets == 5
    assert free_plan.can_export_mp4 is False
    assert free_plan.is_trial is False

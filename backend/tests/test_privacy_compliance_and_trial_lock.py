"""Regression tests for trial-only billing lock and Vietnam PDPL compliance controls.

Covers:
1) Trial-only mode (`BILLING_MODE=hidden`) hides paid tiers on `/api/v1/billing/plans`
   and blocks webhook upgrades (while still honoring refunds/revocations).
2) Explicit opt-in privacy consent recording (`POST /api/v1/users/me/consent`) with
   verifiable audit trail (Vietnam Law 91/2025/QH15 Art. 9).
3) Self-service data subject rights (`PATCH /api/v1/users/me`, `GET /api/v1/users/me/data-export`,
   `DELETE /api/v1/users/me`) including PII audit scrubbing and orphaned recording cleanup
   (Law 91/2025/QH15 Art. 10 & Decree 356/2025/ND-CP Art. 5).
4) Automated data minimization purge for long-expired inactive Free Trial accounts.
"""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import billing, targets, users
from apps.api.schemas import TargetCreate
from apps.worker.plan_expiry import purge_expired_trial_accounts_once
from packages.billing.providers import WebhookVerificationResult
from packages.core.plans import PLAN_FREE, PLAN_PRO, default_trial_expires_at
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    AuditLog,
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


def _dummy_request(lang: str = "vi"):
    req = MagicMock()
    req.state = SimpleNamespace(lang=lang, auth_type="google_oidc")
    req.headers = {"cf-connecting-ip": "203.0.113.42"}
    req.client = SimpleNamespace(host="203.0.113.42")
    return req


@pytest.mark.asyncio
async def test_hidden_billing_mode_hides_paid_plans_and_blocks_webhook_upgrades(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "hidden")
    monkeypatch.setattr(settings, "polar_access_token", "polar_oat_dummy")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo")

    # 1) Public /billing/plans exposes ONLY the free trial tier while hidden
    plans_out = await billing.get_billing_plans()
    assert plans_out.billing_mode == "hidden"
    assert plans_out.billing_enabled is False
    assert [p.id for p in plans_out.plans] == [PLAN_FREE]

    async with session_scope() as session:
        member = User(
            email=f"locked_trial_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(member)
        await session.flush()

        # 2) Polar order.paid webhook is blocked while BILLING_MODE=hidden
        paid_evt = WebhookVerificationResult(
            verified=True,
            is_configured=True,
            event_type="order.paid",
            webhook_id=f"wh_{uuid4().hex}",
            provider_tx_id=f"tx_{uuid4().hex}",
            subscription_id=f"sub_{uuid4().hex}",
            product_id="prod_pro_mo",
            plan_tier=PLAN_PRO,
            billing_cycle="monthly",
            currency="USD",
            paid_amount=599,
            customer_email=member.email,
            user_id=str(member.id),
        )
        res_paid = await billing._handle_polar_webhook(session, paid_evt, settings)
        assert res_paid.status == "billing_disabled"
        await session.refresh(member)
        assert member.plan_tier == PLAN_FREE

        # 3) Polar subscription.active webhook is also blocked while BILLING_MODE=hidden
        sub_evt = WebhookVerificationResult(
            verified=True,
            is_configured=True,
            event_type="subscription.active",
            webhook_id=f"wh_{uuid4().hex}",
            subscription_id=f"sub_{uuid4().hex}",
            subscription_status="active",
            product_id="prod_pro_mo",
            plan_tier=PLAN_PRO,
            billing_cycle="monthly",
            currency="USD",
            customer_email=member.email,
            user_id=str(member.id),
        )
        res_sub = await billing._handle_polar_webhook(session, sub_evt, settings)
        assert res_sub.status == "billing_disabled"
        await session.refresh(member)
        assert member.plan_tier == PLAN_FREE

        # 4) Even if an admin later switches to beta mode, non-beta users remain blocked
        monkeypatch.setattr(settings, "billing_mode", "beta")
        monkeypatch.setattr(settings, "billing_beta_emails", "vip@example.com")
        res_beta_blocked = await billing._handle_polar_webhook(session, paid_evt, settings)
        assert res_beta_blocked.status == "billing_disabled"
        await session.refresh(member)
        assert member.plan_tier == PLAN_FREE


@pytest.mark.asyncio
async def test_privacy_consent_and_self_service_data_rights(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "hidden")
    monkeypatch.setattr(settings, "privacy_policy_version", "2026-12-10")

    req = _dummy_request("vi")
    async with session_scope() as session:
        plat = Platform(code=f"tk_p_{uuid4().hex[:5]}", display_name="TikTok", adapter_class="dummy")
        member = User(
            email=f"pdpl_user_{uuid4().hex[:6]}@example.com",
            name="Old Name",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, member])
        await session.flush()
        member_id = member.id

        # 1) New regular user requires explicit privacy consent
        prof0 = await users.get_current_user_profile(req, member, session)
        assert prof0.privacy_consent_at is None
        assert prof0.requires_privacy_consent is True
        assert prof0.current_privacy_policy_version == "2026-12-10"

        # 2) Rejects accepted=False (silence / opt-out cannot count as consent)
        with pytest.raises(HTTPException) as exc_bad:
            await users.record_my_privacy_consent(
                users.PrivacyConsentIn(accepted=False),
                req,
                member,
                session,
            )
        assert exc_bad.value.status_code == 400

        # 3) Explicit opt-in records consent timestamp, version & auditable log
        prof1 = await users.record_my_privacy_consent(
            users.PrivacyConsentIn(
                accepted=True,
                policy_version="2026-12-10",
                purposes=["account_authentication", "service_operation"],
            ),
            req,
            member,
            session,
        )
        assert prof1.privacy_consent_at is not None
        assert prof1.privacy_policy_version == "2026-12-10"
        assert prof1.requires_privacy_consent is False

        # 4) Right to rectification: update own display name
        prof2 = await users.update_my_profile(
            users.SelfProfileUpdateIn(name="  Minh Nguyen  "),
            req,
            member,
            session,
        )
        assert prof2.name == "Minh Nguyen"

        # Add a watched target + recording to verify export & erasure cleanup
        t1 = await targets.create_target(
            TargetCreate(platform=plat.code, username=f"pdpl_ch_{uuid4().hex[:4]}"),
            req,
            session,
            member,
        )
        rs = RecordingSession(target_id=t1.id, status="finished")
        session.add(rs)
        await session.flush()
        rf = RecordingFile(
            session_id=rs.id,
            owner_user_id=member_id,
            storage_key=f"pdpl/{uuid4().hex}/index.m3u8",
            format="hls",
            state="ready",
            file_size_bytes=4096,
        )
        session.add(rf)
        await session.flush()
        rf_id = rf.id
        session.add(UserRecording(user_id=member_id, recording_file_id=rf_id))
        await session.commit()

        # 5) Right to access / portability: JSON export
        exported = await users.export_my_personal_data(member, session)
        assert exported.data_classification == "basic_personal_data_only"
        assert exported.profile["email"] == member.email
        assert exported.profile["name"] == "Minh Nguyen"
        assert exported.profile["privacy_policy_version"] == "2026-12-10"
        assert "api_key_hash" not in exported.profile
        assert len(exported.watched_channels) == 1
        assert len(exported.recordings) == 1
        assert len(exported.consent_history) >= 1

        # 6) Right to withdraw consent & self-delete requires explicit confirmation
        with pytest.raises(HTTPException) as exc_unconfirmed:
            await users.delete_my_account(
                users.SelfDeleteAccountIn(confirm=False, withdraw_consent=True),
                member,
                session,
            )
        assert exc_unconfirmed.value.status_code == 400

        del_res = await users.delete_my_account(
            users.SelfDeleteAccountIn(confirm=True, withdraw_consent=True),
            member,
            session,
        )
        assert del_res["ok"] is True
        assert del_res["deleted"] is True
        assert del_res["targets_detached"] == 1
        assert del_res["recordings_unlinked"] == 1
        assert del_res["orphaned_recordings_queued"] == 1

    # Verify user is permanently gone, orphaned recording queued for deletion, and audit logs have zero PII
    async with session_scope() as session:
        assert await session.get(User, member_id) is None
        rf_after = await session.get(RecordingFile, rf_id)
        assert rf_after is not None
        assert rf_after.owner_user_id is None
        assert rf_after.state == "deleting"
        remaining_user_logs = (
            await session.execute(select(AuditLog).where(AuditLog.user_id == member_id))
        ).scalars().all()
        assert remaining_user_logs == []
        erasure_logs = (
            await session.execute(
                select(AuditLog).where(AuditLog.action == "user.self_deleted_erasure")
            )
        ).scalars().all()
        assert len(erasure_logs) >= 1
        assert erasure_logs[-1].ip_address is None
        assert erasure_logs[-1].user_id is None


@pytest.mark.asyncio
async def test_expired_trial_auto_purge_minimization(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "free_trial_enforced", True)
    monkeypatch.setattr(settings, "expired_trial_purge_days", 30)

    now = utc_now()
    async with session_scope() as session:
        stale_trial = User(
            email=f"stale_trial_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=now - timedelta(days=35),
        )
        recent_expired = User(
            email=f"recent_exp_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=now - timedelta(days=5),
        )
        paid_history_user = User(
            email=f"paid_hist_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=now - timedelta(days=60),
        )
        session.add_all([stale_trial, recent_expired, paid_history_user])
        await session.flush()
        stale_id = stale_trial.id
        recent_id = recent_expired.id
        paid_hist_id = paid_history_user.id

        session.add(
            PaymentOrder(
                order_code=f"SK{uuid4().hex[:8].upper()}",
                user_id=paid_hist_id,
                plan_tier=PLAN_PRO,
                billing_cycle="monthly",
                amount_vnd=599,
                currency="USD",
                duration_days=30,
                status="paid",
                provider="polar",
                expires_at=now,
            )
        )
        await session.commit()

    purged = await purge_expired_trial_accounts_once(settings)
    assert purged >= 1

    async with session_scope() as session:
        assert await session.get(User, stale_id) is None
        assert await session.get(User, recent_id) is not None
        assert await session.get(User, paid_hist_id) is not None


def test_geo_block_middleware_blocks_vn_and_allows_signed_bypass(monkeypatch):
    import hashlib
    import hmac
    import time

    from fastapi.testclient import TestClient

    from apps.api.main import app

    settings = get_settings()
    monkeypatch.setattr(settings, "blocked_countries", "VN")
    # Simulate the Cloudflare Worker peer: only a trusted proxy may assert
    # CF-IPCountry. Direct (untrusted) origin traffic fails closed below.
    monkeypatch.setattr(settings, "trust_proxy_headers", True)
    monkeypatch.setattr(settings, "secret_key", "unit-test-geo-bypass-secret-32bytes!")

    with TestClient(app) as client:
        # Health endpoints remain exempt regardless of country
        h = client.get("/healthz", headers={"CF-IPCountry": "VN"})
        assert h.status_code == 200

        # The /api/healthz alias the deploy smoke test curls through the
        # gateway (no CF-IPCountry attached) must not fail closed either,
        # while a normal API path without a country signal still does.
        api_h = client.get("/api/healthz")
        assert api_h.status_code == 200
        no_country = client.get("/api/v1/billing/plans")
        assert no_country.status_code == 451

        # Non-VN visitors are allowed normally
        fr = client.get("/api/v1/billing/plans", headers={"CF-IPCountry": "FR"})
        assert fr.status_code != 451

        # Direct VN traffic without bypass is blocked with HTTP 451
        vn_blocked = client.get("/api/v1/billing/plans", headers={"CF-IPCountry": "VN"})
        assert vn_blocked.status_code == 451
        body = vn_blocked.json()
        assert body["code"] == "region_blocked"
        assert body["country"] == "VN"

        # Forged or stale bypass token stays blocked
        stale_ts = int(time.time()) - 300
        stale_sig = hmac.new(
            settings.secret_key.encode("utf-8"),
            f"geo-bypass:{stale_ts}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        vn_stale = client.get(
            "/api/v1/billing/plans",
            headers={"CF-IPCountry": "VN", "X-SK-Geo-Bypass": f"{stale_ts}.{stale_sig}"},
        )
        assert vn_stale.status_code == 451

        # Valid short-lived HMAC token from Cloudflare Worker bypasses cleanly
        fresh_ts = int(time.time())
        fresh_sig = hmac.new(
            settings.secret_key.encode("utf-8"),
            f"geo-bypass:{fresh_ts}".encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        vn_ok = client.get(
            "/api/v1/billing/plans",
            headers={"CF-IPCountry": "VN", "X-SK-Geo-Bypass": f"{fresh_ts}.{fresh_sig}"},
        )
        assert vn_ok.status_code != 451

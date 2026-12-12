"""Production security, Admin refund/revoke, target-cap enforcement, OPSEC, and tiered rate-limit tests."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from starlette.requests import Request

from apps.api.auth import ensure_not_suspended, generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.middleware import reset_rate_limit_state
from apps.api.routers import billing, overview, targets, users
from apps.api.schemas import (
    RecordingOut,
    SessionOut,
    TargetBulkCreate,
    TargetCreate,
    TargetUpdate,
    public_storage_tier,
    sanitize_public_error_text,
)
from packages.core.plans import PLAN_FREE, PLAN_PRO, PLAN_STUDIO, PLAN_UNLIMITED
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    AuditLog,
    Base,
    PaymentOrder,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


@pytest.fixture(autouse=True)
def _enable_billing_mode(monkeypatch):
    monkeypatch.setattr(get_settings(), "billing_mode", "enabled")


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _sign_polar(raw_body: bytes, secret: str) -> dict[str, str]:
    msg_id = f"msg_{uuid4().hex[:12]}"
    ts = str(int(time.time()))
    signed = f"{msg_id}.{ts}.".encode() + raw_body
    sig = base64.b64encode(hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()).decode(
        "ascii"
    )
    return {
        "Content-Type": "application/json",
        "webhook-id": msg_id,
        "webhook-timestamp": ts,
        "webhook-signature": f"v1,{sig}",
    }


def _make_req(body: bytes, headers: dict[str, str]) -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/billing/webhook/polar",
        "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers.items()],
    }
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, receive)


@pytest.mark.asyncio
async def test_admin_blocked_from_checkout_and_portal():
    await _setup_db()
    async with session_scope() as session:
        admin = User(
            email=f"adm_price_{uuid4().hex[:6]}@ex.com",
            role="admin",
            plan_tier=PLAN_UNLIMITED,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(admin)
        await session.commit()

        with pytest.raises(HTTPException) as exc_ord:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="polar"),
                user=admin,
                db=session,
            )
        assert exc_ord.value.status_code == 400

        with pytest.raises(HTTPException) as exc_portal:
            await billing.create_billing_portal_session(user=admin)
        assert exc_portal.value.status_code == 400


@pytest.mark.asyncio
async def test_refund_webhook_pauses_excess_targets_and_blocks_resume_bypass(monkeypatch):
    await _setup_db()
    settings = get_settings()
    secret = "polar_whs_abuse_cap_secret"
    monkeypatch.setattr(settings, "polar_webhook_secret", secret)
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "prod_studio_mo_cap")

    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        member = User(
            email=f"cap_member_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            plan_expires_at=utc_now() + timedelta(days=25),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, member])
        await session.flush()

        # User adds 5 active targets while on Studio
        created_targets: list[Target] = []
        base_time = utc_now() - timedelta(minutes=10)
        for i in range(5):
            tgt = Target(platform_id=plat.id, external_username=f"cap_ch_{i}_{uuid4().hex[:4]}", status="active")
            session.add(tgt)
            await session.flush()
            session.add(
                UserTarget(
                    user_id=member.id,
                    target_id=tgt.id,
                    status="active",
                    added_at=base_time + timedelta(seconds=i),
                )
            )
            created_targets.append(tgt)

        order = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=member.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=1499,
            currency="USD",
            duration_days=30,
            status="paid",
            provider="polar",
            provider_tx_id=f"polar:ord_{uuid4().hex[:8]}",
            paid_at=utc_now() - timedelta(hours=1),
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now() - timedelta(hours=1),
        )
        session.add(order)
        await session.commit()

        # Polar order.refunded arrives -> expires plan immediately and auto-pauses ALL 5 targets!
        refund_payload = json.dumps(
            {
                "type": "order.refunded",
                "data": {
                    "id": order.provider_tx_id.split("polar:", 1)[1],
                    "customer": {"email": member.email, "external_id": str(member.id)},
                },
            }
        ).encode("utf-8")
        res = await billing.billing_webhook(
            "polar", _make_req(refund_payload, _sign_polar(refund_payload, secret)), db=session
        )
        assert res.status == "revoked"

        await session.refresh(member)
        assert member.plan_tier == PLAN_FREE
        assert member.plan_expires_at is not None

        uts = (
            await session.execute(
                select(UserTarget)
                .where(UserTarget.user_id == member.id)
                .order_by(UserTarget.added_at.asc())
            )
        ).scalars().all()
        assert [ut.status for ut in uts] == ["paused", "paused", "paused", "paused", "paused"]

        # Attempting to manually re-enable any paused target after expiry must be blocked (403)
        # across PATCH, POST /targets, and POST /targets/bulk!
        req = MagicMock()
        req.state = SimpleNamespace(lang="en")
        with pytest.raises(HTTPException) as exc_resume:
            await targets.update_target(
                created_targets[2].id,
                TargetUpdate(enabled=True),
                req,
                session,
                member,
            )
        assert exc_resume.value.status_code == 403
        assert "expired" in str(exc_resume.value.detail).lower()

        with pytest.raises(HTTPException) as exc_post_reactivate:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=created_targets[2].external_username),
                req,
                session,
                member,
            )
        assert exc_post_reactivate.value.status_code == 403
        assert "expired" in str(exc_post_reactivate.value.detail).lower()

        with pytest.raises(HTTPException) as exc_bulk_reactivate:
            await targets.create_targets_bulk(
                TargetBulkCreate(
                    platform=plat.code,
                    usernames=[created_targets[2].external_username],
                ),
                req,
                session,
                member,
            )
        assert exc_bulk_reactivate.value.status_code == 403
        assert "expired" in str(exc_bulk_reactivate.value.detail).lower()


@pytest.mark.asyncio
async def test_admin_proactive_refund_revoke_suspend_and_summary(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_access_token", "polar_oat_admin_refund")
    monkeypatch.setattr(settings, "polar_sandbox", True)

    polar_calls: list[tuple[str, str, dict | None]] = []

    async def fake_get(self, url, params=None, headers=None):
        polar_calls.append(("GET", str(url), dict(params or {})))
        return httpx.Response(200, json={"items": [{"id": "sub_polar_live_99"}]})

    async def fake_delete(self, url, headers=None):
        polar_calls.append(("DELETE", str(url), None))
        return httpx.Response(200, json={"id": "sub_polar_live_99", "status": "revoked"})

    async def fake_post(self, url, headers=None, json=None):
        polar_calls.append(("POST", str(url), dict(json or {})))
        return httpx.Response(201, json={"id": "ref_polar_777", "status": "succeeded"})

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    monkeypatch.setattr(httpx.AsyncClient, "delete", fake_delete)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        admin = User(
            email=f"boss_{uuid4().hex[:6]}@ex.com",
            role="owner",
            plan_tier=PLAN_UNLIMITED,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        violator = User(
            email=f"violator_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_PRO,
            plan_expires_at=utc_now() + timedelta(days=28),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, admin, violator])
        await session.flush()

        t1 = Target(platform_id=plat.id, external_username=f"vio_{uuid4().hex[:6]}", status="active")
        session.add(t1)
        await session.flush()
        session.add(UserTarget(user_id=violator.id, target_id=t1.id, status="active"))

        # Add 1 real RecordingFile and 1 failed session with NO file + 1 deleted file
        s_ok = RecordingSession(target_id=t1.id, status="completed")
        s_del = RecordingSession(target_id=t1.id, status="completed")
        s_fail = RecordingSession(target_id=t1.id, status="failed")
        session.add_all([s_ok, s_del, s_fail])
        await session.flush()
        rf_ok = RecordingFile(
            session_id=s_ok.id,
            storage_key=f"rec/{uuid4().hex}/index.m3u8",
            format="hls",
            file_size_bytes=50_000,
            state="active",
        )
        rf_del = RecordingFile(
            session_id=s_del.id,
            storage_key=f"rec/{uuid4().hex}/del.m3u8",
            format="hls",
            file_size_bytes=12_000,
            state="deleted",
        )
        session.add_all([rf_ok, rf_del])
        await session.flush()
        session.add(UserRecording(user_id=violator.id, recording_file_id=rf_ok.id))

        order = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=violator.id,
            plan_tier=PLAN_PRO,
            billing_cycle="monthly",
            amount_vnd=599,
            currency="USD",
            duration_days=30,
            status="paid",
            provider="polar",
            provider_tx_id=f"polar:ord_real_{uuid4().hex[:6]}",
            paid_at=utc_now(),
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        session.add(order)
        await session.commit()

        # Verify accurate recordings_count in users.py (only 1 active file, NOT 2 sessions!)
        detail = await users.get_user_detail(str(violator.id), current_user=admin, db=session)
        assert detail.recordings_count == 1
        assert detail.paid_orders_count == 1

        # Verify overview_storage returns DB-wide top_targets
        ov = await overview.overview_storage(days=7, tz_offset_minutes=0, tz_offsets_minutes=[], db=session, user=violator)
        assert ov.storage_count == 1
        assert any(t.username == t1.external_username and t.bytes == 50_000 for t in ov.top_targets)

        # Admin summary before refund reflects paid USD revenue + Pro user
        summary_before = await billing.get_admin_billing_summary(_admin=admin, db=session)
        assert summary_before.net_revenue_usd_cents >= 599
        assert summary_before.users.pro_users >= 1

        # Admin executes proactive refund + subscription cancel + suspend!
        res = await billing.refund_billing_order(
            order.order_code,
            billing.AdminRefundIn(
                issue_gateway_refund=True,
                cancel_subscription=True,
                suspend_user=True,
                reason="fraudulent",
                comment="Abuse detected",
            ),
            admin=admin,
            db=session,
        )
        assert res.ok is True
        assert res.refunded is True
        assert res.refund_id == "ref_polar_777"
        assert res.subscription_cancelled is True
        assert res.user_suspended is True
        assert res.paused_targets_count == 1
        assert any(method == "DELETE" and "sub_polar_live_99" in url for method, url, _ in polar_calls)
        refund_call = next(
            (body for method, url, body in polar_calls if method == "POST" and "/v1/refunds/" in url),
            None,
        )
        assert refund_call is not None
        assert refund_call["amount"] == 599
        assert refund_call["reason"] == "fraudulent"

        await session.refresh(violator)
        await session.refresh(order)
        assert order.status == "refunded"
        assert order.refund_reason == "fraudulent"
        admin_note_before_webhook = order.note
        assert admin_note_before_webhook and "Abuse detected" in admin_note_before_webhook
        assert violator.plan_tier == PLAN_FREE
        assert violator.is_suspended is True

        # Polar order.refunded echo webhook MUST preserve admin's audit note & refund_reason
        monkeypatch.setattr(settings, "polar_webhook_secret", "polar_whs_echo_test")
        echo_payload = json.dumps(
            {
                "type": "order.refunded",
                "data": {
                    "id": order.provider_tx_id.split("polar:", 1)[1],
                    "customer": {"email": violator.email, "external_id": str(violator.id)},
                },
            }
        ).encode("utf-8")
        await billing.billing_webhook(
            "polar",
            _make_req(echo_payload, _sign_polar(echo_payload, "polar_whs_echo_test")),
            db=session,
        )
        await session.refresh(order)
        assert order.note == admin_note_before_webhook
        assert order.refund_reason == "fraudulent"

        # Delayed subscription.updated webhook MUST NOT re-upgrade a suspended user
        monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo_susp")
        sub_upd_payload = json.dumps(
            {
                "type": "subscription.updated",
                "data": {
                    "id": "sub_polar_live_99",
                    "status": "active",
                    "product_id": "prod_pro_mo_susp",
                    "customer": {"email": violator.email, "external_id": str(violator.id)},
                },
            }
        ).encode("utf-8")
        sub_res = await billing.billing_webhook(
            "polar",
            _make_req(sub_upd_payload, _sign_polar(sub_upd_payload, "polar_whs_echo_test")),
            db=session,
        )
        assert sub_res.status == "suspended_ignored"
        await session.refresh(violator)
        assert violator.plan_tier == PLAN_FREE
        assert violator.is_suspended is True

        # Suspended user is blocked from mutations & playback
        with pytest.raises(HTTPException) as exc_susp:
            ensure_not_suspended(violator, "vi")
        assert exc_susp.value.status_code == 403

        # AuditLog entry persisted
        audit_row = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.action == "billing.admin_refund_and_revoke",
                    AuditLog.resource_id == order.order_code,
                )
            )
        ).scalar_one_or_none()
        assert audit_row is not None


@pytest.mark.asyncio
async def test_telegram_opsec_public_schemas_and_rbac(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")

    assert public_storage_tier("telegram") == "cloud"
    assert public_storage_tier("s3") == "cloud"
    assert public_storage_tier("local") == "local"

    scrubbed = sanitize_public_error_text(
        "Telegram API failed at https://api.telegram.org/bot123456:SECRET_XYZ/getFile "
        "via telegram-bot-api /var/lib/telegram-bot-api/foo Telethon FloodWaitError tg_cache sendDocument"
    )
    assert scrubbed is not None
    for forbidden in (
        "telegram",
        "123456:SECRET_XYZ",
        "telethon",
        "tg_cache",
        "floodwait",
        "senddocument",
        "getfile",
        "bot-api",
    ):
        assert forbidden not in scrubbed.lower()

    fake_file = SimpleNamespace(
        id=uuid4(),
        session_id=uuid4(),
        storage_key="k/index.m3u8",
        thumbnail_key=None,
        file_size_bytes=1024,
        duration_seconds=10,
        resolution="1080p",
        video_codec="h264",
        audio_codec="aac",
        format="hls",
        state="active",
        delete_progress_done=0,
        delete_progress_total=0,
        delete_error="Telegram 429 flood wait",
        created_at=utc_now(),
    )
    rec_out = RecordingOut.from_model(fake_file)
    assert rec_out.storage_tier == "cloud"
    assert "telegram" not in (rec_out.delete_error or "").lower()

    fake_sess = SimpleNamespace(
        id=uuid4(),
        target_id=uuid4(),
        status="failed",
        room_external_id="1",
        title="t",
        worker_id="w",
        started_at=utc_now(),
        ended_at=utc_now(),
        heartbeat_at=utc_now(),
        quality="source",
        error_message="upload to telegram-bot-api failed",
        created_at=utc_now(),
    )
    sess_out = SessionOut.from_model(fake_sess)
    assert "telegram" not in (sess_out.error_message or "").lower()

    # Regular member must receive 403 on /api/v1/users/me/storage
    member_key = generate_api_key()
    async with session_scope() as session:
        member = User(
            email=f"opsec_mem_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(member_key),
        )
        session.add(member)
        await session.commit()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.get(
            "/api/v1/users/me/storage",
            headers={"Authorization": f"Bearer {member_key}"},
        )
        assert resp.status_code == 403


@pytest.mark.asyncio
async def test_tiered_rate_limiter_billing_auth_and_exemptions(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_api_requests_per_minute", 180)
    monkeypatch.setattr(settings, "rate_limit_billing_write_per_minute", 3)
    monkeypatch.setattr(settings, "rate_limit_billing_webhook_per_minute", 2)
    monkeypatch.setattr(settings, "rate_limit_auth_failures_per_minute", 4)
    monkeypatch.setattr(settings, "billing_queue_relay_secret", "relay-secret-xyz")
    monkeypatch.setattr(settings, "polar_access_token", "")
    monkeypatch.setattr(settings, "polar_webhook_secret", "polar_whs_rl")

    member_key = generate_api_key()
    async with session_scope() as session:
        member = User(
            email=f"rl_mem_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(member_key),
        )
        session.add(member)
        await session.commit()

    reset_rate_limit_state()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 1. Billing write tier enforces tight 3/min limit + RFC headers
        for _ in range(3):
            r = await client.post(
                "/api/v1/billing/orders",
                headers={
                    "Authorization": f"Bearer {member_key}",
                    "X-Forwarded-For": "198.51.100.10",
                },
                json={"plan_tier": "pro", "billing_cycle": "monthly", "provider": "polar"},
            )
            assert r.status_code == 503  # unconfigured Polar, NOT 429
            assert r.headers.get("x-ratelimit-limit") == "3"

        r_blocked = await client.post(
            "/api/v1/billing/orders",
            headers={
                "Authorization": f"Bearer {member_key}",
                "X-Forwarded-For": "198.51.100.10",
            },
            json={"plan_tier": "pro", "billing_cycle": "monthly", "provider": "polar"},
        )
        assert r_blocked.status_code == 429
        assert r_blocked.headers.get("retry-after") is not None
        assert r_blocked.headers.get("x-ratelimit-remaining") == "0"

        # 2. Direct webhook hits capped at 2/min; verified Queue Relay gets high allowance
        for _ in range(2):
            r_wh = await client.post(
                "/api/v1/billing/webhook/polar",
                headers={"X-Forwarded-For": "198.51.100.20"},
                content=b"{}",
            )
            assert r_wh.status_code == 401
        r_wh_429 = await client.post(
            "/api/v1/billing/webhook/polar",
            headers={"X-Forwarded-For": "198.51.100.20"},
            content=b"{}",
        )
        assert r_wh_429.status_code == 429

        for _ in range(5):
            r_relay = await client.post(
                "/api/v1/billing/webhook/polar",
                headers={
                    "X-Forwarded-For": "198.51.100.21",
                    "X-SK-Queue-Relay": "1",
                    "X-SK-Queue-Relay-Secret": "relay-secret-xyz",
                },
                content=b"{}",
            )
            assert r_relay.status_code == 401  # never 429 under trusted relay

        # 3. Repeated 401 auth brute-force triggers 429 lockout at 4 failures
        for _ in range(4):
            r_bad = await client.get(
                "/api/v1/users/me",
                headers={
                    "Authorization": f"Bearer invalid_{uuid4().hex}",
                    "X-Forwarded-For": "198.51.100.30",
                },
            )
            assert r_bad.status_code == 401
        r_lockout = await client.get(
            "/api/v1/users/me",
            headers={
                "Authorization": f"Bearer invalid_{uuid4().hex}",
                "X-Forwarded-For": "198.51.100.30",
            },
        )
        assert r_lockout.status_code == 429
        assert "failed authentication" in r_lockout.json()["detail"].lower()

        # 4. /api/healthz is exempted from rate limiting
        for _ in range(6):
            r_hz = await client.get(
                "/api/healthz",
                headers={"X-Forwarded-For": "198.51.100.30"},
            )
            assert r_hz.status_code == 200

        # 5. seek-hint uses an isolated bucket so scrubbing never starves general API routes
        monkeypatch.setattr(settings, "rate_limit_api_requests_per_minute", 2)
        reset_rate_limit_state()
        seek_rec_id = uuid4()
        for _ in range(4):
            r_hint = await client.post(
                f"/api/v1/recordings/{seek_rec_id}/seek-hint?time_seconds=120",
                headers={
                    "Authorization": f"Bearer {member_key}",
                    "X-Forwarded-For": "198.51.100.40",
                },
            )
            assert r_hint.status_code == 404  # unknown recording, NOT 429 (limit=4 when general=2)
            assert r_hint.headers.get("x-ratelimit-limit") == "4"
        r_hint_429 = await client.post(
            f"/api/v1/recordings/{seek_rec_id}/seek-hint?time_seconds=180",
            headers={
                "Authorization": f"Bearer {member_key}",
                "X-Forwarded-For": "198.51.100.40",
            },
        )
        assert r_hint_429.status_code == 429
        # General API endpoints for the SAME user + IP remain completely unaffected!
        r_me = await client.get(
            "/api/v1/users/me",
            headers={
                "Authorization": f"Bearer {member_key}",
                "X-Forwarded-For": "198.51.100.40",
            },
        )
        assert r_me.status_code == 200


@pytest.mark.asyncio
async def test_suspended_user_delayed_order_paid_does_not_upgrade_and_writes_audit_log(monkeypatch):
    await _setup_db()
    settings = get_settings()
    secret = "polar_whs_susp_paid_secret"
    monkeypatch.setattr(settings, "polar_webhook_secret", secret)
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo_susp_paid")

    async with session_scope() as session:
        susp_user = User(
            email=f"susp_paid_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            is_suspended=True,
            suspended_reason="Banned for abuse",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(susp_user)
        await session.flush()

        pending = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=susp_user.id,
            plan_tier=PLAN_PRO,
            billing_cycle="monthly",
            amount_vnd=599,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        session.add(pending)
        await session.commit()

        paid_payload = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_susp_{uuid4().hex[:8]}",
                    "product_id": "prod_pro_mo_susp_paid",
                    "net_amount": 599,
                    "subtotal_amount": 599,
                    "currency": "usd",
                    "metadata": {
                        "order_code": pending.order_code,
                        "user_id": str(susp_user.id),
                        "plan_tier": "pro",
                        "billing_cycle": "monthly",
                    },
                    "customer": {"email": susp_user.email, "external_id": str(susp_user.id)},
                },
            }
        ).encode("utf-8")

        res = await billing.billing_webhook(
            "polar",
            _make_req(paid_payload, _sign_polar(paid_payload, secret)),
            db=session,
        )
        assert res.status == "paid"

        await session.refresh(susp_user)
        await session.refresh(pending)
        assert pending.status == "paid"
        assert susp_user.plan_tier == PLAN_FREE
        assert susp_user.plan_expires_at is not None
        assert susp_user.is_suspended is True

        audit_row = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.action == "billing.suspended_user_payment_received",
                    AuditLog.resource_id == pending.order_code,
                )
            )
        ).scalar_one_or_none()
        assert audit_row is not None

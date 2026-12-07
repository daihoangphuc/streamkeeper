"""Tests for Polar.sh USD billing, Studio tier, Cloudflare Queue relay, and legacy adapters."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from datetime import timedelta
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select
from starlette.requests import Request

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import billing
from packages.core.plans import (
    FREE_MAX_TARGETS,
    PLAN_FREE,
    PLAN_PRO,
    PLAN_STUDIO,
    PLAN_UNLIMITED,
    PRO_MAX_TARGETS,
    STUDIO_MAX_TARGETS,
)
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import Base, PaymentOrder, User
from packages.db.session import engine, ensure_schema_compatibility, session_scope


@pytest.fixture(autouse=True)
def _enable_billing_mode(monkeypatch):
    monkeypatch.setattr(get_settings(), "billing_mode", "enabled")


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _make_json_request(
    body: bytes,
    headers: dict[str, str] | None = None,
    path: str = "/api/v1/billing/webhook/polar",
) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "method": "POST",
        "path": path,
        "headers": raw_headers,
    }
    sent = False

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, receive)


def _sign_polar_webhook(
    raw_body: bytes,
    secret: str,
    *,
    webhook_id: str | None = None,
    timestamp: int | None = None,
    use_base64_decoded_key: bool = False,
) -> dict[str, str]:
    msg_id = webhook_id or f"msg_{uuid4().hex[:12]}"
    ts = str(int(time.time()) if timestamp is None else timestamp)
    signed = f"{msg_id}.{ts}.".encode() + raw_body
    if use_base64_decoded_key:
        raw_b64 = secret.split("_", 1)[1]
        key_bytes = base64.b64decode(raw_b64 + "=" * (-len(raw_b64) % 4))
    else:
        key_bytes = secret.encode("utf-8")
    sig = base64.b64encode(hmac.new(key_bytes, signed, hashlib.sha256).digest()).decode("ascii")
    return {
        "Content-Type": "application/json",
        "webhook-id": msg_id,
        "webhook-timestamp": ts,
        "webhook-signature": f"v1,{sig}",
    }


@pytest.mark.asyncio
async def test_get_billing_plans_returns_usd_polar_and_studio_cap(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_access_token", "")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "")
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "")

    res = await billing.get_billing_plans()
    assert res.currency == "USD"
    assert res.primary_provider == "polar"
    assert res.polar_configured is False
    by_id = {p.id: p for p in res.plans}
    assert set(by_id.keys()) == {PLAN_FREE, PLAN_PRO, PLAN_STUDIO}
    assert PLAN_UNLIMITED not in by_id
    assert by_id[PLAN_FREE].max_targets == FREE_MAX_TARGETS
    assert by_id[PLAN_PRO].max_targets == PRO_MAX_TARGETS
    assert by_id[PLAN_STUDIO].max_targets == STUDIO_MAX_TARGETS
    assert by_id[PLAN_PRO].prices_usd_cents == {"monthly": 599, "quarterly": 1499, "yearly": 4999}
    assert by_id[PLAN_STUDIO].prices_usd_cents == {
        "monthly": 1499,
        "quarterly": 3799,
        "yearly": 12999,
    }

    monkeypatch.setattr(settings, "polar_access_token", "polar_oat_live_123")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo")
    res_ready = await billing.get_billing_plans()
    assert res_ready.polar_configured is True


@pytest.mark.asyncio
async def test_polar_checkout_creation_and_unconfigured_503(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_access_token", "")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "")
    monkeypatch.setattr(settings, "polar_product_studio_yearly", "")

    async with session_scope() as session:
        member = User(
            email=f"polar_buyer_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(member)
        await session.commit()

        # Missing token/product -> fail-closed 503
        with pytest.raises(HTTPException) as exc_503:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="polar"),
                user=member,
                db=session,
            )
        assert exc_503.value.status_code == 503

        # Configure Polar sandbox + product and mock httpx.AsyncClient.post
        monkeypatch.setattr(settings, "polar_access_token", "polar_oat_test_token")
        monkeypatch.setattr(settings, "polar_sandbox", True)
        monkeypatch.setattr(
            settings,
            "polar_success_url",
            "https://streamkeeper.dpdns.org/pricing?checkout=success&order={ORDER_CODE}",
        )
        monkeypatch.setattr(settings, "polar_product_studio_yearly", "prod_studio_yr_999")

        captured: dict[str, object] = {}

        async def fake_post(self, url, headers=None, json=None):
            captured["url"] = str(url)
            captured["headers"] = dict(headers or {})
            captured["json"] = dict(json or {})
            return httpx.Response(
                201,
                json={
                    "id": "chk_polar_abc123",
                    "url": "https://sandbox-checkout.polar.sh/chk_polar_abc123",
                    "status": "open",
                },
            )

        monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

        order = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="studio", billing_cycle="yearly", provider="polar"),
            user=member,
            db=session,
        )
        assert captured["url"] == "https://sandbox-api.polar.sh/v1/checkouts/"
        assert captured["headers"]["Authorization"] == "Bearer polar_oat_test_token"
        assert captured["json"]["products"] == ["prod_studio_yr_999"]
        assert captured["json"]["customer_email"] == member.email
        assert captured["json"]["metadata"]["order_code"] == order.order_code
        assert captured["json"]["metadata"]["plan_tier"] == PLAN_STUDIO
        assert order.order_code in captured["json"]["success_url"]

        assert order.provider == "polar"
        assert order.currency == "USD"
        assert order.amount_cents == 12999
        assert order.duration_days == 365
        assert order.checkout_url == "https://sandbox-checkout.polar.sh/chk_polar_abc123"

        fetched = await billing.get_billing_order(order.order_code, user=member, db=session)
        assert fetched.checkout_url == "https://sandbox-checkout.polar.sh/chk_polar_abc123"


@pytest.mark.asyncio
async def test_polar_webhook_signatures_queue_relay_renewal_and_revoke(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_webhook_secret", "")
    monkeypatch.setattr(settings, "billing_queue_relay_secret", "queue-relay-secret-32chars")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo_1")
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "prod_studio_mo_1")

    # 1. Fail-closed 503 when POLAR_WEBHOOK_SECRET is unset
    async with session_scope() as session:
        with pytest.raises(HTTPException) as exc_503:
            await billing.billing_webhook("polar", _make_json_request(b"{}"), db=session)
        assert exc_503.value.status_code == 503

    polar_secret = "polar_whs_test_secret_value_abc"
    monkeypatch.setattr(settings, "polar_webhook_secret", polar_secret)

    async with session_scope() as session:
        user = User(
            email=f"polar_sub_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(user)
        await session.flush()

        # Seed an initial pending Polar order (and even expire it to prove paid Polar webhook still fulfills)
        order = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=user.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=1499,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            checkout_url="https://checkout.polar.sh/chk_1",
            expires_at=utc_now() - timedelta(minutes=5),
            created_at=utc_now() - timedelta(minutes=35),
        )
        session.add(order)
        await session.commit()

        paid_payload = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_polar_{uuid4().hex[:8]}",
                    "subtotal_amount": 1499,
                    "currency": "usd",
                    "billing_reason": "subscription_create",
                    "product_id": "prod_studio_mo_1",
                    "customer": {"email": user.email, "external_id": str(user.id)},
                    "metadata": {
                        "order_code": order.order_code,
                        "user_id": str(user.id),
                        "plan_tier": PLAN_STUDIO,
                        "billing_cycle": "monthly",
                    },
                },
            }
        ).encode("utf-8")

        # 2. Bad signature -> 401
        bad_headers = _sign_polar_webhook(paid_payload, "wrong-secret")
        with pytest.raises(HTTPException) as exc_401:
            await billing.billing_webhook(
                "polar", _make_json_request(paid_payload, headers=bad_headers), db=session
            )
        assert exc_401.value.status_code == 401

        # 3. Delayed timestamp (20 min old) WITHOUT trusted queue relay -> 401
        old_ts = int(time.time()) - 1200
        old_headers = _sign_polar_webhook(paid_payload, polar_secret, timestamp=old_ts)
        with pytest.raises(HTTPException) as exc_stale:
            await billing.billing_webhook(
                "polar", _make_json_request(paid_payload, headers=old_headers), db=session
            )
        assert exc_stale.value.status_code == 401

        # 4. Same 20-min-old webhook WITH verified Cloudflare Queue Relay secret -> PAID!
        relay_headers = {
            **old_headers,
            "X-SK-Queue-Relay": "1",
            "X-SK-Queue-Relay-Secret": "queue-relay-secret-32chars",
        }
        res_paid = await billing.billing_webhook(
            "polar", _make_json_request(paid_payload, headers=relay_headers), db=session
        )
        assert res_paid.status == "paid"
        assert res_paid.order_code == order.order_code

        await session.refresh(user)
        assert user.plan_tier == PLAN_STUDIO
        first_exp = as_utc(user.plan_expires_at)
        assert first_exp is not None
        assert first_exp > utc_now() + timedelta(days=29)

        # 5. Duplicate delivery (Cloudflare Queues at-least-once) -> idempotent already_paid
        res_dup = await billing.billing_webhook(
            "polar", _make_json_request(paid_payload, headers=relay_headers), db=session
        )
        assert res_dup.status == "already_paid"
        await session.refresh(user)
        assert as_utc(user.plan_expires_at) == first_exp

        # 6. Recurring subscription renewal (`subscription_cycle`) using Standard Webhooks `whsec_` base64 secret
        raw_key_bytes = b"0123456789abcdef0123456789abcdef"
        whsec_secret = "whsec_" + base64.b64encode(raw_key_bytes).decode("ascii")
        monkeypatch.setattr(settings, "polar_webhook_secret", whsec_secret)

        renewal_payload = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_renew_{uuid4().hex[:8]}",
                    "subtotal_amount": 1499,
                    "currency": "usd",
                    "billing_reason": "subscription_cycle",
                    "product_id": "prod_studio_mo_1",
                    "customer": {"email": user.email, "external_id": str(user.id)},
                    "metadata": {
                        "order_code": order.order_code,  # original month-1 code copied onto subscription
                        "user_id": str(user.id),
                        "plan_tier": PLAN_STUDIO,
                        "billing_cycle": "monthly",
                    },
                },
            }
        ).encode("utf-8")
        whsec_headers = _sign_polar_webhook(
            renewal_payload, whsec_secret, use_base64_decoded_key=True
        )
        res_renew = await billing.billing_webhook(
            "polar", _make_json_request(renewal_payload, headers=whsec_headers), db=session
        )
        assert res_renew.status == "paid"
        assert res_renew.order_code != order.order_code

        await session.refresh(user)
        extended_exp = as_utc(user.plan_expires_at)
        assert extended_exp is not None
        assert extended_exp >= first_exp + timedelta(days=29)

        # 7. subscription.revoked expires non-admin user immediately (no free-forever fallback)
        revoke_payload = json.dumps(
            {
                "type": "subscription.revoked",
                "data": {
                    "id": f"sub_{uuid4().hex[:8]}",
                    "status": "canceled",
                    "customer": {"email": user.email, "external_id": str(user.id)},
                },
            }
        ).encode("utf-8")
        revoke_headers = _sign_polar_webhook(
            revoke_payload, whsec_secret, use_base64_decoded_key=True
        )
        res_revoke = await billing.billing_webhook(
            "polar", _make_json_request(revoke_payload, headers=revoke_headers), db=session
        )
        assert res_revoke.status == "revoked"
        await session.refresh(user)
        assert user.plan_tier == PLAN_FREE
        assert user.plan_expires_at is not None
        assert as_utc(user.plan_expires_at) <= utc_now()


@pytest.mark.asyncio
async def test_create_manual_order_and_admin_confirm_idempotent(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_bank_bin", "970422")
    monkeypatch.setattr(settings, "billing_bank_account", "123456789")
    monkeypatch.setattr(settings, "billing_bank_account_name", "STREAMKEEPER")

    async with session_scope() as session:
        member = User(
            email=f"member_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        admin = User(
            email=f"admin_{uuid4().hex[:6]}@ex.com",
            role="admin",
            plan_tier=PLAN_UNLIMITED,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([member, admin])
        await session.flush()

        order = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="manual"),
            user=member,
            db=session,
        )
        assert order.order_code.startswith("SK")
        assert len(order.order_code) == 10
        assert order.status == "pending"
        assert order.amount_vnd == 99_000
        assert order.duration_days == 30

        # Owner can fetch their order
        fetched = await billing.get_billing_order(order.order_code, user=member, db=session)
        assert fetched.order_code == order.order_code

        # Admin confirms -> upgrades member to pro for 30 days
        confirmed = await billing.confirm_billing_order(
            order.order_code,
            body=billing.ConfirmOrderIn(provider_tx_id="TX-001", note="Manual check"),
            admin=admin,
            db=session,
        )
        assert confirmed.status == "paid"
        assert confirmed.provider_tx_id == "TX-001"

        await session.refresh(member)
        assert member.plan_tier == PLAN_PRO
        first_expiry = as_utc(member.plan_expires_at)
        assert first_expiry is not None
        assert first_expiry > utc_now() + timedelta(days=29)

        # Re-confirming the same order is idempotent (does not double-add days)
        confirmed_again = await billing.confirm_billing_order(
            order.order_code,
            body=None,
            admin=admin,
            db=session,
        )
        assert confirmed_again.status == "paid"
        await session.refresh(member)
        assert as_utc(member.plan_expires_at) == first_expiry

        # Renewing Pro early extends from existing expiry (+90 days)
        renew_order = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="quarterly", provider="manual"),
            user=member,
            db=session,
        )
        await billing.confirm_billing_order(
            renew_order.order_code,
            body=None,
            admin=admin,
            db=session,
        )
        await session.refresh(member)
        extended_expiry = as_utc(member.plan_expires_at)
        assert extended_expiry is not None
        assert extended_expiry >= first_expiry + timedelta(days=89)


@pytest.mark.asyncio
async def test_legacy_webhook_expiry_duplicate_tx_and_payos_hmac(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_webhook_secret", "payos-checksum-key")
    monkeypatch.setattr(settings, "billing_order_ttl_seconds", 600)

    async with session_scope() as session:
        user = User(
            email=f"exp_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(user)
        await session.flush()

        # 1. Expired legacy order cannot be auto-fulfilled by webhook
        order_exp = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="vietqr"),
            user=user,
            db=session,
        )
        row_exp = (
            await session.execute(
                select(PaymentOrder).where(PaymentOrder.order_code == order_exp.order_code)
            )
        ).scalar_one()
        row_exp.expires_at = utc_now() - timedelta(seconds=5)
        await session.commit()

        req_exp = _make_json_request(
            f'{{"content":"{order_exp.order_code}","transferAmount":99000,"referenceCode":"TX-EXP-1"}}'.encode(),
            headers={"Authorization": "Apikey payos-checksum-key"},
            path="/api/v1/billing/webhook/sepay",
        )
        res_exp = await billing.billing_webhook("sepay", req_exp, db=session)
        assert res_exp.status == "expired"

        # 2. PayOS HMAC-SHA256 signature verification on Studio tier
        order_payos = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="studio", billing_cycle="monthly", provider="payos"),
            user=user,
            db=session,
        )
        data_obj = {
            "amount": 299000,
            "description": f"Thanh toan {order_payos.order_code}",
            "reference": "PAYOS-TX-777",
        }
        canonical = "&".join(f"{k}={data_obj[k]}" for k in sorted(data_obj.keys()))
        good_sig = hmac.new(
            b"payos-checksum-key", canonical.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        bad_payload = json.dumps({"data": data_obj, "signature": "deadbeef"}).encode()
        with pytest.raises(HTTPException) as exc_sig:
            await billing.billing_webhook(
                "payos",
                _make_json_request(bad_payload, path="/api/v1/billing/webhook/payos"),
                db=session,
            )
        assert exc_sig.value.status_code == 401

        good_payload = json.dumps({"data": data_obj, "signature": good_sig}).encode()
        res_payos = await billing.billing_webhook(
            "payos",
            _make_json_request(good_payload, path="/api/v1/billing/webhook/payos"),
            db=session,
        )
        assert res_payos.status == "paid"

        # 3. Replaying the exact same provider_tx_id on a DIFFERENT order -> duplicate_tx
        order_dup = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="vietqr"),
            user=user,
            db=session,
        )
        replay_body = (
            f'{{"content":"{order_dup.order_code}","transferAmount":99000,"referenceCode":"PAYOS-TX-777"}}'
        ).encode()
        res_dup = await billing.billing_webhook(
            "sepay",
            _make_json_request(
                replay_body,
                headers={"Authorization": "Apikey payos-checksum-key"},
                path="/api/v1/billing/webhook/sepay",
            ),
            db=session,
        )
        assert res_dup.status == "duplicate_tx"


@pytest.mark.asyncio
async def test_webhook_body_limit_and_pending_order_spam_cap(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_webhook_secret", "polar_whs_cap_secret")

    # 1. Oversized webhook payload (> 64 KiB) -> 413
    oversized = b"{" + b"a" * 70_000 + b"}"
    req_big = _make_json_request(
        oversized,
        headers=_sign_polar_webhook(oversized, "polar_whs_cap_secret"),
    )
    async with session_scope() as session:
        with pytest.raises(HTTPException) as exc_413:
            await billing.billing_webhook("polar", req_big, db=session)
        assert exc_413.value.status_code == 413

    # 2. Creating more than 5 active pending orders for the same user -> 429
    async with session_scope() as session:
        spammer = User(
            email=f"spam_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(spammer)
        await session.flush()

        for _ in range(5):
            created = await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="manual"),
                user=spammer,
                db=session,
            )
            assert created.status == "pending"

        with pytest.raises(HTTPException) as exc_429:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="manual"),
                user=spammer,
                db=session,
            )
        assert exc_429.value.status_code == 429


@pytest.mark.asyncio
async def test_polar_portal_active_sub_guard_cancel_order_and_subscription_updated(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "polar_access_token", "polar_oat_portal_test")
    monkeypatch.setattr(settings, "polar_webhook_secret", "polar_whs_portal_secret")
    monkeypatch.setattr(settings, "polar_sandbox", True)
    monkeypatch.setattr(
        settings,
        "polar_success_url",
        "https://streamkeeper.dpdns.org/pricing?checkout=success&order={ORDER_CODE}",
    )
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro_mo_portal")
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "prod_studio_mo_portal")

    async with session_scope() as session:
        subscriber = User(
            email=f"polar_sub_portal_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_PRO,
            plan_expires_at=utc_now() + timedelta(days=28),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        other_user = User(
            email=f"other_cancel_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([subscriber, other_user])
        await session.flush()

        paid_order = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=subscriber.id,
            plan_tier=PLAN_PRO,
            billing_cycle="monthly",
            amount_vnd=599,
            currency="USD",
            duration_days=30,
            status="paid",
            provider="polar",
            provider_tx_id=f"polar:ord_{uuid4().hex[:8]}",
            paid_at=utc_now() - timedelta(days=2),
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now() - timedelta(days=2),
        )
        abandoned_pending = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=subscriber.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=1499,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            checkout_url="https://sandbox-checkout.polar.sh/abandoned",
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        session.add_all([paid_order, abandoned_pending])
        await session.commit()

        # 1. Active Polar subscriber calling POST /orders -> 409 Conflict (must use Portal)
        with pytest.raises(HTTPException) as exc_409:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="studio", billing_cycle="monthly", provider="polar"),
                user=subscriber,
                db=session,
            )
        assert exc_409.value.status_code == 409

        # 2. Cancel abandoned pending order works; cancelling paid order -> 409; other user -> 404
        with pytest.raises(HTTPException) as exc_other:
            await billing.cancel_billing_order(
                abandoned_pending.order_code, user=other_user, db=session
            )
        assert exc_other.value.status_code == 404

        cancelled = await billing.cancel_billing_order(
            abandoned_pending.order_code, user=subscriber, db=session
        )
        assert cancelled.status == "cancelled"
        assert cancelled.checkout_url is None

        with pytest.raises(HTTPException) as exc_paid:
            await billing.cancel_billing_order(
                paid_order.order_code, user=subscriber, db=session
            )
        assert exc_paid.value.status_code == 409

        # 3. Customer Portal session calls POST /v1/customer-sessions/
        portal_captured: dict[str, object] = {}

        async def fake_portal_post(self, url, headers=None, json=None):
            portal_captured["url"] = str(url)
            portal_captured["headers"] = dict(headers or {})
            portal_captured["json"] = dict(json or {})
            return httpx.Response(
                201,
                json={
                    "token": "polar_cst_123",
                    "customer_portal_url": "https://sandbox.polar.sh/streamkeeper/portal?token=polar_cst_123",
                },
            )

        monkeypatch.setattr(httpx.AsyncClient, "post", fake_portal_post)
        portal_res = await billing.create_billing_portal_session(user=subscriber)
        assert portal_captured["url"] == "https://sandbox-api.polar.sh/v1/customer-sessions/"
        assert portal_captured["json"]["external_customer_id"] == str(subscriber.id)
        assert portal_captured["json"]["return_url"] == "https://streamkeeper.dpdns.org/pricing"
        assert portal_res.portal_url.startswith("https://sandbox.polar.sh/streamkeeper/portal")

        # Missing customer_sessions:write scope -> 502 with clear hint
        async def fake_portal_403(self, url, headers=None, json=None):
            return httpx.Response(403, json={"detail": "Insufficient scope"})

        monkeypatch.setattr(httpx.AsyncClient, "post", fake_portal_403)
        with pytest.raises(HTTPException) as exc_scope:
            await billing.create_billing_portal_session(user=subscriber)
        assert exc_scope.value.status_code == 502
        assert "customer_sessions:write" in str(exc_scope.value.detail)

        # 4. Polar `subscription.updated` upgrades user Pro -> Studio immediately
        target_period_end = (utc_now() + timedelta(days=28)).replace(microsecond=0)
        sub_updated_payload = json.dumps(
            {
                "type": "subscription.updated",
                "data": {
                    "id": f"sub_{uuid4().hex[:8]}",
                    "status": "active",
                    "product_id": "prod_studio_mo_portal",
                    "current_period_end": target_period_end.isoformat(),
                    "customer": {"email": subscriber.email, "external_id": str(subscriber.id)},
                },
            }
        ).encode("utf-8")
        res_sync = await billing.billing_webhook(
            "polar",
            _make_json_request(
                sub_updated_payload,
                headers=_sign_polar_webhook(sub_updated_payload, "polar_whs_portal_secret"),
            ),
            db=session,
        )
        assert res_sync.status == "synced"
        await session.refresh(subscriber)
        assert subscriber.plan_tier == PLAN_STUDIO
        assert as_utc(subscriber.plan_expires_at) == target_period_end

        # 5. Subsequent proration `order.paid` (`billing_reason="subscription_update"`)
        #    records the payment WITHOUT double-extending `plan_expires_at`!
        proration_payload = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_prorate_{uuid4().hex[:8]}",
                    "subtotal_amount": 900,
                    "currency": "usd",
                    "billing_reason": "subscription_update",
                    "product_id": "prod_studio_mo_portal",
                    "subscription": {"current_period_end": target_period_end.isoformat()},
                    "customer": {"email": subscriber.email, "external_id": str(subscriber.id)},
                },
            }
        ).encode("utf-8")
        res_prorate = await billing.billing_webhook(
            "polar",
            _make_json_request(
                proration_payload,
                headers=_sign_polar_webhook(proration_payload, "polar_whs_portal_secret"),
            ),
            db=session,
        )
        assert res_prorate.status == "paid"
        await session.refresh(subscriber)
        assert subscriber.plan_tier == PLAN_STUDIO
        assert as_utc(subscriber.plan_expires_at) == target_period_end

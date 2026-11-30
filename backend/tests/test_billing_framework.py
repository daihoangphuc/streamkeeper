"""Tests for payment-provider-agnostic billing plans, orders, admin confirm, and webhooks."""
from __future__ import annotations

import hashlib
import hmac
import json
from datetime import timedelta
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from starlette.requests import Request

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import billing
from packages.core.plans import PLAN_FREE, PLAN_PRO, PLAN_UNLIMITED
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import Base, PaymentOrder, User
from packages.db.session import engine, ensure_schema_compatibility, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _make_json_request(body: bytes, headers: dict[str, str] | None = None) -> Request:
    raw_headers = [
        (k.lower().encode("latin-1"), v.encode("latin-1"))
        for k, v in (headers or {}).items()
    ]
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/v1/billing/webhook/sepay",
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


@pytest.mark.asyncio
async def test_get_billing_plans_and_vietqr_status(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_bank_bin", "")
    monkeypatch.setattr(settings, "billing_bank_account", "")
    monkeypatch.setattr(settings, "billing_bank_name", "")

    res = await billing.get_billing_plans()
    assert res.currency == "VND"
    assert res.vietqr_configured is False
    by_id = {p.id: p for p in res.plans}
    assert set(by_id.keys()) == {PLAN_FREE, PLAN_PRO, PLAN_UNLIMITED}
    assert by_id[PLAN_PRO].prices_vnd["monthly"] == 79_000
    assert by_id[PLAN_PRO].prices_vnd["quarterly"] == 199_000
    assert by_id[PLAN_PRO].prices_vnd["yearly"] == 699_000
    assert by_id[PLAN_UNLIMITED].prices_vnd["monthly"] == 249_000

    monkeypatch.setattr(settings, "billing_bank_bin", "970422")
    monkeypatch.setattr(settings, "billing_bank_account", "0123456789")
    monkeypatch.setattr(settings, "billing_bank_name", "MB Bank")
    res_ready = await billing.get_billing_plans()
    assert res_ready.vietqr_configured is True
    assert res_ready.bank_name == "MB Bank"
    assert res_ready.bank_account_masked == "******6789"


@pytest.mark.asyncio
async def test_create_order_and_admin_confirm_idempotent(monkeypatch):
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
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly"),
            user=member,
            db=session,
        )
        assert order.order_code.startswith("SK")
        assert len(order.order_code) == 10
        assert order.status == "pending"
        assert order.amount_vnd == 79_000
        assert order.duration_days == 30
        assert order.qr_url is not None
        assert order.order_code in order.qr_url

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
        assert confirmed.qr_url is None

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
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="quarterly"),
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
async def test_webhook_fail_closed_auth_underpaid_and_fulfill(monkeypatch):
    await _setup_db()
    settings = get_settings()

    # 1. Fail-closed 503 when BILLING_WEBHOOK_SECRET is unset
    monkeypatch.setattr(settings, "billing_webhook_secret", "")
    req_empty = _make_json_request(b"{}")
    async with session_scope() as session:
        with pytest.raises(HTTPException) as exc_503:
            await billing.billing_webhook("sepay", req_empty, db=session)
        assert exc_503.value.status_code == 503

    # 2. 401 when secret does not match
    monkeypatch.setattr(settings, "billing_webhook_secret", "super-secret-token")
    req_bad = _make_json_request(b"{}", headers={"Authorization": "Apikey wrong"})
    async with session_scope() as session:
        with pytest.raises(HTTPException) as exc_401:
            await billing.billing_webhook("sepay", req_bad, db=session)
        assert exc_401.value.status_code == 401

    # 3. Create order, test underpayment ignored, then valid payment fulfills
    async with session_scope() as session:
        user = User(
            email=f"wh_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(user)
        await session.flush()

        order = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="unlimited", billing_cycle="monthly"),
            user=user,
            db=session,
        )

        # Underpaid transfer -> ignored, user remains free
        underpaid_body = (
            f'{{"content":"CK {order.order_code} thanh toan","transferAmount":10000,"id":"tx-u"}}'
        ).encode()
        req_under = _make_json_request(
            underpaid_body,
            headers={"Authorization": "Apikey super-secret-token"},
        )
        res_under = await billing.billing_webhook("sepay", req_under, db=session)
        assert res_under.status == "underpaid"
        await session.refresh(user)
        assert user.plan_tier == PLAN_FREE

        # Full payment -> fulfilled, user upgraded to unlimited
        paid_body = (
            f'{{"content":"MBVCB {order.order_code} OK","transferAmount":249000,"referenceCode":"FT999"}}'
        ).encode()
        req_paid = _make_json_request(
            paid_body,
            headers={"Authorization": "Apikey super-secret-token"},
        )
        res_paid = await billing.billing_webhook("sepay", req_paid, db=session)
        assert res_paid.status == "paid"
        assert res_paid.order_code == order.order_code

        await session.refresh(user)
        assert user.plan_tier == PLAN_UNLIMITED
        assert user.plan_expires_at is not None


@pytest.mark.asyncio
async def test_webhook_expiry_duplicate_tx_and_payos_hmac(monkeypatch):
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

        # 1. Expired order cannot be auto-fulfilled by webhook and auto-marks expired
        order_exp = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly"),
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
            f'{{"content":"{order_exp.order_code}","transferAmount":79000,"referenceCode":"TX-EXP-1"}}'.encode(),
            headers={"Authorization": "Apikey payos-checksum-key"},
        )
        res_exp = await billing.billing_webhook("sepay", req_exp, db=session)
        assert res_exp.status == "expired"
        fetched_exp = await billing.get_billing_order(order_exp.order_code, user=user, db=session)
        assert fetched_exp.status == "expired"
        assert fetched_exp.qr_url is None

        # 2. PayOS HMAC-SHA256 signature verification
        order_payos = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly", provider="payos"),
            user=user,
            db=session,
        )
        data_obj = {
            "amount": 79000,
            "description": f"Thanh toan {order_payos.order_code}",
            "reference": "PAYOS-TX-777",
        }
        canonical = "&".join(f"{k}={data_obj[k]}" for k in sorted(data_obj.keys()))
        good_sig = hmac.new(
            b"payos-checksum-key", canonical.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        # Bad signature -> 401
        bad_payload = json.dumps({"data": data_obj, "signature": "deadbeef"}).encode()
        with pytest.raises(HTTPException) as exc_sig:
            await billing.billing_webhook("payos", _make_json_request(bad_payload), db=session)
        assert exc_sig.value.status_code == 401

        # Valid signature -> paid
        good_payload = json.dumps({"data": data_obj, "signature": good_sig}).encode()
        res_payos = await billing.billing_webhook("payos", _make_json_request(good_payload), db=session)
        assert res_payos.status == "paid"

        # 3. Replaying the exact same provider_tx_id on a DIFFERENT order -> duplicate_tx
        order_dup = await billing.create_billing_order(
            billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly"),
            user=user,
            db=session,
        )
        replay_body = (
            f'{{"content":"{order_dup.order_code}","transferAmount":79000,"referenceCode":"PAYOS-TX-777"}}'
        ).encode()
        res_dup = await billing.billing_webhook(
            "sepay",
            _make_json_request(replay_body, headers={"Authorization": "Apikey payos-checksum-key"}),
            db=session,
        )
        assert res_dup.status == "duplicate_tx"


@pytest.mark.asyncio
async def test_webhook_body_limit_and_pending_order_spam_cap(monkeypatch):
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_webhook_secret", "cap-secret")

    # 1. Oversized webhook payload (> 64 KiB) -> 413
    oversized = b"{" + b"a" * 70_000 + b"}"
    req_big = _make_json_request(
        oversized,
        headers={"Authorization": "Apikey cap-secret"},
    )
    async with session_scope() as session:
        with pytest.raises(HTTPException) as exc_413:
            await billing.billing_webhook("sepay", req_big, db=session)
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
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly"),
                user=spammer,
                db=session,
            )
            assert created.status == "pending"

        with pytest.raises(HTTPException) as exc_429:
            await billing.create_billing_order(
                billing.CreateOrderIn(plan_tier="pro", billing_cycle="monthly"),
                user=spammer,
                db=session,
            )
        assert exc_429.value.status_code == 429

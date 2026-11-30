"""Payment-provider-agnostic billing router.

Delegates gateway-specific concerns (payment link / QR generation, webhook
signature verification, status lookup) to ``packages.billing.providers`` while
enforcing atomic idempotency and 10-minute checkout session expiry in the core.
"""
from __future__ import annotations

import secrets
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import (
    ensure_writer,
    get_current_user,
    invalidate_api_key_cache,
    is_admin_user,
    require_role,
)
from apps.api.schemas import UtcDatetime
from packages.billing import get_payment_provider, list_payment_providers
from packages.core.logging import get_logger
from packages.core.plans import (
    BILLING_CYCLE_DAYS,
    FREE_MAX_TARGETS,
    PLAN_FREE,
    PLAN_PRICES_VND,
    PLAN_PRO,
    PLAN_UNLIMITED,
    PRO_MAX_TARGETS,
    resolve_plan_price,
)
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import PaymentOrder, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/billing", tags=["billing"])
log = get_logger("api.billing")

_MAX_WEBHOOK_BODY_BYTES = 65_536
_MAX_PENDING_ORDERS_PER_USER = 5


async def _read_bounded_body(
    request: Request,
    max_bytes: int = _MAX_WEBHOOK_BODY_BYTES,
) -> bytes:
    """Read request body up to max_bytes to prevent unbounded memory growth."""
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > max_bytes:
                raise HTTPException(status_code=413, detail="Webhook payload too large")
        except ValueError:
            pass
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail="Webhook payload too large")
        chunks.append(chunk)
    return b"".join(chunks)


class BillingPlanOut(BaseModel):
    id: Literal["free", "pro", "unlimited"]
    max_targets: int
    can_export_mp4: bool
    prices_vnd: dict[str, int]
    cycle_days: dict[str, int]


class BillingPlansOut(BaseModel):
    currency: str = "VND"
    vietqr_configured: bool
    order_ttl_seconds: int = 600
    supported_providers: list[str]
    bank_name: str | None = None
    bank_account_masked: str | None = None
    plans: list[BillingPlanOut]


class CreateOrderIn(BaseModel):
    plan_tier: Literal["pro", "unlimited"]
    billing_cycle: Literal["monthly", "quarterly", "yearly"] = "monthly"
    provider: str = Field(default="vietqr", max_length=32)


class PaymentOrderOut(BaseModel):
    id: str
    order_code: str
    user_id: str
    plan_tier: str
    billing_cycle: str
    amount_vnd: int
    currency: str
    duration_days: int
    status: str
    provider: str
    provider_tx_id: str | None = None
    note: str | None = None
    paid_at: UtcDatetime | None = None
    expires_at: UtcDatetime
    created_at: UtcDatetime
    transfer_memo: str
    qr_url: str | None = None
    checkout_url: str | None = None
    bank_name: str | None = None
    bank_account: str | None = None
    bank_account_name: str | None = None


class ConfirmOrderIn(BaseModel):
    provider_tx_id: str | None = Field(default=None, max_length=128)
    note: str | None = Field(default=None, max_length=255)


class WebhookResultOut(BaseModel):
    ok: bool = True
    status: str
    order_code: str | None = None


def _mask_account(account: str) -> str | None:
    raw = (account or "").strip()
    if not raw:
        return None
    if len(raw) <= 4:
        return "*" * len(raw)
    return f"{'*' * (len(raw) - 4)}{raw[-4:]}"


def _resolved_order_ttl_seconds(settings: Settings) -> int:
    raw = int(getattr(settings, "billing_order_ttl_seconds", 600) or 600)
    return max(60, min(86_400, raw))


async def _expire_if_overdue(db: AsyncSession, order: PaymentOrder) -> bool:
    """Persist ``expired`` status if a pending order has passed ``expires_at``."""
    if order.status != "pending":
        return False
    exp = as_utc(order.expires_at)
    if exp is None or exp > utc_now():
        return False
    res = await db.execute(
        update(PaymentOrder)
        .where(PaymentOrder.id == order.id, PaymentOrder.status == "pending")
        .values(status="expired")
    )
    if res.rowcount:
        await db.commit()
        await db.refresh(order)
    else:
        await db.refresh(order)
    return order.status == "expired"


def _serialize_order(order: PaymentOrder, settings: Settings) -> PaymentOrderOut:
    adapter = get_payment_provider(order.provider)
    status_info = adapter.get_payment_status(order, settings)
    link = adapter.create_payment_link(order, settings)
    is_pending = status_info.status == "pending"
    return PaymentOrderOut(
        id=str(order.id),
        order_code=order.order_code,
        user_id=str(order.user_id),
        plan_tier=order.plan_tier,
        billing_cycle=order.billing_cycle,
        amount_vnd=int(order.amount_vnd),
        currency=order.currency,
        duration_days=int(order.duration_days),
        status=status_info.status,
        provider=order.provider,
        provider_tx_id=order.provider_tx_id,
        note=order.note,
        paid_at=order.paid_at,
        expires_at=order.expires_at,
        created_at=order.created_at,
        transfer_memo=link.transfer_memo,
        qr_url=link.qr_url if is_pending else None,
        checkout_url=link.checkout_url if is_pending else None,
        bank_name=link.bank_name,
        bank_account=link.bank_account,
        bank_account_name=link.bank_account_name,
    )


async def _fulfill_order(
    db: AsyncSession,
    order: PaymentOrder,
    *,
    provider: str | None = None,
    provider_tx_id: str | None = None,
    note: str | None = None,
    allow_expired: bool = False,
) -> Literal["paid", "already_paid", "duplicate_tx", "expired"]:
    """Atomically & idempotently mark an order paid and upgrade/extend the user's plan.

    Uses a conditional ``UPDATE ... WHERE id = :id AND status IN (...)`` so two
    concurrent duplicate webhooks can never double-extend ``plan_expires_at``.
    Also rejects replayed ``provider_tx_id`` values already used on another order.
    """
    if order.status == "paid":
        return "already_paid"

    clean_tx_id = provider_tx_id.strip()[:128] if provider_tx_id and provider_tx_id.strip() else None
    if clean_tx_id:
        existing_tx = (
            await db.execute(
                select(PaymentOrder.id).where(
                    PaymentOrder.provider_tx_id == clean_tx_id,
                    PaymentOrder.id != order.id,
                )
            )
        ).scalar_one_or_none()
        if existing_tx is not None:
            log.warning(
                "billing.duplicate_provider_tx_rejected",
                order_code=order.order_code,
                provider_tx_id=clean_tx_id,
            )
            return "duplicate_tx"

    now = utc_now()
    if not allow_expired:
        exp = as_utc(order.expires_at)
        if order.status == "expired" or (exp is not None and exp <= now):
            await _expire_if_overdue(db, order)
            return "expired"

    allowed_statuses = ("pending", "expired") if allow_expired else ("pending",)
    update_values: dict[str, object] = {
        "status": "paid",
        "paid_at": now,
    }
    if provider:
        update_values["provider"] = provider.strip().lower()[:32]
    if clean_tx_id:
        update_values["provider_tx_id"] = clean_tx_id
    if note:
        update_values["note"] = note.strip()[:255]

    try:
        result = await db.execute(
            update(PaymentOrder)
            .where(
                PaymentOrder.id == order.id,
                PaymentOrder.status.in_(allowed_statuses),
            )
            .values(**update_values)
        )
        if result.rowcount != 1:
            await db.refresh(order)
            if order.status == "paid":
                return "already_paid"
            return "expired"

        user = (
            await db.execute(select(User).where(User.id == order.user_id))
        ).scalar_one_or_none()
        if user is None:
            await db.rollback()
            raise HTTPException(status_code=404, detail="Order owner not found")

        current_tier = (user.plan_tier or PLAN_FREE).strip().lower()
        current_exp = as_utc(user.plan_expires_at)
        if current_tier == order.plan_tier and current_exp is not None and current_exp > now:
            base_time = current_exp
        else:
            base_time = now

        user.plan_tier = order.plan_tier
        user.plan_expires_at = base_time + timedelta(days=int(order.duration_days))

        await db.commit()
    except IntegrityError:
        await db.rollback()
        log.warning(
            "billing.duplicate_provider_tx_integrity",
            order_code=order.order_code,
            provider_tx_id=clean_tx_id,
        )
        return "duplicate_tx"
    await db.refresh(order)
    invalidate_api_key_cache(user.id)
    log.info(
        "billing.order_fulfilled",
        order_code=order.order_code,
        user_id=str(user.id),
        plan_tier=order.plan_tier,
        duration_days=order.duration_days,
        provider=order.provider,
        provider_tx_id=clean_tx_id,
    )
    return "paid"


@router.get("/plans", response_model=BillingPlansOut)
async def get_billing_plans() -> BillingPlansOut:
    """Public plan catalog with pricing in VND, TTL, and gateway readiness."""
    settings = get_settings()
    vietqr_ready = bool(
        (settings.billing_bank_bin or "").strip()
        and (settings.billing_bank_account or "").strip()
    )
    return BillingPlansOut(
        currency="VND",
        vietqr_configured=vietqr_ready,
        order_ttl_seconds=_resolved_order_ttl_seconds(settings),
        supported_providers=list_payment_providers(),
        bank_name=(settings.billing_bank_name or "").strip() or None,
        bank_account_masked=_mask_account(settings.billing_bank_account),
        plans=[
            BillingPlanOut(
                id=PLAN_FREE,
                max_targets=FREE_MAX_TARGETS,
                can_export_mp4=False,
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_FREE]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
            BillingPlanOut(
                id=PLAN_PRO,
                max_targets=PRO_MAX_TARGETS,
                can_export_mp4=True,
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_PRO]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
            BillingPlanOut(
                id=PLAN_UNLIMITED,
                max_targets=0,
                can_export_mp4=True,
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_UNLIMITED]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
        ],
    )


@router.post("/orders", response_model=PaymentOrderOut, status_code=status.HTTP_201_CREATED)
async def create_billing_order(
    body: CreateOrderIn,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> PaymentOrderOut:
    """Create a pending upgrade order with a unique SK... code and 10-minute TTL."""
    ensure_writer(user)
    settings = get_settings()
    try:
        amount_vnd, duration_days = resolve_plan_price(body.plan_tier, body.billing_cycle)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    adapter = get_payment_provider(body.provider)
    now = utc_now()

    await db.execute(
        update(PaymentOrder)
        .where(
            PaymentOrder.user_id == user.id,
            PaymentOrder.status == "pending",
            PaymentOrder.expires_at <= now,
        )
        .values(status="expired")
    )
    active_pending = int(
        (
            await db.execute(
                select(func.count())
                .select_from(PaymentOrder)
                .where(
                    PaymentOrder.user_id == user.id,
                    PaymentOrder.status == "pending",
                    PaymentOrder.expires_at > now,
                )
            )
        ).scalar_one()
        or 0
    )
    if active_pending >= _MAX_PENDING_ORDERS_PER_USER:
        await db.commit()
        raise HTTPException(
            status_code=429,
            detail="Too many active pending orders. Please complete or wait for existing orders to expire.",
        )

    order_code = ""
    for _ in range(6):
        candidate = f"SK{secrets.token_hex(4).upper()}"
        exists = (
            await db.execute(
                select(PaymentOrder.id).where(PaymentOrder.order_code == candidate)
            )
        ).scalar_one_or_none()
        if exists is None:
            order_code = candidate
            break
    if not order_code:
        raise HTTPException(status_code=500, detail="Could not allocate unique order code")

    ttl_seconds = _resolved_order_ttl_seconds(settings)
    order = PaymentOrder(
        order_code=order_code,
        user_id=user.id,
        plan_tier=body.plan_tier,
        billing_cycle=body.billing_cycle,
        amount_vnd=amount_vnd,
        currency="VND",
        duration_days=duration_days,
        status="pending",
        provider=adapter.name,
        expires_at=now + timedelta(seconds=ttl_seconds),
        created_at=now,
    )
    db.add(order)
    await db.commit()
    await db.refresh(order)
    log.info(
        "billing.order_created",
        order_code=order.order_code,
        user_id=str(user.id),
        plan_tier=order.plan_tier,
        billing_cycle=order.billing_cycle,
        amount_vnd=order.amount_vnd,
        ttl_seconds=ttl_seconds,
    )
    return _serialize_order(order, settings)


@router.get("/orders/me", response_model=list[PaymentOrderOut])
async def list_my_billing_orders(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> list[PaymentOrderOut]:
    """Return the authenticated user's 20 most recent billing orders."""
    settings = get_settings()
    rows = (
        await db.execute(
            select(PaymentOrder)
            .where(PaymentOrder.user_id == user.id)
            .order_by(desc(PaymentOrder.created_at))
            .limit(20)
        )
    ).scalars().all()
    for row in rows:
        await _expire_if_overdue(db, row)
    return [_serialize_order(row, settings) for row in rows]


@router.get("/orders/{order_code}", response_model=PaymentOrderOut)
async def get_billing_order(
    order_code: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> PaymentOrderOut:
    """Get status/details of a single billing order (owner or admin only)."""
    settings = get_settings()
    code = order_code.strip().upper()
    order = (
        await db.execute(select(PaymentOrder).where(PaymentOrder.order_code == code))
    ).scalar_one_or_none()
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.user_id != user.id and not is_admin_user(user):
        raise HTTPException(status_code=404, detail="Order not found")
    await _expire_if_overdue(db, order)
    return _serialize_order(order, settings)


@router.post("/orders/{order_code}/confirm", response_model=PaymentOrderOut)
async def confirm_billing_order(
    order_code: str,
    body: ConfirmOrderIn | None = None,
    admin: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> PaymentOrderOut:
    """Manually confirm a pending/expired order (Admin/Owner only) and activate the plan."""
    settings = get_settings()
    code = order_code.strip().upper()
    order = (
        await db.execute(select(PaymentOrder).where(PaymentOrder.order_code == code))
    ).scalar_one_or_none()
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")

    note = body.note if body and body.note else f"Confirmed by {admin.email}"
    tx_id = body.provider_tx_id if body else None
    outcome = await _fulfill_order(
        db,
        order,
        provider_tx_id=tx_id,
        note=note,
        allow_expired=True,
    )
    if outcome == "duplicate_tx":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Transaction ID already used by another order",
        )
    return _serialize_order(order, settings)


@router.post("/webhook/{provider}", response_model=WebhookResultOut)
async def billing_webhook(
    provider: str,
    request: Request,
    db: AsyncSession = Depends(get_session),
) -> WebhookResultOut:
    """Provider-agnostic payment webhook delegated to the PaymentProvider adapter.

    Fail-closed: returns 503 until BILLING_WEBHOOK_SECRET is configured.
    Enforces signature verification, order expiry, amount check, and atomic idempotency.
    """
    settings = get_settings()
    adapter = get_payment_provider(provider)
    raw_body = await _read_bounded_body(request)
    verification = adapter.verify_webhook(request.headers, raw_body, settings)

    if not verification.is_configured:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=verification.reason or "Billing webhook is not configured",
        )

    if not verification.verified:
        is_bad_payload = verification.reason in ("Invalid JSON payload", "JSON object expected")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST
            if is_bad_payload
            else status.HTTP_401_UNAUTHORIZED,
            detail=verification.reason or "Invalid webhook signature",
        )

    order_code = verification.order_code
    if not order_code:
        return WebhookResultOut(ok=True, status="ignored", order_code=None)

    order = (
        await db.execute(select(PaymentOrder).where(PaymentOrder.order_code == order_code))
    ).scalar_one_or_none()
    if order is None:
        return WebhookResultOut(ok=True, status="not_found", order_code=order_code)

    if order.status == "paid":
        return WebhookResultOut(ok=True, status="already_paid", order_code=order_code)

    if verification.paid_amount is not None and verification.paid_amount < int(order.amount_vnd):
        log.warning(
            "billing.webhook_underpaid",
            order_code=order_code,
            expected=order.amount_vnd,
            received=verification.paid_amount,
            provider=adapter.name,
        )
        return WebhookResultOut(ok=True, status="underpaid", order_code=order_code)

    outcome = await _fulfill_order(
        db,
        order,
        provider=adapter.name,
        provider_tx_id=verification.provider_tx_id,
        note=f"Webhook verified via {adapter.name}",
        allow_expired=False,
    )
    if outcome == "expired":
        log.warning(
            "billing.webhook_expired_order",
            order_code=order_code,
            provider=adapter.name,
            provider_tx_id=verification.provider_tx_id,
        )
    return WebhookResultOut(ok=True, status=outcome, order_code=order_code)

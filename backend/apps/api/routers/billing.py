"""Payment-provider-agnostic billing router with Polar.sh primary USD checkout.

Delegates gateway-specific concerns (Polar hosted checkout creation, Standard
Webhooks HMAC-SHA256 verification, legacy manual/bank confirmation) to
``packages.billing.providers`` while enforcing atomic idempotency, recurring
renewal handling, and subscription revocation in the core.
"""
from __future__ import annotations

import secrets
import uuid
from datetime import datetime, timedelta
from typing import Literal
from urllib.parse import urlsplit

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
from packages.billing import (
    PaymentGatewayError,
    PolarProvider,
    WebhookVerificationResult,
    get_payment_provider,
    get_polar_product_id,
    is_polar_configured,
    list_payment_providers,
    resolve_plan_from_polar_product,
)
from packages.core.logging import get_logger
from packages.core.plans import (
    BILLING_CYCLE_DAYS,
    FREE_MAX_TARGETS,
    PAID_PLAN_TIERS,
    PLAN_FREE,
    PLAN_PRICES_USD_CENTS,
    PLAN_PRICES_VND,
    PLAN_PRO,
    PLAN_STUDIO,
    PRO_MAX_TARGETS,
    STUDIO_MAX_TARGETS,
    resolve_plan_price,
    resolve_plan_price_usd_cents,
)
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import PaymentOrder, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/billing", tags=["billing"])
log = get_logger("api.billing")

_MAX_WEBHOOK_BODY_BYTES = 65_536
_MAX_PENDING_ORDERS_PER_USER = 5
_POLAR_ORDER_MIN_TTL_SECONDS = 1800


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
    id: Literal["free", "pro", "studio"]
    max_targets: int
    can_export_mp4: bool
    prices_usd_cents: dict[str, int]
    prices_vnd: dict[str, int]
    cycle_days: dict[str, int]


class BillingPlansOut(BaseModel):
    currency: str = "USD"
    primary_provider: str = "polar"
    polar_configured: bool = False
    polar_sandbox: bool = False
    vietqr_configured: bool = False
    order_ttl_seconds: int = _POLAR_ORDER_MIN_TTL_SECONDS
    supported_providers: list[str]
    bank_name: str | None = None
    bank_account_masked: str | None = None
    plans: list[BillingPlanOut]


class CreateOrderIn(BaseModel):
    plan_tier: Literal["pro", "studio"]
    billing_cycle: Literal["monthly", "quarterly", "yearly"] = "monthly"
    provider: str = Field(default="polar", max_length=32)


class PaymentOrderOut(BaseModel):
    id: str
    order_code: str
    user_id: str
    plan_tier: str
    billing_cycle: str
    amount_cents: int = 0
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


class BillingPortalOut(BaseModel):
    portal_url: str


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


def _parse_iso_datetime(raw: str | None) -> datetime | None:
    if not raw or not raw.strip():
        return None
    try:
        return as_utc(datetime.fromisoformat(raw.strip().replace("Z", "+00:00")))
    except ValueError:
        return None


def _derive_public_origin(request: Request | None) -> str | None:
    if request is None:
        return None
    origin = (request.headers.get("origin") or "").strip().rstrip("/")
    if origin.startswith("https://") or origin.startswith("http://"):
        return origin
    host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").strip()
    if not host or host.startswith(("localhost", "127.0.0.1", "testserver", "api")):
        return None
    proto = (request.headers.get("x-forwarded-proto") or "https").split(",")[0].strip() or "https"
    return f"{proto}://{host}"


def _derive_portal_return_url(settings: Settings, request: Request | None) -> str | None:
    configured = (settings.polar_success_url or "").strip()
    if configured:
        parts = urlsplit(configured)
        if parts.scheme in ("http", "https") and parts.netloc:
            return f"{parts.scheme}://{parts.netloc}/pricing"
    origin = _derive_public_origin(request)
    if origin:
        return f"{origin}/pricing"
    return None


async def _has_active_polar_subscription(db: AsyncSession, user: User) -> bool:
    """Return True when the user currently holds an unexpired paid plan backed by Polar."""
    tier = (user.plan_tier or PLAN_FREE).strip().lower()
    if tier not in PAID_PLAN_TIERS:
        return False
    exp = as_utc(user.plan_expires_at)
    if exp is not None and exp <= utc_now():
        return False
    paid_polar = (
        await db.execute(
            select(PaymentOrder.id)
            .where(
                PaymentOrder.user_id == user.id,
                PaymentOrder.provider == "polar",
                PaymentOrder.status == "paid",
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    return paid_polar is not None


async def _allocate_order_code(db: AsyncSession) -> str:
    for _ in range(6):
        candidate = f"SK{secrets.token_hex(4).upper()}"
        exists = (
            await db.execute(select(PaymentOrder.id).where(PaymentOrder.order_code == candidate))
        ).scalar_one_or_none()
        if exists is None:
            return candidate
    raise HTTPException(status_code=500, detail="Could not allocate unique order code")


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
    is_usd = (order.currency or "").upper() == "USD"
    return PaymentOrderOut(
        id=str(order.id),
        order_code=order.order_code,
        user_id=str(order.user_id),
        plan_tier=order.plan_tier,
        billing_cycle=order.billing_cycle,
        amount_cents=int(order.amount_vnd) if is_usd else 0,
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
        checkout_url=(order.checkout_url or link.checkout_url) if is_pending else None,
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
    period_end: datetime | None = None,
    exact_period_end: bool = False,
) -> Literal["paid", "already_paid", "duplicate_tx", "expired"]:
    """Atomically & idempotently mark an order paid and upgrade/extend the user's plan.

    Uses a conditional ``UPDATE ... WHERE id = :id AND status IN (...)`` so two
    concurrent duplicate webhooks (for example Cloudflare Queues at-least-once
    delivery) can never double-extend ``plan_expires_at``.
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

        computed_exp = base_time + timedelta(days=int(order.duration_days))
        resolved_period_end = as_utc(period_end) if period_end is not None else None
        if exact_period_end and resolved_period_end is not None and resolved_period_end > now:
            next_exp = resolved_period_end
        elif resolved_period_end is not None and resolved_period_end > computed_exp:
            next_exp = resolved_period_end
        else:
            next_exp = computed_exp

        if not is_admin_user(user):
            user.plan_tier = order.plan_tier
            user.plan_expires_at = next_exp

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


async def _resolve_user_from_webhook(
    db: AsyncSession,
    verification: WebhookVerificationResult,
) -> User | None:
    if verification.user_id:
        try:
            uid = uuid.UUID(verification.user_id)
            by_id = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
            if by_id is not None:
                return by_id
        except ValueError:
            pass
    if verification.customer_email:
        return (
            await db.execute(
                select(User).where(func.lower(User.email) == verification.customer_email.lower())
            )
        ).scalar_one_or_none()
    return None


@router.get("/plans", response_model=BillingPlansOut)
async def get_billing_plans() -> BillingPlansOut:
    """Public plan catalog with global USD pricing (Polar.sh) and capped Studio tier."""
    settings = get_settings()
    polar_ready = is_polar_configured(settings)
    vietqr_ready = bool(
        (settings.billing_bank_bin or "").strip()
        and (settings.billing_bank_account or "").strip()
    )
    return BillingPlansOut(
        currency="USD",
        primary_provider="polar",
        polar_configured=polar_ready,
        polar_sandbox=bool(settings.polar_sandbox),
        vietqr_configured=vietqr_ready,
        order_ttl_seconds=max(_resolved_order_ttl_seconds(settings), _POLAR_ORDER_MIN_TTL_SECONDS),
        supported_providers=list_payment_providers(),
        bank_name=(settings.billing_bank_name or "").strip() or None,
        bank_account_masked=_mask_account(settings.billing_bank_account),
        plans=[
            BillingPlanOut(
                id=PLAN_FREE,
                max_targets=FREE_MAX_TARGETS,
                can_export_mp4=False,
                prices_usd_cents=dict(PLAN_PRICES_USD_CENTS[PLAN_FREE]),
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_FREE]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
            BillingPlanOut(
                id=PLAN_PRO,
                max_targets=PRO_MAX_TARGETS,
                can_export_mp4=True,
                prices_usd_cents=dict(PLAN_PRICES_USD_CENTS[PLAN_PRO]),
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_PRO]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
            BillingPlanOut(
                id=PLAN_STUDIO,
                max_targets=STUDIO_MAX_TARGETS,
                can_export_mp4=True,
                prices_usd_cents=dict(PLAN_PRICES_USD_CENTS[PLAN_STUDIO]),
                prices_vnd=dict(PLAN_PRICES_VND[PLAN_STUDIO]),
                cycle_days=dict(BILLING_CYCLE_DAYS),
            ),
        ],
    )


@router.post("/orders", response_model=PaymentOrderOut, status_code=status.HTTP_201_CREATED)
async def create_billing_order(
    body: CreateOrderIn,
    request: Request = None,  # type: ignore[assignment]
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> PaymentOrderOut:
    """Create a pending upgrade order and (for Polar) open a real hosted checkout session."""
    ensure_writer(user)
    settings = get_settings()
    adapter = get_payment_provider(body.provider)

    if adapter.name == "polar" and await _has_active_polar_subscription(db, user):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "You already have an active Polar subscription. "
                "Please use the Billing Portal to upgrade, switch, or manage your plan."
            ),
        )

    try:
        if adapter.name == "polar":
            amount_minor, duration_days = resolve_plan_price_usd_cents(
                body.plan_tier, body.billing_cycle
            )
            currency = "USD"
        else:
            amount_minor, duration_days = resolve_plan_price(body.plan_tier, body.billing_cycle)
            currency = "VND"
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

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

    order_code = await _allocate_order_code(db)
    ttl_seconds = _resolved_order_ttl_seconds(settings)
    if adapter.name == "polar":
        ttl_seconds = max(ttl_seconds, _POLAR_ORDER_MIN_TTL_SECONDS)

    order = PaymentOrder(
        order_code=order_code,
        user_id=user.id,
        plan_tier=body.plan_tier,
        billing_cycle=body.billing_cycle,
        amount_vnd=amount_minor,
        currency=currency,
        duration_days=duration_days,
        status="pending",
        provider=adapter.name,
        expires_at=now + timedelta(seconds=ttl_seconds),
        created_at=now,
    )

    if isinstance(adapter, PolarProvider):
        try:
            checkout_url, _checkout_id = await adapter.create_checkout_session(
                order,
                user,
                settings,
                public_origin=_derive_public_origin(request),
            )
        except PaymentGatewayError as exc:
            raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
        order.checkout_url = checkout_url

    db.add(order)
    await db.commit()
    await db.refresh(order)
    log.info(
        "billing.order_created",
        order_code=order.order_code,
        user_id=str(user.id),
        plan_tier=order.plan_tier,
        billing_cycle=order.billing_cycle,
        amount=order.amount_vnd,
        currency=order.currency,
        provider=order.provider,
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


@router.post("/portal", response_model=BillingPortalOut)
async def create_billing_portal_session(
    request: Request = None,  # type: ignore[assignment]
    user: User = Depends(get_current_user),
) -> BillingPortalOut:
    """Create a pre-authenticated Polar.sh Customer Portal session URL.

    Allows existing subscribers to upgrade/downgrade between Pro and Studio with
    automatic proration, switch billing cycles, download invoices, update cards,
    or cancel renewal without hitting duplicate-subscription checkout errors.
    """
    ensure_writer(user)
    settings = get_settings()
    adapter = get_payment_provider("polar")
    if not isinstance(adapter, PolarProvider):
        raise HTTPException(status_code=503, detail="Polar billing portal is unavailable")
    try:
        portal_url = await adapter.create_customer_portal_session(
            user,
            settings,
            return_url=_derive_portal_return_url(settings, request),
        )
    except PaymentGatewayError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return BillingPortalOut(portal_url=portal_url)


@router.post("/orders/{order_code}/cancel", response_model=PaymentOrderOut)
async def cancel_billing_order(
    order_code: str,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_session),
) -> PaymentOrderOut:
    """Cancel an unpaid pending billing order (owner or admin only)."""
    ensure_writer(user)
    settings = get_settings()
    code = order_code.strip().upper()
    order = (
        await db.execute(select(PaymentOrder).where(PaymentOrder.order_code == code))
    ).scalar_one_or_none()
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.user_id != user.id and not is_admin_user(user):
        raise HTTPException(status_code=404, detail="Order not found")
    if order.status == "paid":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Paid orders cannot be cancelled",
        )
    if order.status == "pending":
        res = await db.execute(
            update(PaymentOrder)
            .where(PaymentOrder.id == order.id, PaymentOrder.status == "pending")
            .values(status="cancelled", note=f"Cancelled by {user.email}"[:255])
        )
        if res.rowcount:
            await db.commit()
        await db.refresh(order)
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


async def _handle_polar_webhook(
    db: AsyncSession,
    verification: WebhookVerificationResult,
    settings: Settings,
) -> WebhookResultOut:
    event_type = (verification.event_type or "").lower()

    if event_type == "order.paid":
        tx_id = verification.provider_tx_id
        if tx_id:
            existing_tx_order = (
                await db.execute(
                    select(PaymentOrder).where(PaymentOrder.provider_tx_id == tx_id)
                )
            ).scalar_one_or_none()
            if existing_tx_order is not None and existing_tx_order.status == "paid":
                return WebhookResultOut(
                    ok=True,
                    status="already_paid",
                    order_code=existing_tx_order.order_code,
                )

        period_end = _parse_iso_datetime(verification.period_end)

        # 1. Try matching an existing pending/expired checkout order created by StreamKeeper
        order: PaymentOrder | None = None
        if verification.order_code:
            order = (
                await db.execute(
                    select(PaymentOrder).where(PaymentOrder.order_code == verification.order_code)
                )
            ).scalar_one_or_none()

        if order is not None and order.status in ("pending", "expired"):
            expected_pid = get_polar_product_id(settings, order.plan_tier, order.billing_cycle)
            if expected_pid and verification.product_id and verification.product_id != expected_pid:
                log.warning(
                    "billing.polar_product_mismatch",
                    order_code=order.order_code,
                    expected_product=expected_pid,
                    received_product=verification.product_id,
                )
                return WebhookResultOut(
                    ok=True,
                    status="product_mismatch",
                    order_code=order.order_code,
                )

            outcome = await _fulfill_order(
                db,
                order,
                provider="polar",
                provider_tx_id=tx_id,
                note="Verified via Polar.sh webhook",
                allow_expired=True,
                period_end=period_end,
            )
            return WebhookResultOut(ok=True, status=outcome, order_code=order.order_code)

        # 2. Recurring subscription renewal (`subscription_cycle`) or direct Polar purchase
        target_user = await _resolve_user_from_webhook(db, verification)
        if target_user is None:
            log.warning(
                "billing.polar_user_not_found",
                order_code=verification.order_code,
                customer_email=verification.customer_email,
                user_id=verification.user_id,
            )
            return WebhookResultOut(
                ok=True,
                status="user_not_found",
                order_code=verification.order_code,
            )

        resolved_plan = resolve_plan_from_polar_product(settings, verification.product_id)
        plan_tier = resolved_plan[0] if resolved_plan else verification.plan_tier
        billing_cycle = resolved_plan[1] if resolved_plan else verification.billing_cycle
        if plan_tier not in PAID_PLAN_TIERS or billing_cycle not in BILLING_CYCLE_DAYS:
            log.warning(
                "billing.polar_unmapped_product",
                product_id=verification.product_id,
                plan_tier=plan_tier,
                billing_cycle=billing_cycle,
            )
            return WebhookResultOut(
                ok=True,
                status="ignored",
                order_code=verification.order_code,
            )

        amount_cents, duration_days = resolve_plan_price_usd_cents(plan_tier, billing_cycle)
        renewal_code = await _allocate_order_code(db)
        now = utc_now()
        renewal_order = PaymentOrder(
            order_code=renewal_code,
            user_id=target_user.id,
            plan_tier=plan_tier,
            billing_cycle=billing_cycle,
            amount_vnd=verification.paid_amount
            if verification.paid_amount is not None
            else amount_cents,
            currency="USD",
            duration_days=duration_days,
            status="pending",
            provider="polar",
            expires_at=now + timedelta(minutes=30),
            created_at=now,
        )
        db.add(renewal_order)
        await db.flush()
        outcome = await _fulfill_order(
            db,
            renewal_order,
            provider="polar",
            provider_tx_id=tx_id,
            note=f"Polar.sh {verification.billing_reason or 'order.paid'}",
            allow_expired=True,
            period_end=period_end,
            exact_period_end=(verification.billing_reason == "subscription_update"),
        )
        return WebhookResultOut(ok=True, status=outcome, order_code=renewal_order.order_code)

    if event_type in ("subscription.updated", "subscription.active"):
        target_user = await _resolve_user_from_webhook(db, verification)
        if target_user is None:
            log.warning(
                "billing.polar_subscription_user_not_found",
                event_type=event_type,
                customer_email=verification.customer_email,
                user_id=verification.user_id,
            )
            return WebhookResultOut(
                ok=True,
                status="user_not_found",
                order_code=verification.order_code,
            )

        if is_admin_user(target_user):
            return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)

        sub_status = (verification.subscription_status or "").lower()
        if sub_status == "revoked":
            target_user.plan_tier = PLAN_FREE
            target_user.plan_expires_at = None
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_plan_revoked",
                event_type=event_type,
                user_id=str(target_user.id),
                email=target_user.email,
            )
            return WebhookResultOut(ok=True, status="revoked", order_code=verification.order_code)

        if sub_status in ("active", "trialing"):
            resolved_plan = resolve_plan_from_polar_product(settings, verification.product_id)
            plan_tier = resolved_plan[0] if resolved_plan else verification.plan_tier
            billing_cycle = resolved_plan[1] if resolved_plan else verification.billing_cycle
            if plan_tier not in PAID_PLAN_TIERS:
                log.warning(
                    "billing.polar_subscription_unmapped_product",
                    event_type=event_type,
                    product_id=verification.product_id,
                    plan_tier=plan_tier,
                )
                return WebhookResultOut(
                    ok=True, status="ignored", order_code=verification.order_code
                )

            period_end = _parse_iso_datetime(verification.period_end)
            target_user.plan_tier = plan_tier
            if period_end is not None:
                target_user.plan_expires_at = period_end
            elif target_user.plan_expires_at is None:
                days = BILLING_CYCLE_DAYS.get(billing_cycle or "monthly", 30)
                target_user.plan_expires_at = utc_now() + timedelta(days=days)

            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_subscription_synced",
                event_type=event_type,
                user_id=str(target_user.id),
                plan_tier=plan_tier,
                product_id=verification.product_id,
                subscription_status=sub_status,
            )
            return WebhookResultOut(ok=True, status="synced", order_code=verification.order_code)

        return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)

    if event_type in ("subscription.revoked", "order.refunded"):
        matched_user_id: uuid.UUID | None = None
        if event_type == "order.refunded" and verification.provider_tx_id:
            refunded_order = (
                await db.execute(
                    select(PaymentOrder).where(
                        PaymentOrder.provider_tx_id == verification.provider_tx_id
                    )
                )
            ).scalar_one_or_none()
            if refunded_order is not None:
                refunded_order.status = "refunded"
                refunded_order.note = "Refunded via Polar.sh"
                matched_user_id = refunded_order.user_id

        target_user = await _resolve_user_from_webhook(db, verification)
        if target_user is None and matched_user_id is not None:
            target_user = await db.get(User, matched_user_id)

        if target_user is not None and not is_admin_user(target_user):
            target_user.plan_tier = PLAN_FREE
            target_user.plan_expires_at = None
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_plan_revoked",
                event_type=event_type,
                user_id=str(target_user.id),
                email=target_user.email,
            )
        else:
            await db.commit()
        return WebhookResultOut(ok=True, status="revoked", order_code=verification.order_code)

    return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)


@router.post("/webhook/{provider}", response_model=WebhookResultOut)
async def billing_webhook(
    provider: str,
    request: Request,
    db: AsyncSession = Depends(get_session),
) -> WebhookResultOut:
    """Provider-agnostic payment webhook (Polar Standard Webhooks + legacy adapters).

    Fail-closed: returns 503 until the provider webhook secret is configured.
    Enforces cryptographic signature verification and atomic idempotency so
    Cloudflare Queues at-least-once retries are always safe.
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

    if isinstance(adapter, PolarProvider):
        return await _handle_polar_webhook(db, verification, settings)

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

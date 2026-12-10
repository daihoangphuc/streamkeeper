"""Payment-provider-agnostic billing router with Polar.sh primary USD checkout.

Delegates gateway-specific concerns (Polar hosted checkout creation, Standard
Webhooks HMAC-SHA256 verification, legacy manual/bank confirmation) to
``packages.billing.providers`` while enforcing atomic idempotency, recurring
renewal handling, and subscription revocation in the core.
"""
from __future__ import annotations

import asyncio
import secrets
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import desc, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import (
    ensure_writer,
    get_current_user,
    invalidate_api_key_cache,
    is_admin_user,
    is_configured_super_admin,
    require_role,
)
from apps.api.middleware import extract_client_ip
from apps.api.schemas import UtcDatetime
from apps.api.target_service import enforce_user_target_cap
from packages.billing import (
    PaymentGatewayError,
    PolarProvider,
    WebhookVerificationResult,
    get_payment_provider,
    get_polar_product_id,
    is_polar_configured,
    resolve_plan_from_polar_product,
)
from packages.core.logging import get_logger
from packages.core.plans import (
    BILLING_CYCLE_DAYS,
    FREE_TRIAL_DAYS,
    PAID_PLAN_TIERS,
    PLAN_EXPIRED,
    PLAN_FREE,
    PLAN_PRICES_USD_CENTS,
    PLAN_PRICES_VND,
    PLAN_PRO,
    PLAN_STUDIO,
    PRO_MAX_TARGETS,
    STUDIO_MAX_TARGETS,
    is_billing_enabled_for_user,
    resolve_free_can_export_mp4,
    resolve_free_max_targets,
    resolve_plan_price,
    resolve_plan_price_usd_cents,
    resolve_user_entitlements,
)
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import AuditLog, PaymentOrder, ProcessedWebhookEvent, User
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/billing", tags=["billing"])
log = get_logger("api.billing")

_MAX_WEBHOOK_BODY_BYTES = 65_536
_MAX_PENDING_ORDERS_PER_USER = 5
_POLAR_ORDER_MIN_TTL_SECONDS = 1800

_refund_locks: dict[str, asyncio.Lock] = {}
_refund_waiters: dict[str, int] = {}


@asynccontextmanager
async def _order_refund_lock(key: str):
    """Serialize concurrent admin refund requests for the same order to prevent double-refunds."""
    lock = _refund_locks.setdefault(key, asyncio.Lock())
    _refund_waiters[key] = _refund_waiters.get(key, 0) + 1
    try:
        async with lock:
            yield
    finally:
        remaining = _refund_waiters.get(key, 1) - 1
        if remaining <= 0:
            _refund_waiters.pop(key, None)
            if not lock.locked():
                _refund_locks.pop(key, None)
        else:
            _refund_waiters[key] = remaining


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
    is_trial: bool = False
    trial_days: int | None = None
    prices_usd_cents: dict[str, int]
    prices_vnd: dict[str, int]
    cycle_days: dict[str, int]


class BillingPlansOut(BaseModel):
    billing_mode: str = "hidden"
    billing_enabled: bool = False
    currency: str = "USD"
    primary_provider: str = "polar"
    trial_days: int = FREE_TRIAL_DAYS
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
    polar_subscription_id: str | None = None
    note: str | None = None
    paid_at: UtcDatetime | None = None
    refunded_at: UtcDatetime | None = None
    refund_reason: str | None = None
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


RefundReasonLiteral = Literal[
    "fraudulent",
    "customer_request",
    "duplicate",
    "service_disruption",
    "satisfaction_guarantee",
    "other",
]


class AdminRefundIn(BaseModel):
    issue_gateway_refund: bool = True
    cancel_subscription: bool = True
    suspend_user: bool = False
    reason: RefundReasonLiteral = "fraudulent"
    comment: str | None = Field(default=None, max_length=255)


class AdminRevokeActionOut(BaseModel):
    ok: bool = True
    user_id: str
    order_code: str | None = None
    refunded: bool = False
    refund_id: str | None = None
    subscription_cancelled: bool = False
    user_suspended: bool = False
    paused_targets_count: int = 0
    message: str


class AdminBillingUsersSummaryOut(BaseModel):
    total_users: int = 0
    admin_users: int = 0
    free_users: int = 0
    expired_users: int = 0
    pro_users: int = 0
    studio_users: int = 0
    suspended_users: int = 0
    flagged_users: int = 0


class AdminBillingOrderOut(BaseModel):
    id: str
    order_code: str
    user_id: str
    user_email: str
    user_name: str | None = None
    user_plan_tier: str = PLAN_FREE
    user_is_suspended: bool = False
    plan_tier: str
    billing_cycle: str
    amount_cents: int = 0
    amount_vnd: int = 0
    currency: str = "USD"
    duration_days: int = 30
    status: str
    provider: str
    provider_tx_id: str | None = None
    polar_subscription_id: str | None = None
    note: str | None = None
    paid_at: UtcDatetime | None = None
    refunded_at: UtcDatetime | None = None
    refund_reason: str | None = None
    created_at: UtcDatetime
    risk_flags: list[str] = Field(default_factory=list)


class AdminBillingSummaryOut(BaseModel):
    currency: str = "USD"
    net_revenue_usd_cents: int = 0
    gross_revenue_usd_cents: int = 0
    refunded_usd_cents: int = 0
    revenue_30d_usd_cents: int = 0
    mrr_estimate_usd_cents: int = 0
    paid_orders_count: int = 0
    pending_orders_count: int = 0
    refunded_orders_count: int = 0
    cancelled_orders_count: int = 0
    users: AdminBillingUsersSummaryOut
    recent_orders: list[AdminBillingOrderOut] = Field(default_factory=list)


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


_INTERNAL_ORIGIN_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "testserver", "api"})


def _allowed_public_hosts(settings: Settings) -> set[str]:
    hosts: set[str] = set()
    for raw in (settings.trusted_hosts or "").split(","):
        host = raw.strip().lower()
        if not host or host == "*":
            continue
        bare = host[2:] if host.startswith("*.") else host
        if bare in _INTERNAL_ORIGIN_HOSTS:
            continue
        hosts.add(host)
    configured = (settings.polar_success_url or "").strip()
    if configured:
        parts = urlsplit(configured)
        if parts.hostname:
            hosts.add(parts.hostname.lower())
    return hosts


def _is_allowed_public_host(hostname: str, allowed_hosts: set[str]) -> bool:
    host = hostname.strip().lower()
    if not host or host in _INTERNAL_ORIGIN_HOSTS:
        return False
    for pattern in allowed_hosts:
        if pattern.startswith("*."):
            suffix = pattern[1:]
            if host.endswith(suffix) and len(host) > len(suffix):
                return True
        elif host == pattern:
            return True
    return False


def _validate_public_origin_candidate(
    raw_origin: str,
    allowed_hosts: set[str],
    *,
    require_https: bool,
) -> str | None:
    parts = urlsplit(raw_origin.strip())
    if parts.scheme not in ("https", "http"):
        return None
    if require_https and parts.scheme != "https":
        return None
    if not parts.hostname or parts.username or parts.password:
        return None
    try:
        port = parts.port
    except ValueError:
        return None
    if require_https and port not in (None, 443):
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    if not _is_allowed_public_host(parts.hostname, allowed_hosts):
        return None
    return f"{parts.scheme}://{parts.netloc}"


def _derive_public_origin(
    request: Request | None,
    settings: Settings | None = None,
) -> str | None:
    cfg = settings or get_settings()
    allowed_hosts = _allowed_public_hosts(cfg)
    if request is None or not allowed_hosts:
        return None
    require_https = (cfg.env or "").strip().lower() == "production"

    origin_hdr = (request.headers.get("origin") or "").strip().rstrip("/")
    if origin_hdr:
        validated = _validate_public_origin_candidate(
            origin_hdr, allowed_hosts, require_https=require_https
        )
        if validated:
            return validated

    host_hdr = ""
    if cfg.trust_proxy_headers:
        host_hdr = (request.headers.get("x-forwarded-host") or "").split(",")[0].strip()
    if not host_hdr:
        host_hdr = (request.headers.get("host") or "").strip()
    if not host_hdr:
        return None

    proto = "https"
    if not require_https and cfg.trust_proxy_headers:
        cand_proto = (request.headers.get("x-forwarded-proto") or "https").split(",")[0].strip().lower()
        if cand_proto in ("http", "https"):
            proto = cand_proto
    return _validate_public_origin_candidate(
        f"{proto}://{host_hdr}", allowed_hosts, require_https=require_https
    )


def _derive_portal_return_url(settings: Settings, request: Request | None) -> str | None:
    configured = (settings.polar_success_url or "").strip()
    if configured:
        parts = urlsplit(configured)
        if parts.scheme in ("http", "https") and parts.netloc:
            return f"{parts.scheme}://{parts.netloc}/pricing"
    origin = _derive_public_origin(request, settings)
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
        polar_subscription_id=getattr(order, "polar_subscription_id", None),
        note=order.note,
        paid_at=order.paid_at,
        refunded_at=getattr(order, "refunded_at", None),
        refund_reason=getattr(order, "refund_reason", None),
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
    polar_subscription_id: str | None = None,
    note: str | None = None,
    allow_expired: bool = False,
    period_end: datetime | None = None,
    exact_period_end: bool = False,
    net_amount_cents: int | None = None,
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
    if polar_subscription_id and polar_subscription_id.strip():
        update_values["polar_subscription_id"] = polar_subscription_id.strip()[:128]
    if net_amount_cents is not None and net_amount_cents >= 0 and (order.currency or "").upper() == "USD":
        update_values["amount_vnd"] = int(net_amount_cents)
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
        current_is_active = current_exp is not None and current_exp > now
        if current_tier == order.plan_tier and current_is_active:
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

        is_suspended = bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(
            user
        )
        if is_suspended:
            user.plan_tier = PLAN_FREE
            user.plan_expires_at = now
            await enforce_user_target_cap(db, user)
            db.add(
                AuditLog(
                    user_id=user.id,
                    action="billing.suspended_user_payment_received",
                    resource_type="payment_order",
                    resource_id=order.order_code,
                    payload_json={
                        "user_id": str(user.id),
                        "email": user.email,
                        "order_code": order.order_code,
                        "provider": provider or order.provider,
                        "provider_tx_id": clean_tx_id,
                        "plan_tier": order.plan_tier,
                    },
                )
            )
            log.warning(
                "billing.suspended_user_payment_received",
                order_code=order.order_code,
                user_id=str(user.id),
                email=user.email,
            )
        elif not is_admin_user(user):
            from packages.core.plans import PLAN_TIER_RANK

            cur_rank = PLAN_TIER_RANK.get(current_tier, 0)
            new_rank = PLAN_TIER_RANK.get((order.plan_tier or PLAN_FREE).strip().lower(), 0)
            if current_is_active and cur_rank > new_rank:
                # Never downgrade an active higher tier via a lower-tier order.paid webhook.
                if current_exp is not None and next_exp > current_exp:
                    user.plan_expires_at = next_exp
            else:
                user.plan_tier = order.plan_tier
                if current_is_active and current_exp is not None and next_exp < current_exp:
                    user.plan_expires_at = current_exp
                else:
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


async def _resolve_user_with_trust(
    db: AsyncSession,
    verification: WebhookVerificationResult,
    *,
    known_order: PaymentOrder | None = None,
) -> tuple[User | None, bool]:
    """Return `(user, is_trusted_link)` so email-only webhooks cannot hijack another user's plan."""
    if verification.user_id:
        try:
            uid = uuid.UUID(verification.user_id)
            by_id = (await db.execute(select(User).where(User.id == uid))).scalar_one_or_none()
            if by_id is not None:
                return by_id, True
        except ValueError:
            pass

    if known_order is not None:
        owner = await db.get(User, known_order.user_id)
        if owner is not None:
            return owner, True

    if verification.subscription_id:
        sub_order = (
            await db.execute(
                select(PaymentOrder)
                .where(PaymentOrder.polar_subscription_id == verification.subscription_id)
                .order_by(desc(PaymentOrder.created_at))
                .limit(1)
            )
        ).scalar_one_or_none()
        if sub_order is not None:
            owner = await db.get(User, sub_order.user_id)
            if owner is not None:
                return owner, True

    if verification.order_code:
        code_order = (
            await db.execute(
                select(PaymentOrder).where(PaymentOrder.order_code == verification.order_code)
            )
        ).scalar_one_or_none()
        if code_order is not None:
            owner = await db.get(User, code_order.user_id)
            if owner is not None:
                return owner, True

    if verification.customer_email:
        by_email = (
            await db.execute(
                select(User).where(func.lower(User.email) == verification.customer_email.lower())
            )
        ).scalar_one_or_none()
        return by_email, False
    return None, False


async def _user_has_other_active_subscription(
    db: AsyncSession,
    user: User,
    *,
    revoked_sub_id: str | None = None,
    revoked_tx_id: str | None = None,
    revoked_order_paid_at: datetime | None = None,
) -> bool:
    """True when the user holds another active non-refunded paid order outside the revoked event."""
    orders = (
        await db.execute(
            select(PaymentOrder)
            .where(
                PaymentOrder.user_id == user.id,
                PaymentOrder.status == "paid",
            )
            .order_by(desc(PaymentOrder.paid_at))
            .limit(20)
        )
    ).scalars().all()
    now = utc_now()
    for po in orders:
        if revoked_tx_id and po.provider_tx_id == revoked_tx_id:
            continue
        if revoked_sub_id and po.polar_subscription_id and po.polar_subscription_id != revoked_sub_id:
            paid_base = as_utc(po.paid_at or po.created_at) or now
            if paid_base + timedelta(days=int(po.duration_days or 0)) > now:
                return True
        if not po.polar_subscription_id and (po.provider or "").lower() != "polar":
            paid_base = as_utc(po.paid_at or po.created_at) or now
            if paid_base + timedelta(days=int(po.duration_days or 0)) > now:
                if revoked_order_paid_at is None or paid_base >= as_utc(revoked_order_paid_at):
                    return True
    return False


def _ensure_billing_enabled_for_user(
    user: User,
    settings: Settings,
    request: Request | None = None,
) -> None:
    """Block self-serve billing actions when billing is hidden or user is not in beta allowlist."""
    if is_billing_enabled_for_user(user, settings):
        return
    lang = getattr(getattr(request, "state", None), "lang", "en") if request is not None else "en"
    detail = (
        "Tính năng thanh toán hiện chưa được mở cho tài khoản của bạn."
        if lang == "vi"
        else "Billing is not currently enabled for this account."
    )
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)


@router.get("/plans", response_model=BillingPlansOut)
async def get_billing_plans() -> BillingPlansOut:
    """Public plan catalog with global USD pricing (Polar.sh) and capped Studio tier."""
    settings = get_settings()
    billing_mode = settings.normalized_billing_mode
    public_enabled = billing_mode == "enabled"
    public_mode = "enabled" if public_enabled else "hidden"
    trial_enforced = bool(getattr(settings, "free_trial_enforced", True))
    free_limit = resolve_free_max_targets(settings)
    free_can_export = resolve_free_can_export_mp4(None, settings)
    polar_ready = is_polar_configured(settings)
    free_plan = BillingPlanOut(
        id=PLAN_FREE,
        max_targets=free_limit,
        can_export_mp4=free_can_export,
        is_trial=trial_enforced,
        trial_days=FREE_TRIAL_DAYS if trial_enforced else None,
        prices_usd_cents=dict(PLAN_PRICES_USD_CENTS[PLAN_FREE]),
        prices_vnd=dict(PLAN_PRICES_VND[PLAN_FREE]),
        cycle_days=dict(BILLING_CYCLE_DAYS),
    )
    visible_plans = [free_plan]
    if public_enabled:
        visible_plans.extend(
            [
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
            ]
        )
    return BillingPlansOut(
        billing_mode=public_mode,
        billing_enabled=public_enabled,
        currency="USD",
        primary_provider="polar",
        trial_days=FREE_TRIAL_DAYS if trial_enforced else 0,
        polar_configured=polar_ready if public_enabled else False,
        polar_sandbox=False,
        vietqr_configured=False,
        order_ttl_seconds=max(_resolved_order_ttl_seconds(settings), _POLAR_ORDER_MIN_TTL_SECONDS),
        supported_providers=["polar"] if (public_enabled and polar_ready) else [],
        bank_name=None,
        bank_account_masked=None,
        plans=visible_plans,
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
    if is_admin_user(user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Admin accounts already hold permanent Unlimited access and do not require paid subscriptions.",
        )
    settings = get_settings()
    _ensure_billing_enabled_for_user(user, settings, request)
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
    # Release SQLite write lock from stale-order expiration before performing
    # up-to-15s external HTTP I/O to the payment gateway.
    await db.commit()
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
                public_origin=_derive_public_origin(request, settings),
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
    rows = list(
        (
            await db.execute(
                select(PaymentOrder)
                .where(PaymentOrder.user_id == user.id)
                .order_by(desc(PaymentOrder.created_at))
                .limit(20)
            )
        ).scalars().all()
    )
    now = utc_now()
    overdue_ids = [
        row.id
        for row in rows
        if row.status == "pending"
        and (exp := as_utc(row.expires_at)) is not None
        and exp <= now
    ]
    if overdue_ids:
        res = await db.execute(
            update(PaymentOrder)
            .where(PaymentOrder.id.in_(overdue_ids), PaymentOrder.status == "pending")
            .values(status="expired")
        )
        if res.rowcount:
            await db.commit()
            overdue_set = set(overdue_ids)
            for row in rows:
                if row.id in overdue_set:
                    row.status = "expired"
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
    if is_admin_user(user):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Admin accounts already hold permanent Unlimited access and do not use the customer billing portal.",
        )
    settings = get_settings()
    _ensure_billing_enabled_for_user(user, settings, request)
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
    if not is_admin_user(user):
        _ensure_billing_enabled_for_user(user, settings)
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
    if order.status in ("refunded", "cancelled"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot confirm order in '{order.status}' state.",
        )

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
    if outcome == "paid":
        db.add(
            AuditLog(
                user_id=admin.id,
                action="billing.admin_manual_confirm",
                resource_type="payment_order",
                resource_id=order.order_code,
                payload_json={
                    "target_user_id": str(order.user_id),
                    "order_code": order.order_code,
                    "provider_tx_id": order.provider_tx_id,
                    "note": note,
                },
            )
        )
        await db.commit()
    return _serialize_order(order, settings)


def _monthly_equivalent_cents(plan_tier: str, billing_cycle: str) -> int:
    tier = (plan_tier or "").strip().lower()
    cycle = (billing_cycle or "monthly").strip().lower()
    prices = PLAN_PRICES_USD_CENTS.get(tier)
    if not prices:
        return 0
    total = int(prices.get(cycle, prices.get("monthly", 0)))
    if cycle == "quarterly":
        return int(round(total / 3))
    if cycle == "yearly":
        return int(round(total / 12))
    return total


def _compute_risk_flags(
    *,
    is_suspended: bool,
    refunded_count: int,
    abandoned_24h_count: int,
) -> list[str]:
    flags: list[str] = []
    if is_suspended:
        flags.append("suspended")
    if refunded_count >= 2:
        flags.append("multiple_refunds")
    if abandoned_24h_count >= 4:
        flags.append("checkout_spam")
    return flags


@router.get("/admin/summary", response_model=AdminBillingSummaryOut)
async def get_admin_billing_summary(
    _admin: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> AdminBillingSummaryOut:
    """Admin-only revenue, MRR, user-tier distribution, risk signals, and recent orders."""
    now = utc_now()
    cutoff_30d = now - timedelta(days=30)
    cutoff_31d = cutoff_30d - timedelta(days=1)
    cutoff_24h = now - timedelta(hours=24)
    cutoff_25h = cutoff_24h - timedelta(hours=1)

    # 1. SQL aggregates for settled order counts & gross/net/refunded USD revenue (O(1) rows).
    agg_rows = (
        await db.execute(
            select(
                PaymentOrder.status,
                func.upper(func.coalesce(PaymentOrder.currency, "")),
                func.count(PaymentOrder.id),
                func.coalesce(func.sum(PaymentOrder.amount_vnd), 0),
            )
            .where(PaymentOrder.status.in_(("paid", "refunded", "cancelled")))
            .group_by(PaymentOrder.status, func.upper(func.coalesce(PaymentOrder.currency, "")))
        )
    ).all()

    net_revenue_usd_cents = 0
    refunded_usd_cents = 0
    revenue_30d_usd_cents = 0
    paid_orders_count = 0
    pending_orders_count = 0
    refunded_orders_count = 0
    cancelled_orders_count = 0

    for st, cur, cnt, total_amt in agg_rows:
        cnt_i = int(cnt or 0)
        amt_i = int(total_amt or 0)
        is_usd = (cur or "").upper() == "USD"
        if st == "paid":
            paid_orders_count += cnt_i
            if is_usd:
                net_revenue_usd_cents += amt_i
        elif st == "refunded":
            refunded_orders_count += cnt_i
            if is_usd:
                refunded_usd_cents += amt_i
        elif st == "cancelled":
            cancelled_orders_count += cnt_i

    # 2. Trailing 30-day USD revenue (bounded window + exact UTC check).
    paid_30d_rows = (
        await db.execute(
            select(PaymentOrder.amount_vnd, PaymentOrder.paid_at, PaymentOrder.created_at).where(
                PaymentOrder.status == "paid",
                func.upper(func.coalesce(PaymentOrder.currency, "")) == "USD",
                or_(
                    PaymentOrder.paid_at >= cutoff_31d,
                    PaymentOrder.created_at >= cutoff_31d,
                ),
            )
        )
    ).all()
    for amt, paid_at, created_at in paid_30d_rows:
        paid_ts = as_utc(paid_at) or as_utc(created_at)
        if paid_ts is not None and paid_ts >= cutoff_30d:
            revenue_30d_usd_cents += int(amt or 0)

    # 3. Refunded order counts per user (SQL GROUP BY).
    refund_rows = (
        await db.execute(
            select(PaymentOrder.user_id, func.count(PaymentOrder.id))
            .where(PaymentOrder.status == "refunded")
            .group_by(PaymentOrder.user_id)
        )
    ).all()
    refunded_count_by_user: dict[uuid.UUID, int] = {
        uid: int(cnt or 0) for uid, cnt in refund_rows
    }

    # 4. Pending orders & recent 24h abandoned orders (bounded slice).
    pending_or_abandoned_rows = (
        await db.execute(
            select(
                PaymentOrder.user_id,
                PaymentOrder.status,
                PaymentOrder.expires_at,
                PaymentOrder.created_at,
            ).where(
                or_(
                    PaymentOrder.status == "pending",
                    (
                        PaymentOrder.status.in_(("cancelled", "expired"))
                        & (PaymentOrder.created_at >= cutoff_25h)
                    ),
                )
            )
        )
    ).all()
    abandoned_24h_by_user: dict[uuid.UUID, int] = {}
    for uid, st, exp_at, created_at in pending_or_abandoned_rows:
        eff_status = st
        if eff_status == "pending":
            exp = as_utc(exp_at)
            if exp is not None and exp <= now:
                eff_status = "expired"
        if eff_status == "pending":
            pending_orders_count += 1
        elif eff_status in ("cancelled", "expired"):
            created_ts = as_utc(created_at)
            if created_ts is not None and created_ts >= cutoff_24h:
                abandoned_24h_by_user[uid] = abandoned_24h_by_user.get(uid, 0) + 1

    gross_revenue_usd_cents = net_revenue_usd_cents + refunded_usd_cents

    # 5. Lightweight scalar projection on Users (avoids hydrating full User ORM rows).
    user_rows = (
        await db.execute(
            select(
                User.id,
                User.email,
                User.role,
                User.plan_tier,
                User.max_targets_override,
                User.plan_expires_at,
                User.is_suspended,
            )
        )
    ).all()

    settings = get_settings()
    admin_users = 0
    free_users = 0
    expired_users = 0
    pro_users = 0
    studio_users = 0
    suspended_users = 0
    flagged_users = 0
    mrr_estimate_usd_cents = 0
    active_paid_tiers: list[tuple[uuid.UUID, str]] = []

    for u_id, u_email, u_role, u_plan, u_override, u_exp, u_susp in user_rows:
        u_stub = SimpleNamespace(
            id=u_id,
            email=u_email,
            role=u_role,
            plan_tier=u_plan,
            max_targets_override=u_override,
            plan_expires_at=u_exp,
            is_suspended=u_susp,
        )
        ent = resolve_user_entitlements(u_stub, settings)
        is_susp = bool(u_susp) and not is_configured_super_admin(u_stub)
        if is_susp:
            suspended_users += 1
        flags = _compute_risk_flags(
            is_suspended=is_susp,
            refunded_count=refunded_count_by_user.get(u_id, 0),
            abandoned_24h_count=abandoned_24h_by_user.get(u_id, 0),
        )
        if flags:
            flagged_users += 1

        if is_admin_user(u_stub):
            admin_users += 1
        elif ent.plan_tier == PLAN_PRO:
            pro_users += 1
            if not is_susp:
                active_paid_tiers.append((u_id, PLAN_PRO))
        elif ent.plan_tier == PLAN_STUDIO:
            studio_users += 1
            if not is_susp:
                active_paid_tiers.append((u_id, PLAN_STUDIO))
        elif ent.plan_tier == PLAN_EXPIRED:
            expired_users += 1
        else:
            free_users += 1

    # 6. Resolve latest paid billing cycle ONLY for active non-suspended paid subscribers.
    latest_paid_cycle_by_user: dict[uuid.UUID, str] = {}
    if active_paid_tiers:
        paid_user_ids = [uid for uid, _ in active_paid_tiers]
        cycle_rows = (
            await db.execute(
                select(PaymentOrder.user_id, PaymentOrder.billing_cycle)
                .where(
                    PaymentOrder.user_id.in_(paid_user_ids),
                    PaymentOrder.status == "paid",
                )
                .order_by(desc(PaymentOrder.created_at))
            )
        ).all()
        for uid, b_cycle in cycle_rows:
            if uid not in latest_paid_cycle_by_user:
                latest_paid_cycle_by_user[uid] = b_cycle or "monthly"
        for uid, tier in active_paid_tiers:
            cycle = latest_paid_cycle_by_user.get(uid, "monthly")
            mrr_estimate_usd_cents += _monthly_equivalent_cents(tier, cycle)

    # 7. Fetch ONLY the 20 most recent orders joined with their owners.
    recent_rows = (
        await db.execute(
            select(PaymentOrder, User)
            .outerjoin(User, User.id == PaymentOrder.user_id)
            .order_by(desc(PaymentOrder.created_at))
            .limit(20)
        )
    ).all()

    recent_out: list[AdminBillingOrderOut] = []
    for o, owner in recent_rows:
        is_usd = (o.currency or "").upper() == "USD"
        owner_susp = bool(getattr(owner, "is_suspended", False)) if owner else False
        eff_status = o.status
        if eff_status == "pending":
            exp = as_utc(o.expires_at)
            if exp is not None and exp <= now:
                eff_status = "expired"
        recent_out.append(
            AdminBillingOrderOut(
                id=str(o.id),
                order_code=o.order_code,
                user_id=str(o.user_id),
                user_email=owner.email if owner else "unknown",
                user_name=owner.name if owner else None,
                user_plan_tier=(
                    resolve_user_entitlements(owner, settings).plan_tier if owner else PLAN_FREE
                ),
                user_is_suspended=owner_susp,
                plan_tier=o.plan_tier,
                billing_cycle=o.billing_cycle,
                amount_cents=int(o.amount_vnd) if is_usd else 0,
                amount_vnd=int(o.amount_vnd),
                currency=o.currency,
                duration_days=int(o.duration_days),
                status=eff_status,
                provider=o.provider,
                provider_tx_id=o.provider_tx_id,
                polar_subscription_id=getattr(o, "polar_subscription_id", None),
                note=o.note,
                paid_at=o.paid_at,
                refunded_at=getattr(o, "refunded_at", None),
                refund_reason=getattr(o, "refund_reason", None),
                created_at=o.created_at,
                risk_flags=_compute_risk_flags(
                    is_suspended=owner_susp,
                    refunded_count=refunded_count_by_user.get(o.user_id, 0),
                    abandoned_24h_count=abandoned_24h_by_user.get(o.user_id, 0),
                ),
            )
        )

    return AdminBillingSummaryOut(
        currency="USD",
        net_revenue_usd_cents=net_revenue_usd_cents,
        gross_revenue_usd_cents=gross_revenue_usd_cents,
        refunded_usd_cents=refunded_usd_cents,
        revenue_30d_usd_cents=revenue_30d_usd_cents,
        mrr_estimate_usd_cents=mrr_estimate_usd_cents,
        paid_orders_count=paid_orders_count,
        pending_orders_count=pending_orders_count,
        refunded_orders_count=refunded_orders_count,
        cancelled_orders_count=cancelled_orders_count,
        users=AdminBillingUsersSummaryOut(
            total_users=len(user_rows),
            admin_users=admin_users,
            free_users=free_users,
            expired_users=expired_users,
            pro_users=pro_users,
            studio_users=studio_users,
            suspended_users=suspended_users,
            flagged_users=flagged_users,
        ),
        recent_orders=recent_out,
    )


async def _execute_admin_revoke_and_refund(
    db: AsyncSession,
    *,
    admin: User,
    target_user: User,
    order: PaymentOrder | None,
    body: AdminRefundIn,
    client_ip: str | None = None,
) -> AdminRevokeActionOut:
    if (
        is_admin_user(target_user)
        or is_configured_super_admin(target_user)
        or target_user.id == admin.id
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể thu hồi gói hoặc khóa tài khoản quản trị viên này.",
        )

    lock_key = order.order_code if order is not None else f"user:{target_user.id}"
    async with _order_refund_lock(lock_key):
        if order is not None:
            await db.refresh(order)
            if body.issue_gateway_refund and order.status != "paid":
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Only paid orders can be refunded (current status: {order.status}).",
                )

        settings = get_settings()
        adapter = get_payment_provider("polar")
        polar_token = (settings.polar_access_token or "").strip()
        refunded = False
        refund_id: str | None = None
        subscription_cancelled = False
        revoke_warning: str | None = None

        wants_polar_refund = bool(
            body.issue_gateway_refund
            and order is not None
            and order.provider == "polar"
            and order.status == "paid"
        )
        if wants_polar_refund:
            if not isinstance(adapter, PolarProvider) or not polar_token:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="Polar.sh API is not configured (missing POLAR_ACCESS_TOKEN).",
                )
            if not order.provider_tx_id:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Order is missing Polar transaction ID and cannot be refunded via gateway.",
                )
            refundable_cents = int(order.amount_vnd or 0)
            if refundable_cents < 0:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Order has negative refundable amount.",
                )
            if refundable_cents == 0:
                # 100%-discount coupon orders have $0 paid; mark refunded locally without calling Polar refund API.
                refunded = True
            else:
                try:
                    refund_id = await adapter.refund_order(
                        order.provider_tx_id,
                        settings,
                        reason=body.reason,
                        amount_cents=refundable_cents,
                        comment=body.comment,
                        revoke_benefits=True,
                    )
                    refunded = True
                except PaymentGatewayError as exc:
                    raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

        if isinstance(adapter, PolarProvider) and polar_token and body.cancel_subscription:
            sub_ids: list[str] = []
            if order is not None and getattr(order, "polar_subscription_id", None):
                sub_ids.append(str(order.polar_subscription_id))
            else:
                try:
                    sub_ids.extend(
                        await adapter.find_active_subscription_ids(str(target_user.id), settings)
                    )
                except PaymentGatewayError as exc:
                    if refunded:
                        revoke_warning = exc.detail
                    log.warning(
                        "billing.admin_revoke_sub_lookup_failed",
                        user_id=str(target_user.id),
                        error=exc.detail,
                    )
            for sid in dict.fromkeys(sub_ids):
                try:
                    if await adapter.revoke_subscription(sid, settings):
                        subscription_cancelled = True
                except PaymentGatewayError as exc:
                    if refunded:
                        # Refund already succeeded on Polar — NEVER rollback DB refund state.
                        revoke_warning = exc.detail
                        log.error(
                            "billing.admin_revoke_sub_failed_after_refund",
                            user_id=str(target_user.id),
                            subscription_id=sid,
                            refund_id=refund_id,
                            error=exc.detail,
                        )
                    else:
                        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc

        now = utc_now()
        if order is not None and order.status == "paid":
            if refunded or (body.issue_gateway_refund and order.provider != "polar"):
                order.status = "refunded"
                order.refunded_at = now
                order.refund_reason = body.reason
                refunded = True
            note_parts = [f"Admin {admin.email} ({body.reason})"]
            if body.comment and body.comment.strip():
                note_parts.append(body.comment.strip())
            order.note = " — ".join(note_parts)[:255]

        target_user.plan_tier = PLAN_FREE
        target_user.plan_expires_at = now
        if body.suspend_user:
            target_user.is_suspended = True
            target_user.suspended_reason = (
                body.comment.strip()[:255]
                if body.comment and body.comment.strip()
                else f"Policy violation ({body.reason})"
            )

        paused_targets_count = await enforce_user_target_cap(db, target_user)

        db.add(
            AuditLog(
                user_id=admin.id,
                action="billing.admin_refund_and_revoke",
                resource_type="payment_order" if order is not None else "user",
                resource_id=order.order_code if order is not None else str(target_user.id),
                payload_json={
                    "target_user_id": str(target_user.id),
                    "target_email": target_user.email,
                    "order_code": order.order_code if order is not None else None,
                    "issue_gateway_refund": body.issue_gateway_refund,
                    "refunded": refunded,
                    "refund_id": refund_id,
                    "cancel_subscription": body.cancel_subscription,
                    "subscription_cancelled": subscription_cancelled,
                    "revoke_warning": revoke_warning,
                    "suspend_user": body.suspend_user,
                    "reason": body.reason,
                    "comment": body.comment,
                    "paused_targets_count": paused_targets_count,
                },
                ip_address=client_ip,
            )
        )
        await db.commit()
        invalidate_api_key_cache(target_user.id)

        log.info(
            "billing.admin_revoke_completed",
            admin_email=admin.email,
            target_user_id=str(target_user.id),
            order_code=order.order_code if order is not None else None,
            refunded=refunded,
            subscription_cancelled=subscription_cancelled,
            suspended=bool(target_user.is_suspended),
            paused_targets=paused_targets_count,
            revoke_warning=revoke_warning,
        )
        action_label = "Đã hoàn tiền & thu hồi gói" if refunded else "Đã thu hồi gói"
        if body.suspend_user:
            action_label += " + tạm khóa tài khoản"
        msg = (
            f"{action_label} cho {target_user.email} "
            f"(đã tạm dừng {paused_targets_count} kênh vượt hạn mức)."
        )
        if revoke_warning:
            msg += f" Lưu ý hủy gia hạn Polar: {revoke_warning}"
        return AdminRevokeActionOut(
            ok=True,
            user_id=str(target_user.id),
            order_code=order.order_code if order is not None else None,
            refunded=refunded,
            refund_id=refund_id,
            subscription_cancelled=subscription_cancelled,
            user_suspended=bool(target_user.is_suspended),
            paused_targets_count=paused_targets_count,
            message=msg,
        )


@router.post("/orders/{order_code}/refund", response_model=AdminRevokeActionOut)
async def refund_billing_order(
    order_code: str,
    body: AdminRefundIn,
    request: Request = None,  # type: ignore[assignment]
    admin: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> AdminRevokeActionOut:
    """Admin-only: refund a paid order via Polar, cancel subscription, downgrade, and enforce cap."""
    code = order_code.strip().upper()
    order = (
        await db.execute(select(PaymentOrder).where(PaymentOrder.order_code == code))
    ).scalar_one_or_none()
    if order is None:
        raise HTTPException(status_code=404, detail="Order not found")
    if order.status != "paid":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Only paid orders can be refunded (current status: {order.status}).",
        )
    target_user = await db.get(User, order.user_id)
    if target_user is None:
        raise HTTPException(status_code=404, detail="Order owner not found")
    client_ip = extract_client_ip(request) if request is not None else None
    return await _execute_admin_revoke_and_refund(
        db,
        admin=admin,
        target_user=target_user,
        order=order,
        body=body,
        client_ip=client_ip,
    )


@router.post("/users/{user_id}/revoke", response_model=AdminRevokeActionOut)
async def revoke_user_subscription(
    user_id: str,
    body: AdminRefundIn,
    request: Request = None,  # type: ignore[assignment]
    admin: User = Depends(require_role(["admin", "owner"])),
    db: AsyncSession = Depends(get_session),
) -> AdminRevokeActionOut:
    """Admin-only: revoke a user's active plan, optionally refund latest paid order, and suspend."""
    try:
        uid = uuid.UUID(user_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="User not found")
    target_user = await db.get(User, uid)
    if target_user is None:
        raise HTTPException(status_code=404, detail="User not found")

    latest_paid = (
        await db.execute(
            select(PaymentOrder)
            .where(PaymentOrder.user_id == uid, PaymentOrder.status == "paid")
            .order_by(desc(PaymentOrder.paid_at), desc(PaymentOrder.created_at))
            .limit(1)
        )
    ).scalar_one_or_none()

    client_ip = extract_client_ip(request) if request is not None else None
    return await _execute_admin_revoke_and_refund(
        db,
        admin=admin,
        target_user=target_user,
        order=latest_paid,
        body=body,
        client_ip=client_ip,
    )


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
            if existing_tx_order is not None and existing_tx_order.status in ("paid", "refunded"):
                return WebhookResultOut(
                    ok=True,
                    status="already_refunded"
                    if existing_tx_order.status == "refunded"
                    else "already_paid",
                    order_code=existing_tx_order.order_code,
                )

        if verification.subscription_id:
            refunded_sub = (
                await db.execute(
                    select(PaymentOrder.id)
                    .where(
                        PaymentOrder.polar_subscription_id == verification.subscription_id,
                        PaymentOrder.status == "refunded",
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            if refunded_sub is not None and verification.order_code is None:
                return WebhookResultOut(
                    ok=True,
                    status="refunded_ignored",
                    order_code=verification.order_code,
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
            if (order.currency or "").upper() != "USD" or (order.provider or "").lower() != "polar":
                log.warning(
                    "billing.polar_order_provider_currency_mismatch",
                    order_code=order.order_code,
                    order_currency=order.currency,
                    order_provider=order.provider,
                )
                return WebhookResultOut(
                    ok=True,
                    status="currency_mismatch",
                    order_code=order.order_code,
                )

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

            if (verification.currency or "").upper() != "USD":
                log.warning(
                    "billing.polar_currency_mismatch",
                    order_code=order.order_code,
                    currency=verification.currency,
                )
                return WebhookResultOut(
                    ok=True,
                    status="currency_mismatch",
                    order_code=order.order_code,
                )

            if verification.paid_amount is None:
                log.warning(
                    "billing.polar_missing_amount",
                    order_code=order.order_code,
                )
                return WebhookResultOut(
                    ok=True,
                    status="missing_amount",
                    order_code=order.order_code,
                )

            effective_paid_cents = verification.paid_amount + max(
                0, int(verification.discount_amount or 0)
            )
            is_proration_update = verification.billing_reason == "subscription_update"
            if verification.paid_amount < 0 or (
                not is_proration_update and effective_paid_cents < int(order.amount_vnd)
            ):
                log.warning(
                    "billing.polar_underpaid",
                    order_code=order.order_code,
                    expected_cents=int(order.amount_vnd),
                    received_cents=verification.paid_amount,
                    discount_cents=int(verification.discount_amount or 0),
                )
                return WebhookResultOut(
                    ok=True,
                    status="underpaid",
                    order_code=order.order_code,
                )

            order_user = await db.get(User, order.user_id)
            if order_user is not None and not is_billing_enabled_for_user(order_user, settings):
                log.warning(
                    "billing.polar_upgrade_blocked_billing_disabled",
                    event_type=event_type,
                    order_code=order.order_code,
                    user_id=str(order_user.id),
                )
                return WebhookResultOut(
                    ok=True,
                    status="billing_disabled",
                    order_code=order.order_code,
                )

            outcome = await _fulfill_order(
                db,
                order,
                provider="polar",
                provider_tx_id=tx_id,
                polar_subscription_id=verification.subscription_id,
                note="Verified via Polar.sh webhook",
                allow_expired=True,
                period_end=period_end,
                exact_period_end=(period_end is not None),
                net_amount_cents=(
                    verification.paid_amount
                    if (
                        verification.discount_amount > 0
                        and verification.paid_amount is not None
                        and verification.paid_amount >= 0
                    )
                    else None
                ),
            )
            return WebhookResultOut(ok=True, status=outcome, order_code=order.order_code)

        # 2. Recurring subscription renewal (`subscription_cycle`) or direct Polar purchase
        if (verification.currency or "").upper() != "USD":
            log.warning(
                "billing.polar_currency_mismatch",
                order_code=verification.order_code,
                currency=verification.currency,
            )
            return WebhookResultOut(
                ok=True,
                status="currency_mismatch",
                order_code=verification.order_code,
            )

        target_user, is_trusted_link = await _resolve_user_with_trust(db, verification)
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

        if not is_billing_enabled_for_user(target_user, settings):
            log.warning(
                "billing.polar_upgrade_blocked_billing_disabled",
                event_type=event_type,
                order_code=verification.order_code,
                user_id=str(target_user.id),
            )
            return WebhookResultOut(
                ok=True,
                status="billing_disabled",
                order_code=verification.order_code,
            )

        if not is_trusted_link and resolve_user_entitlements(target_user, settings).is_paid_active:
            log.warning(
                "billing.polar_untrusted_email_order_ignored",
                order_code=verification.order_code,
                user_id=str(target_user.id),
                email=target_user.email,
            )
            return WebhookResultOut(
                ok=True,
                status="ignored",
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
        if verification.paid_amount is None:
            log.warning(
                "billing.polar_missing_amount",
                order_code=verification.order_code,
                billing_reason=verification.billing_reason,
            )
            return WebhookResultOut(
                ok=True,
                status="missing_amount",
                order_code=verification.order_code,
            )

        effective_renewal_cents = verification.paid_amount + max(
            0, int(verification.discount_amount or 0)
        )
        is_proration_update = verification.billing_reason == "subscription_update"
        if verification.paid_amount < 0 or (
            not is_proration_update and effective_renewal_cents < amount_cents
        ):
            log.warning(
                "billing.polar_underpaid",
                order_code=verification.order_code,
                expected_cents=amount_cents,
                received_cents=verification.paid_amount,
                discount_cents=int(verification.discount_amount or 0),
                billing_reason=verification.billing_reason,
            )
            return WebhookResultOut(
                ok=True,
                status="underpaid",
                order_code=verification.order_code,
            )

        renewal_code = await _allocate_order_code(db)
        now = utc_now()
        renewal_order = PaymentOrder(
            order_code=renewal_code,
            user_id=target_user.id,
            plan_tier=plan_tier,
            billing_cycle=billing_cycle,
            amount_vnd=verification.paid_amount,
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
            polar_subscription_id=verification.subscription_id,
            note=f"Polar.sh {verification.billing_reason or 'order.paid'}",
            allow_expired=True,
            period_end=period_end,
            exact_period_end=(period_end is not None),
        )
        return WebhookResultOut(ok=True, status=outcome, order_code=renewal_order.order_code)

    if event_type in ("subscription.updated", "subscription.active"):
        if verification.subscription_id:
            refunded_sub = (
                await db.execute(
                    select(PaymentOrder.id)
                    .where(
                        PaymentOrder.polar_subscription_id == verification.subscription_id,
                        PaymentOrder.status == "refunded",
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            if refunded_sub is not None:
                return WebhookResultOut(
                    ok=True,
                    status="refunded_ignored",
                    order_code=verification.order_code,
                )

        target_user, is_trusted_link = await _resolve_user_with_trust(db, verification)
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

        if bool(getattr(target_user, "is_suspended", False)) and not is_configured_super_admin(
            target_user
        ):
            target_user.plan_tier = PLAN_FREE
            target_user.plan_expires_at = utc_now()
            await enforce_user_target_cap(db, target_user)
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.warning(
                "billing.polar_suspended_user_subscription_ignored",
                event_type=event_type,
                user_id=str(target_user.id),
                email=target_user.email,
            )
            return WebhookResultOut(
                ok=True, status="suspended_ignored", order_code=verification.order_code
            )

        sub_status = (verification.subscription_status or "").lower()
        if sub_status == "revoked":
            if not is_trusted_link or await _user_has_other_active_subscription(
                db,
                target_user,
                revoked_sub_id=verification.subscription_id,
            ):
                return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)
            target_user.plan_tier = PLAN_FREE
            target_user.plan_expires_at = utc_now()
            paused_count = await enforce_user_target_cap(db, target_user)
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_plan_revoked",
                event_type=event_type,
                user_id=str(target_user.id),
                email=target_user.email,
                paused_targets=paused_count,
            )
            return WebhookResultOut(ok=True, status="revoked", order_code=verification.order_code)

        if sub_status in ("active", "trialing"):
            if not is_billing_enabled_for_user(target_user, settings):
                log.warning(
                    "billing.polar_upgrade_blocked_billing_disabled",
                    event_type=event_type,
                    order_code=verification.order_code,
                    user_id=str(target_user.id),
                )
                return WebhookResultOut(
                    ok=True,
                    status="billing_disabled",
                    order_code=verification.order_code,
                )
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

            current_ent = resolve_user_entitlements(target_user, settings)
            if not is_trusted_link and current_ent.is_paid_active:
                return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)

            period_end = _parse_iso_datetime(verification.period_end)
            if await _user_has_other_active_subscription(
                db, target_user, revoked_sub_id=verification.subscription_id
            ):
                return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)
            target_user.plan_tier = plan_tier
            if period_end is not None:
                target_user.plan_expires_at = period_end
            elif target_user.plan_expires_at is None:
                days = BILLING_CYCLE_DAYS.get(billing_cycle or "monthly", 30)
                target_user.plan_expires_at = utc_now() + timedelta(days=days)

            paused_count = await enforce_user_target_cap(db, target_user)
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_subscription_synced",
                event_type=event_type,
                user_id=str(target_user.id),
                plan_tier=plan_tier,
                product_id=verification.product_id,
                subscription_status=sub_status,
                paused_targets=paused_count,
            )
            return WebhookResultOut(ok=True, status="synced", order_code=verification.order_code)

        return WebhookResultOut(ok=True, status="ignored", order_code=verification.order_code)

    if event_type in ("subscription.revoked", "order.refunded"):
        refunded_order: PaymentOrder | None = None
        if event_type == "order.refunded" and verification.provider_tx_id:
            refunded_order = (
                await db.execute(
                    select(PaymentOrder).where(
                        PaymentOrder.provider_tx_id == verification.provider_tx_id
                    )
                )
            ).scalar_one_or_none()
            if refunded_order is not None:
                if refunded_order.status != "refunded":
                    refunded_order.status = "refunded"
                    refunded_order.refunded_at = refunded_order.refunded_at or utc_now()
                    if not (refunded_order.note or "").startswith("Admin "):
                        refunded_order.note = "Refunded via Polar.sh"

        target_user, is_trusted_link = await _resolve_user_with_trust(
            db, verification, known_order=refunded_order
        )
        if target_user is not None and not is_admin_user(target_user):
            keep_active = (
                not is_trusted_link
                or await _user_has_other_active_subscription(
                    db,
                    target_user,
                    revoked_sub_id=verification.subscription_id
                    or (refunded_order.polar_subscription_id if refunded_order else None),
                    revoked_tx_id=verification.provider_tx_id,
                    revoked_order_paid_at=(refunded_order.paid_at if refunded_order else None),
                )
            )
            if keep_active:
                await db.commit()
                return WebhookResultOut(
                    ok=True,
                    status="ignored" if not is_trusted_link else "revoked",
                    order_code=verification.order_code,
                )
            target_user.plan_tier = PLAN_FREE
            target_user.plan_expires_at = utc_now()
            paused_count = await enforce_user_target_cap(db, target_user)
            await db.commit()
            invalidate_api_key_cache(target_user.id)
            log.info(
                "billing.polar_plan_revoked",
                event_type=event_type,
                user_id=str(target_user.id),
                email=target_user.email,
                paused_targets=paused_count,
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
        if verification.webhook_id:
            # Use atomic INSERT ... ON CONFLICT DO NOTHING instead of SAVEPOINT:
            # under pysqlite's default implicit transactions, a SAVEPOINT issued
            # before any DML becomes an outermost transaction and commits early
            # on RELEASE SAVEPOINT before `_handle_polar_webhook` completes.
            # Core INSERT starts the outer transaction cleanly and rolls back
            # atomically if `_handle_polar_webhook` raises.
            dialect_name = db.bind.dialect.name if db.bind is not None else ""
            is_duplicate = False
            event_values = {
                "id": uuid.uuid4(),
                "provider": "polar",
                "webhook_id": verification.webhook_id,
                "event_type": (verification.event_type or "unknown")[:64],
            }
            if dialect_name == "sqlite":
                from sqlalchemy.dialects.sqlite import insert as sqlite_insert

                res_ins = await db.execute(
                    sqlite_insert(ProcessedWebhookEvent)
                    .values(**event_values)
                    .on_conflict_do_nothing(index_elements=["provider", "webhook_id"])
                )
                is_duplicate = (res_ins.rowcount or 0) == 0
            elif dialect_name == "postgresql":
                from sqlalchemy.dialects.postgresql import insert as pg_insert

                res_ins = await db.execute(
                    pg_insert(ProcessedWebhookEvent)
                    .values(**event_values)
                    .on_conflict_do_nothing(index_elements=["provider", "webhook_id"])
                )
                is_duplicate = (res_ins.rowcount or 0) == 0
            else:
                try:
                    async with db.begin_nested():
                        db.add(ProcessedWebhookEvent(**event_values))
                        await db.flush()
                except IntegrityError:
                    is_duplicate = True

            if is_duplicate:
                if (verification.event_type or "").lower() == "order.paid" and verification.provider_tx_id:
                    existing_tx = (
                        await db.execute(
                            select(PaymentOrder).where(
                                PaymentOrder.provider_tx_id == verification.provider_tx_id
                            )
                        )
                    ).scalar_one_or_none()
                    if existing_tx is not None and existing_tx.status == "refunded":
                        return WebhookResultOut(
                            ok=True,
                            status="already_refunded",
                            order_code=existing_tx.order_code,
                        )
                    if existing_tx is not None and existing_tx.status == "paid":
                        return WebhookResultOut(
                            ok=True,
                            status="already_paid",
                            order_code=existing_tx.order_code,
                        )
                return WebhookResultOut(
                    ok=True,
                    status="duplicate_webhook",
                    order_code=verification.order_code,
                )
        res = await _handle_polar_webhook(db, verification, settings)
        await db.commit()
        return res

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

    if (order.currency or "").upper() != "VND" or (order.provider or "").lower() in ("polar", "manual"):
        log.warning(
            "billing.webhook_currency_mismatch",
            order_code=order_code,
            order_currency=order.currency,
            order_provider=order.provider,
            webhook_provider=adapter.name,
        )
        return WebhookResultOut(ok=True, status="currency_mismatch", order_code=order_code)

    if verification.paid_amount is None:
        log.warning(
            "billing.webhook_missing_amount",
            order_code=order_code,
            provider=adapter.name,
        )
        return WebhookResultOut(ok=True, status="missing_amount", order_code=order_code)

    if verification.paid_amount < int(order.amount_vnd):
        log.warning(
            "billing.webhook_underpaid",
            order_code=order_code,
            expected=order.amount_vnd,
            received=verification.paid_amount,
            provider=adapter.name,
        )
        return WebhookResultOut(ok=True, status="underpaid", order_code=order_code)

    if settings.normalized_billing_mode == "hidden":
        log.warning(
            "billing.webhook_upgrade_blocked_billing_disabled",
            order_code=order_code,
            provider=adapter.name,
        )
        return WebhookResultOut(ok=True, status="billing_disabled", order_code=order_code)
    legacy_user = await db.get(User, order.user_id)
    if legacy_user is not None and not is_billing_enabled_for_user(legacy_user, settings):
        log.warning(
            "billing.webhook_upgrade_blocked_billing_disabled",
            order_code=order_code,
            provider=adapter.name,
            user_id=str(legacy_user.id),
        )
        return WebhookResultOut(ok=True, status="billing_disabled", order_code=order_code)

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

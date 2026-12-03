"""Provider-agnostic Payment Gateway interface and concrete adapters.

Core billing logic (order lifecycle, idempotent fulfillment, plan extension)
talks to ``PaymentProvider`` adapters. Polar.sh is the primary global USD
Merchant of Record; legacy VietQR/SePay/PayOS/Manual adapters remain registered
for admin overrides and backward compatibility.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
from abc import ABC, abstractmethod
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

import httpx

from packages.core.plans import PLAN_PRO, PLAN_STUDIO
from packages.core.settings import Settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import PaymentOrder

_ORDER_CODE_RE = re.compile(r"\b(SK[A-Z0-9]{8})\b", re.IGNORECASE)

_POLAR_PRODUCT_ATTRS: dict[tuple[str, str], str] = {
    (PLAN_PRO, "monthly"): "polar_product_pro_monthly",
    (PLAN_PRO, "quarterly"): "polar_product_pro_quarterly",
    (PLAN_PRO, "yearly"): "polar_product_pro_yearly",
    (PLAN_STUDIO, "monthly"): "polar_product_studio_monthly",
    (PLAN_STUDIO, "quarterly"): "polar_product_studio_quarterly",
    (PLAN_STUDIO, "yearly"): "polar_product_studio_yearly",
}


class PaymentGatewayError(Exception):
    """Raised when an upstream payment gateway call fails or is unconfigured."""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@dataclass(frozen=True, slots=True)
class PaymentLinkResult:
    """Payment instructions / checkout URL returned when creating a payment session."""

    provider: str
    transfer_memo: str
    qr_url: str | None = None
    checkout_url: str | None = None
    bank_name: str | None = None
    bank_account: str | None = None
    bank_account_name: str | None = None


@dataclass(frozen=True, slots=True)
class WebhookVerificationResult:
    """Normalized result after verifying and parsing a provider webhook."""

    verified: bool
    reason: str | None = None
    order_code: str | None = None
    paid_amount: int | None = None
    provider_tx_id: str | None = None
    is_configured: bool = True
    event_type: str | None = None
    customer_email: str | None = None
    user_id: str | None = None
    plan_tier: str | None = None
    billing_cycle: str | None = None
    product_id: str | None = None
    currency: str | None = None
    billing_reason: str | None = None
    period_end: str | None = None
    subscription_status: str | None = None
    subscription_id: str | None = None
    discount_amount: int = 0
    webhook_id: str | None = None


@dataclass(frozen=True, slots=True)
class PaymentStatusResult:
    """Normalized payment status for a single order."""

    order_code: str
    status: str  # pending | paid | expired | cancelled | refunded
    provider_tx_id: str | None = None


def _get_header(headers: Mapping[str, str], name: str) -> str:
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return (v or "").strip()
    return ""


def _extract_shared_secret(headers: Mapping[str, str]) -> str:
    header_secret = _get_header(headers, "x-webhook-secret")
    if header_secret:
        return header_secret
    auth = _get_header(headers, "authorization")
    if not auth:
        return ""
    parts = auth.split(" ", 1)
    if len(parts) == 2 and parts[0].lower() in ("apikey", "bearer"):
        return parts[1].strip()
    return ""


def _extract_order_code(payload: dict[str, Any]) -> str | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
    candidates = [
        payload.get("order_code"),
        payload.get("orderCode"),
        payload.get("content"),
        payload.get("description"),
        data.get("order_code"),
        data.get("orderCode"),
        data.get("description"),
        data.get("content"),
        meta.get("order_code"),
    ]
    for raw in candidates:
        if not raw:
            continue
        match = _ORDER_CODE_RE.search(str(raw))
        if match:
            return match.group(1).upper()
    return None


def _extract_paid_amount(payload: dict[str, Any]) -> int | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    for key in ("transferAmount", "amount", "amount_vnd", "subtotal_amount", "total_amount"):
        val = payload.get(key)
        if val is None:
            val = data.get(key)
        if val is not None:
            try:
                return int(round(float(val)))
            except (TypeError, ValueError):
                return None
    return None


def _extract_tx_id(payload: dict[str, Any]) -> str | None:
    data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    raw_tx = (
        payload.get("referenceCode")
        or payload.get("id")
        or payload.get("tx_id")
        or data.get("reference")
        or data.get("paymentLinkId")
        or data.get("id")
    )
    if raw_tx is None:
        return None
    text = str(raw_tx).strip()
    return text[:128] if text else None


def get_polar_product_id(settings: Settings, plan_tier: str, billing_cycle: str) -> str:
    """Resolve the configured Polar.sh product UUID for (plan_tier, billing_cycle)."""
    attr = _POLAR_PRODUCT_ATTRS.get(
        ((plan_tier or "").strip().lower(), (billing_cycle or "").strip().lower())
    )
    if not attr:
        return ""
    return (getattr(settings, attr, "") or "").strip()


def resolve_plan_from_polar_product(
    settings: Settings,
    product_id: str | None,
) -> tuple[str, str] | None:
    """Reverse-lookup (plan_tier, billing_cycle) from a Polar.sh product UUID."""
    clean = (product_id or "").strip()
    if not clean:
        return None
    for (tier, cycle), attr in _POLAR_PRODUCT_ATTRS.items():
        configured = (getattr(settings, attr, "") or "").strip()
        if configured and configured == clean:
            return tier, cycle
    return None


def is_polar_configured(settings: Settings) -> bool:
    """Return True when Polar access token and at least one product ID are set."""
    if not (settings.polar_access_token or "").strip():
        return False
    return any((getattr(settings, attr, "") or "").strip() for attr in _POLAR_PRODUCT_ATTRS.values())


def _candidate_standard_webhook_keys(secret: str) -> list[bytes]:
    """Derive candidate HMAC key bytes supporting both Polar literal UTF-8 and whsec_ base64."""
    clean = secret.strip()
    if not clean:
        return []
    keys: list[bytes] = [clean.encode("utf-8")]
    for prefix in ("whsec_", "polar_whs_"):
        if clean.startswith(prefix):
            raw_b64 = clean[len(prefix) :]
            if raw_b64:
                pad = "=" * (-len(raw_b64) % 4)
                try:
                    decoded = base64.b64decode(raw_b64 + pad, validate=True)
                    if decoded and decoded not in keys:
                        keys.append(decoded)
                except Exception:
                    pass
            break
    return keys


def verify_standard_webhook_signature(
    raw_body: bytes,
    webhook_id: str,
    webhook_timestamp: str,
    webhook_signature: str,
    secret: str,
    *,
    max_age_seconds: int = 300,
    now_ts: int | None = None,
) -> tuple[bool, str | None]:
    """Verify Polar.sh / Standard Webhooks HMAC-SHA256 signature and timestamp window."""
    if not webhook_id or not webhook_timestamp or not webhook_signature:
        return False, "Missing Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature)"

    try:
        ts_val = int(webhook_timestamp)
    except ValueError:
        return False, "Invalid webhook-timestamp header"

    now = int(time.time()) if now_ts is None else int(now_ts)
    if abs(now - ts_val) > max_age_seconds:
        return False, "Webhook timestamp outside replay tolerance"

    signed_content = f"{webhook_id}.{webhook_timestamp}.".encode() + raw_body
    candidate_keys = _candidate_standard_webhook_keys(secret)
    if not candidate_keys:
        return False, "Polar webhook secret is not configured"

    expected_sigs = [
        base64.b64encode(hmac.new(key, signed_content, hashlib.sha256).digest()).decode("ascii")
        for key in candidate_keys
    ]

    for token in webhook_signature.split():
        parts = token.split(",", 1)
        if len(parts) != 2 or parts[0] != "v1":
            continue
        provided_sig = parts[1].strip()
        for expected_sig in expected_sigs:
            if hmac.compare_digest(provided_sig, expected_sig):
                return True, None

    return False, "Invalid Polar webhook signature"


class PaymentProvider(ABC):
    """Abstract interface every payment gateway adapter must implement."""

    name: str = "generic"

    @abstractmethod
    def create_payment_link(
        self,
        order: PaymentOrder,
        settings: Settings,
    ) -> PaymentLinkResult:
        """Build payment instructions / checkout URL for a pending order."""

    @abstractmethod
    def verify_webhook(
        self,
        headers: Mapping[str, str],
        raw_body: bytes,
        settings: Settings,
    ) -> WebhookVerificationResult:
        """Verify webhook authenticity/signature and extract normalized order data."""

    def get_payment_status(
        self,
        order: PaymentOrder,
        settings: Settings,
    ) -> PaymentStatusResult:
        """Return normalized status for an order (default: DB state + expiry check)."""
        _ = settings
        status = order.status
        if status == "pending":
            exp = as_utc(order.expires_at)
            if exp is not None and exp <= utc_now():
                status = "expired"
        return PaymentStatusResult(
            order_code=order.order_code,
            status=status,
            provider_tx_id=order.provider_tx_id,
        )


class PolarProvider(PaymentProvider):
    """Polar.sh global USD Merchant of Record (Checkout REST API + Standard Webhooks)."""

    name = "polar"

    def create_payment_link(
        self,
        order: PaymentOrder,
        settings: Settings,
    ) -> PaymentLinkResult:
        _ = settings
        return PaymentLinkResult(
            provider=self.name,
            transfer_memo=order.order_code,
            checkout_url=order.checkout_url if order.status == "pending" else None,
        )

    async def create_checkout_session(
        self,
        order: PaymentOrder,
        user: Any,
        settings: Settings,
        *,
        public_origin: str | None = None,
    ) -> tuple[str, str]:
        """Create a hosted checkout session via Polar API (`POST /v1/checkouts/`)."""
        token = (settings.polar_access_token or "").strip()
        if not token:
            raise PaymentGatewayError(
                503,
                "Polar.sh checkout is not configured yet (missing POLAR_ACCESS_TOKEN).",
            )

        product_id = get_polar_product_id(settings, order.plan_tier, order.billing_cycle)
        if not product_id:
            raise PaymentGatewayError(
                503,
                f"Polar.sh product ID is not configured for {order.plan_tier}/{order.billing_cycle}.",
            )

        configured_success = (settings.polar_success_url or "").strip()
        if configured_success:
            if "{ORDER_CODE}" in configured_success:
                success_url = configured_success.replace("{ORDER_CODE}", quote(order.order_code))
            else:
                sep = "&" if "?" in configured_success else "?"
                success_url = (
                    f"{configured_success}{sep}checkout=success"
                    f"&order={quote(order.order_code)}&checkout_id={{CHECKOUT_ID}}"
                )
        elif public_origin:
            origin_clean = public_origin.rstrip("/")
            success_url = (
                f"{origin_clean}/pricing?checkout=success"
                f"&order={quote(order.order_code)}&checkout_id={{CHECKOUT_ID}}"
            )
        else:
            success_url = ""

        base_url = (
            "https://sandbox-api.polar.sh" if settings.polar_sandbox else "https://api.polar.sh"
        )
        body: dict[str, Any] = {
            "products": [product_id],
            "customer_email": user.email,
            "external_customer_id": str(user.id),
            "metadata": {
                "order_code": order.order_code,
                "user_id": str(user.id),
                "plan_tier": order.plan_tier,
                "billing_cycle": order.billing_cycle,
            },
        }
        if success_url:
            body["success_url"] = success_url

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    f"{base_url}/v1/checkouts/",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json=body,
                )
        except httpx.HTTPError as exc:
            raise PaymentGatewayError(
                502,
                f"Could not reach Polar.sh checkout API: {exc}",
            ) from exc

        if resp.status_code not in (200, 201):
            detail = "Polar.sh checkout session creation failed."
            try:
                err_json = resp.json()
                err_msg = err_json.get("detail") or err_json.get("error")
                if err_msg:
                    detail = f"Polar.sh error ({resp.status_code}): {err_msg}"
            except Exception:
                detail = f"Polar.sh error ({resp.status_code})."
            raise PaymentGatewayError(502, detail)

        try:
            data = resp.json()
        except Exception as exc:
            raise PaymentGatewayError(502, "Invalid JSON from Polar.sh checkout API") from exc

        checkout_url = str(data.get("url") or "").strip()
        checkout_id = str(data.get("id") or "").strip()
        if not checkout_url:
            raise PaymentGatewayError(502, "Polar.sh checkout response did not include a checkout URL")
        return checkout_url, checkout_id

    async def create_customer_portal_session(
        self,
        user: Any,
        settings: Settings,
        *,
        return_url: str | None = None,
    ) -> str:
        """Create a pre-authenticated Polar Customer Portal URL (`POST /v1/customer-sessions/`).

        Requires the ``customer_sessions:write`` scope on ``POLAR_ACCESS_TOKEN``.
        Used when an existing Polar subscriber wants to upgrade/switch plans (e.g.
        Pro <-> Studio with automatic proration), change billing cycle, update
        payment method, download invoices, or cancel renewal.
        """
        token = (settings.polar_access_token or "").strip()
        if not token:
            raise PaymentGatewayError(
                503,
                "Polar.sh billing portal is not configured yet (missing POLAR_ACCESS_TOKEN).",
            )

        base_url = (
            "https://sandbox-api.polar.sh" if settings.polar_sandbox else "https://api.polar.sh"
        )
        body: dict[str, Any] = {
            "external_customer_id": str(user.id),
        }
        clean_return = (return_url or "").strip()
        if clean_return.startswith(("https://", "http://")):
            body["return_url"] = clean_return

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    f"{base_url}/v1/customer-sessions/",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json=body,
                )
        except httpx.HTTPError as exc:
            raise PaymentGatewayError(
                502,
                f"Could not reach Polar.sh customer portal API: {exc}",
            ) from exc

        if resp.status_code in (401, 403):
            raise PaymentGatewayError(
                502,
                "Polar access token lacks customer_sessions:write scope or is invalid.",
            )
        if resp.status_code in (404, 422):
            raise PaymentGatewayError(
                404,
                "No Polar customer profile found for this account yet.",
            )
        if resp.status_code not in (200, 201):
            detail = "Polar.sh customer portal session creation failed."
            try:
                err_json = resp.json()
                err_msg = err_json.get("detail") or err_json.get("error")
                if err_msg:
                    detail = f"Polar.sh portal error ({resp.status_code}): {err_msg}"
            except Exception:
                detail = f"Polar.sh portal error ({resp.status_code})."
            raise PaymentGatewayError(502, detail)

        try:
            data = resp.json()
        except Exception as exc:
            raise PaymentGatewayError(502, "Invalid JSON from Polar.sh portal API") from exc

        portal_url = str(data.get("customer_portal_url") or data.get("url") or "").strip()
        if not portal_url:
            raise PaymentGatewayError(
                502,
                "Polar.sh customer session response did not include customer_portal_url",
            )
        return portal_url

    async def find_active_subscription_ids(
        self,
        external_customer_id: str,
        settings: Settings,
    ) -> list[str]:
        """List active Polar subscription UUIDs for ``external_customer_id``."""
        token = (settings.polar_access_token or "").strip()
        if not token:
            raise PaymentGatewayError(
                503,
                "Polar.sh API is not configured yet (missing POLAR_ACCESS_TOKEN).",
            )
        base_url = (
            "https://sandbox-api.polar.sh" if settings.polar_sandbox else "https://api.polar.sh"
        )
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(
                    f"{base_url}/v1/subscriptions/",
                    params={
                        "external_customer_id": external_customer_id,
                        "active": "true",
                        "limit": 20,
                    },
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/json",
                    },
                )
        except httpx.HTTPError as exc:
            raise PaymentGatewayError(
                502,
                f"Could not reach Polar.sh subscriptions API: {exc}",
            ) from exc

        if resp.status_code in (401, 403):
            raise PaymentGatewayError(
                502,
                "Polar access token lacks subscriptions:read scope or is invalid.",
            )
        if resp.status_code == 404:
            return []
        if resp.status_code not in (200, 201):
            raise PaymentGatewayError(
                502,
                f"Polar.sh subscriptions lookup failed ({resp.status_code}).",
            )
        try:
            data = resp.json()
        except Exception:
            return []
        items = data.get("items") if isinstance(data, dict) else []
        if not isinstance(items, list):
            return []
        ids: list[str] = []
        for item in items:
            if isinstance(item, dict):
                sid = str(item.get("id") or "").strip()
                if sid:
                    ids.append(sid)
        return ids

    async def revoke_subscription(
        self,
        subscription_id: str,
        settings: Settings,
    ) -> bool:
        """Immediately cancel and revoke a Polar subscription (`DELETE /v1/subscriptions/{id}`)."""
        token = (settings.polar_access_token or "").strip()
        if not token:
            raise PaymentGatewayError(
                503,
                "Polar.sh API is not configured yet (missing POLAR_ACCESS_TOKEN).",
            )
        clean_id = (subscription_id or "").strip()
        if not clean_id:
            return False
        base_url = (
            "https://sandbox-api.polar.sh" if settings.polar_sandbox else "https://api.polar.sh"
        )
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.delete(
                    f"{base_url}/v1/subscriptions/{quote(clean_id)}",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Accept": "application/json",
                    },
                )
        except httpx.HTTPError as exc:
            raise PaymentGatewayError(
                502,
                f"Could not reach Polar.sh revoke API: {exc}",
            ) from exc

        if resp.status_code in (401, 403):
            raise PaymentGatewayError(
                502,
                "Polar access token lacks subscriptions:write scope or is invalid.",
            )
        if resp.status_code in (200, 202, 204):
            return True
        if resp.status_code == 404:
            return False
        if resp.status_code in (409, 422):
            # Already revoked / already canceled on Polar.
            return False
        detail = f"Polar.sh subscription revoke failed ({resp.status_code})."
        try:
            err_json = resp.json()
            err_msg = err_json.get("detail") or err_json.get("error")
            if err_msg:
                detail = f"Polar.sh revoke error ({resp.status_code}): {err_msg}"
        except Exception:
            pass
        raise PaymentGatewayError(502, detail)

    async def refund_order(
        self,
        polar_order_id: str,
        settings: Settings,
        *,
        reason: str = "fraudulent",
        amount_cents: int | None = None,
        comment: str | None = None,
        revoke_benefits: bool = True,
    ) -> str | None:
        """Issue a refund for a paid Polar order (`POST /v1/refunds/`)."""
        token = (settings.polar_access_token or "").strip()
        if not token:
            raise PaymentGatewayError(
                503,
                "Polar.sh API is not configured yet (missing POLAR_ACCESS_TOKEN).",
            )
        clean_order_id = (polar_order_id or "").strip()
        if clean_order_id.startswith("polar:"):
            clean_order_id = clean_order_id[len("polar:"):].strip()
        if not clean_order_id:
            raise PaymentGatewayError(400, "Missing Polar order ID for refund.")

        allowed_reasons = {
            "duplicate",
            "fraudulent",
            "customer_request",
            "service_disruption",
            "satisfaction_guarantee",
            "other",
        }
        clean_reason = reason.strip().lower() if reason else "other"
        if clean_reason not in allowed_reasons:
            clean_reason = "other"

        if amount_cents is None or int(amount_cents) <= 0:
            raise PaymentGatewayError(
                400,
                "Missing positive refundable amount (in USD cents) required by Polar refunds API.",
            )

        base_url = (
            "https://sandbox-api.polar.sh" if settings.polar_sandbox else "https://api.polar.sh"
        )
        body: dict[str, Any] = {
            "order_id": clean_order_id,
            "amount": int(amount_cents),
            "reason": clean_reason,
            "revoke_benefits": bool(revoke_benefits),
        }
        if comment and comment.strip():
            body["comment"] = comment.strip()[:255]

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.post(
                    f"{base_url}/v1/refunds/",
                    headers={
                        "Authorization": f"Bearer {token}",
                        "Content-Type": "application/json",
                        "Accept": "application/json",
                    },
                    json=body,
                )
        except httpx.HTTPError as exc:
            raise PaymentGatewayError(
                502,
                f"Could not reach Polar.sh refunds API: {exc}",
            ) from exc

        if resp.status_code in (401, 403):
            raise PaymentGatewayError(
                502,
                "Polar access token lacks refunds:write scope or is invalid.",
            )
        if resp.status_code not in (200, 201):
            detail = f"Polar.sh refund failed ({resp.status_code})."
            try:
                err_json = resp.json()
                err_msg = err_json.get("detail") or err_json.get("error")
                if err_msg:
                    detail = f"Polar.sh refund error ({resp.status_code}): {err_msg}"
            except Exception:
                pass
            raise PaymentGatewayError(502, detail)

        try:
            data = resp.json()
            return str(data.get("id") or "").strip() or None
        except Exception:
            return None

    def verify_webhook(
        self,
        headers: Mapping[str, str],
        raw_body: bytes,
        settings: Settings,
    ) -> WebhookVerificationResult:
        secret = (settings.polar_webhook_secret or "").strip()
        if not secret:
            return WebhookVerificationResult(
                verified=False,
                is_configured=False,
                reason="Polar webhook secret is not configured",
            )

        relay_secret = (settings.billing_queue_relay_secret or "").strip()
        provided_relay = _get_header(headers, "x-sk-queue-relay-secret")
        is_trusted_queue_relay = bool(
            relay_secret and provided_relay and hmac.compare_digest(provided_relay, relay_secret)
        )
        # Allow up to 24h (matching Cloudflare Queues Free retention) when relayed
        # from our verified Edge Queue Consumer; enforce strict 5 min direct window.
        max_age_seconds = 86_400 if is_trusted_queue_relay else 300

        webhook_id = _get_header(headers, "webhook-id")
        webhook_timestamp = _get_header(headers, "webhook-timestamp")
        webhook_signature = _get_header(headers, "webhook-signature")

        ok, err = verify_standard_webhook_signature(
            raw_body,
            webhook_id,
            webhook_timestamp,
            webhook_signature,
            secret,
            max_age_seconds=max_age_seconds,
        )
        if not ok:
            return WebhookVerificationResult(verified=False, reason=err)

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return WebhookVerificationResult(verified=False, reason="Invalid JSON payload")

        if not isinstance(payload, dict):
            return WebhookVerificationResult(verified=False, reason="JSON object expected")

        event_type = str(payload.get("type") or "").strip().lower() or None
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
        customer = data.get("customer") if isinstance(data.get("customer"), dict) else {}
        product = data.get("product") if isinstance(data.get("product"), dict) else {}
        subscription = (
            data.get("subscription") if isinstance(data.get("subscription"), dict) else {}
        )

        product_id = str(data.get("product_id") or product.get("id") or "").strip() or None
        resolved_plan = resolve_plan_from_polar_product(settings, product_id)
        plan_tier = (
            resolved_plan[0]
            if resolved_plan
            else (str(meta.get("plan_tier") or "").strip().lower() or None)
        )
        billing_cycle = (
            resolved_plan[1]
            if resolved_plan
            else (str(meta.get("billing_cycle") or "").strip().lower() or None)
        )

        raw_id = str(data.get("id") or "").strip()
        provider_tx_id = f"polar:{raw_id}"[:128] if raw_id else (f"polar:{webhook_id}"[:128] if webhook_id else None)

        paid_amount: int | None = None
        for amount_key in ("net_amount", "subtotal_amount", "amount", "total_amount"):
            val = data.get(amount_key)
            if val is not None:
                try:
                    paid_amount = int(round(float(val)))
                    break
                except (TypeError, ValueError):
                    pass

        customer_email = (
            str(customer.get("email") or data.get("customer_email") or "").strip().lower() or None
        )
        user_id = (
            str(
                meta.get("user_id")
                or customer.get("external_id")
                or data.get("external_customer_id")
                or ""
            ).strip()
            or None
        )
        currency = str(data.get("currency") or "usd").strip().upper() or "USD"
        billing_reason = str(data.get("billing_reason") or "").strip().lower() or None
        period_end = (
            str(
                subscription.get("current_period_end")
                or data.get("current_period_end")
                or ""
            ).strip()
            or None
        )
        if event_type and event_type.startswith("subscription."):
            subscription_status = str(data.get("status") or "").strip().lower() or None
            subscription_id = str(data.get("id") or "").strip() or None
        else:
            subscription_status = str(subscription.get("status") or "").strip().lower() or None
            subscription_id = (
                str(subscription.get("id") or data.get("subscription_id") or "").strip() or None
            )

        discount_amount = 0
        raw_discount = data.get("discount_amount")
        if raw_discount is not None:
            try:
                discount_amount = max(0, int(round(float(raw_discount))))
            except (TypeError, ValueError):
                discount_amount = 0

        return WebhookVerificationResult(
            verified=True,
            order_code=_extract_order_code(payload),
            paid_amount=paid_amount,
            provider_tx_id=provider_tx_id,
            event_type=event_type,
            customer_email=customer_email,
            user_id=user_id,
            plan_tier=plan_tier,
            billing_cycle=billing_cycle,
            product_id=product_id,
            currency=currency,
            billing_reason=billing_reason,
            period_end=period_end,
            subscription_status=subscription_status,
            subscription_id=subscription_id,
            discount_amount=discount_amount,
            webhook_id=webhook_id or None,
        )


class VietQRProvider(PaymentProvider):
    """Legacy VietQR adapter retained for backward compatibility."""

    name = "vietqr"

    def create_payment_link(
        self,
        order: PaymentOrder,
        settings: Settings,
    ) -> PaymentLinkResult:
        bank_bin = (settings.billing_bank_bin or "").strip()
        bank_account = (settings.billing_bank_account or "").strip()
        bank_name = (settings.billing_bank_name or "").strip() or None
        account_name = (settings.billing_bank_account_name or "").strip() or None

        qr_url: str | None = None
        if order.status == "pending" and bank_bin and bank_account:
            base = (
                f"https://img.vietqr.io/image/"
                f"{quote(bank_bin)}-{quote(bank_account)}-compact2.png"
            )
            params = [f"amount={int(order.amount_vnd)}", f"addInfo={quote(order.order_code)}"]
            if account_name:
                params.append(f"accountName={quote(account_name)}")
            qr_url = f"{base}?{'&'.join(params)}"

        return PaymentLinkResult(
            provider=self.name,
            transfer_memo=order.order_code,
            qr_url=qr_url,
            bank_name=bank_name,
            bank_account=bank_account or None,
            bank_account_name=account_name,
        )

    def verify_webhook(
        self,
        headers: Mapping[str, str],
        raw_body: bytes,
        settings: Settings,
    ) -> WebhookVerificationResult:
        expected = (settings.billing_webhook_secret or "").strip()
        if not expected:
            return WebhookVerificationResult(
                verified=False,
                is_configured=False,
                reason="Billing webhook secret is not configured",
            )

        provided = _extract_shared_secret(headers)
        if not provided or not hmac.compare_digest(provided, expected):
            return WebhookVerificationResult(
                verified=False,
                reason="Invalid webhook secret",
            )

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return WebhookVerificationResult(verified=False, reason="Invalid JSON payload")

        if not isinstance(payload, dict):
            return WebhookVerificationResult(verified=False, reason="JSON object expected")

        transfer_type = payload.get("transferType")
        if transfer_type is not None and str(transfer_type).strip().lower() != "in":
            return WebhookVerificationResult(
                verified=True,
                event_type="ignored_outgoing",
                order_code=None,
            )

        return WebhookVerificationResult(
            verified=True,
            order_code=_extract_order_code(payload),
            paid_amount=_extract_paid_amount(payload),
            provider_tx_id=_extract_tx_id(payload),
        )


class SePayProvider(VietQRProvider):
    """Legacy SePay adapter."""

    name = "sepay"


class PayOSProvider(VietQRProvider):
    """Legacy PayOS adapter supporting HMAC-SHA256 payload signature or shared-secret header."""

    name = "payos"

    def verify_webhook(
        self,
        headers: Mapping[str, str],
        raw_body: bytes,
        settings: Settings,
    ) -> WebhookVerificationResult:
        expected = (settings.billing_webhook_secret or "").strip()
        if not expected:
            return WebhookVerificationResult(
                verified=False,
                is_configured=False,
                reason="Billing webhook secret is not configured",
            )

        try:
            payload = json.loads(raw_body.decode("utf-8"))
        except Exception:
            return WebhookVerificationResult(verified=False, reason="Invalid JSON payload")
        if not isinstance(payload, dict):
            return WebhookVerificationResult(verified=False, reason="JSON object expected")

        sig = str(payload.get("signature") or "").strip().lower()
        data = payload.get("data")
        if sig and isinstance(data, dict):

            def _canonical_value(val: Any) -> str:
                if val is None or val == "null" or val == "undefined":
                    return ""
                if isinstance(val, (dict, list)):
                    return json.dumps(val, separators=(",", ":"), ensure_ascii=False, sort_keys=True)
                return str(val)

            canonical = "&".join(f"{k}={_canonical_value(data[k])}" for k in sorted(data.keys()))
            computed = hmac.new(
                expected.encode("utf-8"),
                canonical.encode("utf-8"),
                hashlib.sha256,
            ).hexdigest()
            if not hmac.compare_digest(sig, computed):
                return WebhookVerificationResult(
                    verified=False,
                    reason="Invalid PayOS HMAC signature",
                )
            data_code = data.get("code") if "code" in data else payload.get("code")
            if payload.get("success") is False or (
                data_code is not None and str(data_code).strip() != "00"
            ):
                return WebhookVerificationResult(
                    verified=True,
                    event_type="payment_failed",
                    order_code=None,
                )
            signed_payload = {"data": data}
            return WebhookVerificationResult(
                verified=True,
                order_code=_extract_order_code(signed_payload),
                paid_amount=_extract_paid_amount(signed_payload),
                provider_tx_id=_extract_tx_id(signed_payload),
            )

        return super().verify_webhook(headers, raw_body, settings)


class ManualProvider(VietQRProvider):
    """Manual / admin confirmation adapter."""

    name = "manual"


_PROVIDERS: dict[str, PaymentProvider] = {
    "polar": PolarProvider(),
    "vietqr": VietQRProvider(),
    "sepay": SePayProvider(),
    "payos": PayOSProvider(),
    "manual": ManualProvider(),
    "generic": PolarProvider(),
}


def get_payment_provider(provider_name: str | None) -> PaymentProvider:
    """Resolve a registered payment gateway adapter by name (defaults to Polar.sh)."""
    key = (provider_name or "polar").strip().lower()
    return _PROVIDERS.get(key, _PROVIDERS["polar"])


def list_payment_providers() -> list[str]:
    """Return all supported payment provider identifiers."""
    return sorted(_PROVIDERS.keys())

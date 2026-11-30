"""Provider-agnostic Payment Gateway interface and concrete adapters.

Core billing logic (order lifecycle, idempotent fulfillment, plan extension)
only talks to ``PaymentProvider``. Adding Stripe, LemonSqueezy, PayOS, or SePay
requires implementing a new adapter without modifying the billing router.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
from abc import ABC, abstractmethod
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from packages.core.settings import Settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import PaymentOrder

_ORDER_CODE_RE = re.compile(r"\b(SK[A-Z0-9]{8})\b", re.IGNORECASE)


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


@dataclass(frozen=True, slots=True)
class PaymentStatusResult:
    """Normalized payment status for a single order."""

    order_code: str
    status: str  # pending | paid | expired | cancelled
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
    candidates = [
        payload.get("order_code"),
        payload.get("orderCode"),
        payload.get("content"),
        payload.get("description"),
        data.get("order_code"),
        data.get("orderCode"),
        data.get("description"),
        data.get("content"),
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
    for key in ("transferAmount", "amount", "amount_vnd"):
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
    )
    if raw_tx is None:
        return None
    text = str(raw_tx).strip()
    return text[:128] if text else None


class PaymentProvider(ABC):
    """Abstract interface every payment gateway adapter must implement."""

    name: str = "generic"

    @abstractmethod
    def create_payment_link(
        self,
        order: PaymentOrder,
        settings: Settings,
    ) -> PaymentLinkResult:
        """Build payment link / VietQR instructions for a pending order."""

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


class VietQRProvider(PaymentProvider):
    """Static/dynamic VietQR image generator + shared-secret webhook verification."""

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

        return WebhookVerificationResult(
            verified=True,
            order_code=_extract_order_code(payload),
            paid_amount=_extract_paid_amount(payload),
            provider_tx_id=_extract_tx_id(payload),
        )


class SePayProvider(VietQRProvider):
    """SePay adapter (VietQR + Authorization: Apikey <secret> webhook)."""

    name = "sepay"


class PayOSProvider(VietQRProvider):
    """PayOS adapter supporting HMAC-SHA256 payload signature or shared-secret header."""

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

        # 1. Verify PayOS canonical HMAC-SHA256 signature over sorted `data` fields if present.
        sig = str(payload.get("signature") or "").strip().lower()
        data = payload.get("data")
        if sig and isinstance(data, dict):
            def _canonical_value(val: Any) -> str:
                if val is None or val == "null" or val == "undefined":
                    return ""
                if isinstance(val, (dict, list)):
                    return json.dumps(val, separators=(",", ":"), ensure_ascii=False, sort_keys=True)
                return str(val)

            canonical = "&".join(
                f"{k}={_canonical_value(data[k])}" for k in sorted(data.keys())
            )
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
            return WebhookVerificationResult(
                verified=True,
                order_code=_extract_order_code(payload),
                paid_amount=_extract_paid_amount(payload),
                provider_tx_id=_extract_tx_id(payload),
            )

        # 2. Fallback to shared-secret header verification when testing/proxying.
        return super().verify_webhook(headers, raw_body, settings)


class ManualProvider(VietQRProvider):
    """Manual / offline transfer confirmation adapter."""

    name = "manual"


_PROVIDERS: dict[str, PaymentProvider] = {
    "vietqr": VietQRProvider(),
    "sepay": SePayProvider(),
    "payos": PayOSProvider(),
    "manual": ManualProvider(),
    "generic": VietQRProvider(),
}


def get_payment_provider(provider_name: str | None) -> PaymentProvider:
    """Resolve a registered payment gateway adapter by name."""
    key = (provider_name or "vietqr").strip().lower()
    return _PROVIDERS.get(key, _PROVIDERS["vietqr"])


def list_payment_providers() -> list[str]:
    """Return all supported payment provider identifiers."""
    return sorted(_PROVIDERS.keys())

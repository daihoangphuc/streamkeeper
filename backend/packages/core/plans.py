"""Subscription plan tiers and per-user quota/feature entitlements."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any

from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc, utc_now

if TYPE_CHECKING:
    from packages.db.models import User

PLAN_FREE = "free"
PLAN_PRO = "pro"
PLAN_STUDIO = "studio"
PLAN_UNLIMITED = "unlimited"
ALLOWED_PLAN_TIERS = frozenset({PLAN_FREE, PLAN_PRO, PLAN_STUDIO, PLAN_UNLIMITED})
SELLABLE_PLAN_TIERS = (PLAN_FREE, PLAN_PRO, PLAN_STUDIO)
PAID_PLAN_TIERS = frozenset({PLAN_PRO, PLAN_STUDIO})

FREE_MAX_TARGETS = 2
PRO_MAX_TARGETS = 10
STUDIO_MAX_TARGETS = 35

BILLING_CYCLE_DAYS: dict[str, int] = {
    "monthly": 30,
    "quarterly": 90,
    "yearly": 365,
}

# Primary global pricing in USD cents (Polar.sh Merchant of Record).
# Quarterly saves ~16–17%, yearly saves ~28–30%.
PLAN_PRICES_USD_CENTS: dict[str, dict[str, int]] = {
    PLAN_FREE: {"monthly": 0, "quarterly": 0, "yearly": 0},
    PLAN_PRO: {"monthly": 599, "quarterly": 1499, "yearly": 4999},
    PLAN_STUDIO: {"monthly": 1499, "quarterly": 3799, "yearly": 12999},
}

# Reference localized VND amounts retained for historical/manual billing compatibility.
PLAN_PRICES_VND: dict[str, dict[str, int]] = {
    PLAN_FREE: {"monthly": 0, "quarterly": 0, "yearly": 0},
    PLAN_PRO: {"monthly": 99_000, "quarterly": 249_000, "yearly": 890_000},
    PLAN_STUDIO: {"monthly": 299_000, "quarterly": 749_000, "yearly": 2_690_000},
}


def resolve_plan_price_usd_cents(plan_tier: str, billing_cycle: str) -> tuple[int, int]:
    """Return (amount_usd_cents, duration_days) for a sellable paid plan_tier and billing_cycle."""
    tier = (plan_tier or "").strip().lower()
    cycle = (billing_cycle or "").strip().lower()
    if tier not in PAID_PLAN_TIERS:
        raise ValueError(f"Unsupported paid plan tier: {tier}")
    if cycle not in BILLING_CYCLE_DAYS:
        raise ValueError(f"Unsupported billing cycle: {cycle}")
    return PLAN_PRICES_USD_CENTS[tier][cycle], BILLING_CYCLE_DAYS[cycle]


def resolve_plan_price(plan_tier: str, billing_cycle: str) -> tuple[int, int]:
    """Return (amount_vnd, duration_days) for a sellable paid plan_tier and billing_cycle."""
    tier = (plan_tier or "").strip().lower()
    cycle = (billing_cycle or "").strip().lower()
    if tier not in PAID_PLAN_TIERS:
        raise ValueError(f"Unsupported paid plan tier: {tier}")
    if cycle not in BILLING_CYCLE_DAYS:
        raise ValueError(f"Unsupported billing cycle: {cycle}")
    return PLAN_PRICES_VND[tier][cycle], BILLING_CYCLE_DAYS[cycle]


@dataclass(frozen=True, slots=True)
class UserEntitlements:
    """Resolved effective plan entitlements for a user at the current instant."""

    plan_tier: str
    configured_plan_tier: str
    is_plan_expired: bool
    plan_expires_at: datetime | None
    max_targets: int
    can_export_mp4: bool


def is_privileged_role(user: User | Any, settings: Settings | None = None) -> bool:
    """Return True if the user holds owner/admin role or matches ADMIN_EMAILS."""
    role = (getattr(user, "role", None) or "").strip().lower()
    if role in ("owner", "admin"):
        return True
    cfg = settings or get_settings()
    email = (getattr(user, "email", None) or "").strip().lower()
    return bool(email and email in cfg.admin_emails_set)


def resolve_user_entitlements(
    user: User | Any,
    settings: Settings | None = None,
) -> UserEntitlements:
    """Resolve effective plan tier, target quota, and MP4 export capability for a user.

    Preserves backward compatibility when ``plan_tier`` is unset (``None``) for
    legacy records and unit tests that rely on ``settings.max_targets_per_user``.
    """
    cfg = settings or get_settings()
    privileged = is_privileged_role(user, cfg)
    raw_tier = (getattr(user, "plan_tier", None) or "").strip().lower() or None
    override = getattr(user, "max_targets_override", None)
    exp = as_utc(getattr(user, "plan_expires_at", None))

    if raw_tier is None:
        if privileged:
            max_targets = (
                max(0, int(override))
                if override is not None
                else max(0, int(cfg.max_targets_per_user))
            )
            return UserEntitlements(
                plan_tier=PLAN_UNLIMITED,
                configured_plan_tier=PLAN_UNLIMITED,
                is_plan_expired=False,
                plan_expires_at=exp,
                max_targets=max_targets,
                can_export_mp4=True,
            )
        max_targets = max(0, int(override)) if override is not None else FREE_MAX_TARGETS
        return UserEntitlements(
            plan_tier=PLAN_FREE,
            configured_plan_tier=PLAN_FREE,
            is_plan_expired=False,
            plan_expires_at=exp,
            max_targets=max_targets,
            can_export_mp4=False,
        )

    configured = raw_tier if raw_tier in ALLOWED_PLAN_TIERS else PLAN_FREE
    is_expired = bool(
        exp is not None
        and exp <= utc_now()
        and configured != PLAN_FREE
        and not privileged
    )
    effective = PLAN_FREE if is_expired else configured

    if privileged and effective == PLAN_UNLIMITED:
        max_targets = 0
        can_export_mp4 = True
    else:
        default_limit = (
            0
            if effective == PLAN_UNLIMITED
            else STUDIO_MAX_TARGETS
            if effective == PLAN_STUDIO
            else PRO_MAX_TARGETS
            if effective == PLAN_PRO
            else FREE_MAX_TARGETS
        )
        max_targets = (
            max(0, int(override))
            if override is not None and not is_expired
            else default_limit
        )
        can_export_mp4 = effective in (PLAN_PRO, PLAN_STUDIO, PLAN_UNLIMITED)

    return UserEntitlements(
        plan_tier=effective,
        configured_plan_tier=configured,
        is_plan_expired=is_expired,
        plan_expires_at=exp,
        max_targets=max_targets,
        can_export_mp4=can_export_mp4,
    )

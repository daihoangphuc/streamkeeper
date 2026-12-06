"""Subscription plan tiers and per-user quota/feature entitlements."""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc, utc_now

if TYPE_CHECKING:
    from packages.db.models import User

PLAN_FREE = "free"
PLAN_PRO = "pro"
PLAN_STUDIO = "studio"
PLAN_UNLIMITED = "unlimited"
PLAN_EXPIRED = "expired"
ALLOWED_PLAN_TIERS = frozenset({PLAN_FREE, PLAN_PRO, PLAN_STUDIO, PLAN_UNLIMITED})
SELLABLE_PLAN_TIERS = (PLAN_FREE, PLAN_PRO, PLAN_STUDIO)
PAID_PLAN_TIERS = frozenset({PLAN_PRO, PLAN_STUDIO})

FREE_TRIAL_DAYS = 7
FREE_MAX_TARGETS = 2
PRO_MAX_TARGETS = 10
STUDIO_MAX_TARGETS = 35


def default_trial_expires_at(now: datetime | None = None) -> datetime:
    """Return the default 7-day Free Trial expiration timestamp in UTC."""
    base = as_utc(now) if now is not None else utc_now()
    return base + timedelta(days=FREE_TRIAL_DAYS)


def _remaining_days_ceil(exp: datetime | None, now: datetime) -> int | None:
    if exp is None:
        return None
    remaining_seconds = (exp - now).total_seconds()
    if remaining_seconds <= 0:
        return 0
    return max(1, math.ceil(remaining_seconds / 86400.0))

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
    is_trial: bool = False
    is_unlimited: bool = False
    can_record: bool = True
    trial_days_remaining: int | None = None

    @property
    def is_paid_active(self) -> bool:
        """True when the user currently holds a non-expired paid subscription tier."""
        return self.plan_tier in PAID_PLAN_TIERS and not self.is_plan_expired


PLAN_TIER_RANK: dict[str, int] = {
    PLAN_FREE: 0,
    PLAN_PRO: 1,
    PLAN_STUDIO: 2,
    PLAN_UNLIMITED: 3,
}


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
    """Resolve effective plan tier, target quota, recording & MP4 export capability.

    Free accounts operate as a 7-day Free Trial (`plan_tier="free"` with
    `plan_expires_at`). When any non-privileged plan (`free` trial, `pro`, or
    `studio`) reaches `plan_expires_at`, the user transitions to `PLAN_EXPIRED`
    with `can_record=False`, `max_targets=0`, and `can_export_mp4=False` while
    retaining read-only playback of existing recordings.
    """
    cfg = settings or get_settings()
    now = utc_now()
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
                is_trial=False,
                is_unlimited=(max_targets == 0),
                can_record=True,
                trial_days_remaining=None,
            )
        is_expired = bool(exp is not None and exp <= now)
        if is_expired:
            return UserEntitlements(
                plan_tier=PLAN_EXPIRED,
                configured_plan_tier=PLAN_FREE,
                is_plan_expired=True,
                plan_expires_at=exp,
                max_targets=0,
                can_export_mp4=False,
                is_trial=True,
                is_unlimited=False,
                can_record=False,
                trial_days_remaining=0,
            )
        max_targets = max(0, int(override)) if override is not None else FREE_MAX_TARGETS
        return UserEntitlements(
            plan_tier=PLAN_FREE,
            configured_plan_tier=PLAN_FREE,
            is_plan_expired=False,
            plan_expires_at=exp,
            max_targets=max_targets,
            can_export_mp4=False,
            is_trial=True,
            is_unlimited=False,
            can_record=True,
            trial_days_remaining=_remaining_days_ceil(exp, now),
        )

    configured = raw_tier if raw_tier in ALLOWED_PLAN_TIERS else PLAN_FREE
    is_trial = bool(configured == PLAN_FREE and not privileged)
    is_expired = bool(
        exp is not None
        and exp <= now
        and configured != PLAN_UNLIMITED
        and not privileged
    )
    if is_expired:
        return UserEntitlements(
            plan_tier=PLAN_EXPIRED,
            configured_plan_tier=configured,
            is_plan_expired=True,
            plan_expires_at=exp,
            max_targets=0,
            can_export_mp4=False,
            is_trial=is_trial,
            is_unlimited=False,
            can_record=False,
            trial_days_remaining=0 if is_trial else None,
        )

    effective = configured
    if privileged and effective == PLAN_UNLIMITED:
        max_targets = 0
        is_unlimited = True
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
        max_targets = max(0, int(override)) if override is not None else default_limit
        is_unlimited = bool(effective == PLAN_UNLIMITED and max_targets == 0)
        can_export_mp4 = effective in (PLAN_PRO, PLAN_STUDIO, PLAN_UNLIMITED)

    return UserEntitlements(
        plan_tier=effective,
        configured_plan_tier=configured,
        is_plan_expired=False,
        plan_expires_at=exp,
        max_targets=max_targets,
        can_export_mp4=can_export_mp4,
        is_trial=is_trial,
        is_unlimited=is_unlimited,
        can_record=True,
        trial_days_remaining=_remaining_days_ceil(exp, now) if is_trial else None,
    )

"""Background sweeper that pauses active targets once a user's trial or paid plan expires."""
from __future__ import annotations

import asyncio
from datetime import timedelta

from sqlalchemy import exists, or_, select

from apps.api.auth import invalidate_api_key_cache
from apps.api.routers.users import erase_user_personal_data
from apps.api.target_service import enforce_user_target_cap
from packages.core.logging import get_logger
from packages.core.plans import PLAN_FREE, is_privileged_role, resolve_user_entitlements
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import utc_now
from packages.db.models import AuditLog, PaymentOrder, User, UserTarget
from packages.db.session import session_scope

log = get_logger("worker.plan_expiry")

PLAN_EXPIRY_SWEEP_INTERVAL_SECONDS = 900  # 15 minutes


async def enforce_expired_plans_once(settings: Settings | None = None) -> int:
    """Pause active targets for every non-privileged user whose trial/plan has expired.

    Idempotent & write-free when idle: only touches users who still have at least
    one active ``UserTarget`` past ``plan_expires_at``.
    """
    cfg = settings or get_settings()
    now = utc_now()
    has_active_target = exists().where(
        UserTarget.user_id == User.id,
        UserTarget.status == "active",
    )

    total_paused = 0
    affected_user_ids = []
    async with session_scope() as session:
        expired_users = (
            await session.execute(
                select(User).where(
                    User.plan_expires_at.is_not(None),
                    User.plan_expires_at <= now,
                    has_active_target,
                )
            )
        ).scalars().all()

        if not expired_users:
            return 0

        for user in expired_users:
            if is_privileged_role(user, cfg):
                continue
            ent = resolve_user_entitlements(user, cfg)
            if ent.can_record:
                continue
            paused = await enforce_user_target_cap(session, user)
            if paused > 0:
                total_paused += paused
                affected_user_ids.append(user.id)
                action = (
                    "subscription.trial_expired"
                    if ent.configured_plan_tier == PLAN_FREE
                    else "subscription.plan_expired"
                )
                session.add(
                    AuditLog(
                        user_id=user.id,
                        action=action,
                        resource_type="user",
                        resource_id=str(user.id),
                        payload_json={
                            "configured_plan_tier": ent.configured_plan_tier,
                            "plan_expires_at": (
                                ent.plan_expires_at.isoformat() if ent.plan_expires_at else None
                            ),
                            "paused_targets": paused,
                        },
                    )
                )

        if total_paused > 0:
            await session.commit()

    for uid in affected_user_ids:
        invalidate_api_key_cache(uid)

    if total_paused > 0:
        log.info(
            "plan_expiry.enforced",
            users_affected=len(affected_user_ids),
            paused_targets=total_paused,
        )
    return total_paused


async def purge_expired_trial_accounts_once(settings: Settings | None = None) -> int:
    """Data minimization sweeper: auto-purge inactive expired Free Trial accounts after grace window.

    Only deletes non-privileged `free` (or NULL tier) accounts whose `plan_expires_at` is older
    than `EXPIRED_TRIAL_PURGE_DAYS` AND that have zero paid/refunded billing orders.
    """
    cfg = settings or get_settings()
    purge_days = int(getattr(cfg, "expired_trial_purge_days", 30) or 0)
    if purge_days <= 0 or not bool(getattr(cfg, "free_trial_enforced", True)):
        return 0

    cutoff = utc_now() - timedelta(days=purge_days)
    has_paid_order = exists().where(
        PaymentOrder.user_id == User.id,
        PaymentOrder.status.in_(("paid", "refunded")),
    )

    purged_user_ids = []
    async with session_scope() as session:
        candidates = (
            await session.execute(
                select(User)
                .where(
                    User.plan_expires_at.is_not(None),
                    User.plan_expires_at <= cutoff,
                    or_(User.plan_tier.is_(None), User.plan_tier == PLAN_FREE),
                    ~has_paid_order,
                )
                .limit(50)
            )
        ).scalars().all()

        if not candidates:
            return 0

        for user in candidates:
            if is_privileged_role(user, cfg):
                continue
            ent = resolve_user_entitlements(user, cfg)
            if not ent.is_plan_expired or ent.configured_plan_tier != PLAN_FREE:
                continue
            uid = user.id
            auth_sub = user.auth_subject
            u_email = user.email
            await erase_user_personal_data(
                session,
                user,
                action="user.expired_trial_auto_purged",
                consent_withdrawn=False,
            )
            purged_user_ids.append((uid, auth_sub, u_email))

        if purged_user_ids:
            await session.commit()

    for uid, auth_sub, u_email in purged_user_ids:
        invalidate_api_key_cache(uid, auth_subject=auth_sub, email=u_email)

    if purged_user_ids:
        log.info(
            "plan_expiry.expired_trials_purged",
            purged_accounts=len(purged_user_ids),
            grace_days=purge_days,
        )
    return len(purged_user_ids)


async def plan_expiry_sweeper_loop(
    interval_seconds: int = PLAN_EXPIRY_SWEEP_INTERVAL_SECONDS,
) -> None:
    """Periodically enforce expired 7-day trials and paid subscriptions."""
    await asyncio.sleep(30)
    while True:
        try:
            await enforce_expired_plans_once()
            await purge_expired_trial_accounts_once()
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("plan_expiry.sweep_failed", err=str(exc))
        await asyncio.sleep(max(60, int(interval_seconds)))

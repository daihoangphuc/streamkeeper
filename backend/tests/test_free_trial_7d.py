"""End-to-end regression suite for the 7-Day Free Trial subscription lifecycle."""
from __future__ import annotations

import importlib.util
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from fastapi.responses import Response
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import billing, recordings, targets, users
from apps.api.schemas import TargetBulkCreate, TargetCreate
from apps.poller import main as poller_main
from apps.worker.plan_expiry import enforce_expired_plans_once
from packages.adapters.base import LiveStatus
from packages.core.plans import (
    FREE_MAX_TARGETS,
    FREE_TRIAL_DAYS,
    PLAN_EXPIRED,
    PLAN_FREE,
    PLAN_PRO,
    PLAN_UNLIMITED,
    default_trial_expires_at,
    resolve_user_entitlements,
)
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    AuditLog,
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope

REPO_ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def _enable_billing_mode(monkeypatch):
    monkeypatch.setattr(get_settings(), "billing_mode", "enabled")


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


def _dummy_request(lang: str = "en"):
    req = MagicMock()
    req.state = SimpleNamespace(lang=lang, auth_type="api_key")
    return req


@pytest.mark.asyncio
async def test_active_trial_and_expired_trial_entitlements_and_readonly_playback():
    await _setup_db()
    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        trial_user = User(
            email=f"trial_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=default_trial_expires_at(),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([plat, trial_user])
        await session.flush()

        # 1. Active 7-day trial profile & target creation up to cap (2)
        req = _dummy_request("en")
        prof = await users.get_current_user_profile(req, trial_user, session)
        assert prof.plan_tier == PLAN_FREE
        assert prof.is_trial is True
        assert prof.is_plan_expired is False
        assert prof.is_unlimited is False
        assert prof.can_record is True
        assert prof.trial_days_remaining == FREE_TRIAL_DAYS
        assert prof.max_targets == FREE_MAX_TARGETS
        assert prof.can_export_mp4 is False

        t1 = await targets.create_target(
            TargetCreate(platform=plat.code, username=f"trial_ch1_{uuid4().hex[:4]}"),
            req,
            session,
            trial_user,
        )
        # Attach a finished recording to verify read-only playback survives trial expiry
        rs = RecordingSession(target_id=t1.id, status="finished")
        session.add(rs)
        await session.flush()
        rf = RecordingFile(
            session_id=rs.id,
            storage_key=f"trial/{uuid4().hex}/index.m3u8",
            format="hls",
            state="ready",
            file_size_bytes=1024,
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=trial_user.id, recording_file_id=rf.id))
        await session.commit()

        # 2. Trial expires -> effective tier becomes `expired`, max_targets=0, is_unlimited=False
        trial_user.plan_expires_at = utc_now() - timedelta(minutes=2)
        await session.commit()

        ent = resolve_user_entitlements(trial_user)
        assert ent.plan_tier == PLAN_EXPIRED
        assert ent.configured_plan_tier == PLAN_FREE
        assert ent.is_trial is True
        assert ent.is_plan_expired is True
        assert ent.is_unlimited is False
        assert ent.can_record is False
        assert ent.max_targets == 0
        assert ent.trial_days_remaining == 0

        # 3. Expired user CANNOT add targets (single or bulk) or re-enable paused targets -> 403
        with pytest.raises(HTTPException) as exc_add:
            await targets.create_target(
                TargetCreate(platform=plat.code, username=f"trial_ch2_{uuid4().hex[:4]}"),
                req,
                session,
                trial_user,
            )
        assert exc_add.value.status_code == 403
        assert "7-day free trial has expired" in str(exc_add.value.detail).lower()

        with pytest.raises(HTTPException) as exc_bulk:
            await targets.create_targets_bulk(
                TargetBulkCreate(platform=plat.code, usernames=[f"trial_ch3_{uuid4().hex[:4]}"]),
                req,
                session,
                trial_user,
            )
        assert exc_bulk.value.status_code == 403

        # 4. Existing recordings remain viewable (read-only access preserved!)
        rec_list = await recordings.list_recordings(
            request=req,
            response=Response(),
            target_id=None,
            limit=20,
            offset=0,
            session=session,
            user=trial_user,
        )
        assert any(r.id == rf.id for r in rec_list)

        # 5. User can still delete targets even after trial expiry
        del_res = await targets.delete_target(t1.id, req, session, trial_user)
        assert del_res.detail
        assert del_res.archived is True or del_res.purged is True


@pytest.mark.asyncio
async def test_plan_expiry_sweeper_pauses_expired_only_and_preserves_shared_paid_targets():
    await _setup_db()
    async with session_scope() as session:
        plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        expired_trial = User(
            email=f"exp_sw_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=utc_now() - timedelta(hours=1),
        )
        active_pro = User(
            email=f"act_pro_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_PRO,
            plan_expires_at=utc_now() + timedelta(days=20),
        )
        admin = User(
            email=f"adm_sw_{uuid4().hex[:6]}@ex.com",
            role="owner",
            plan_tier=PLAN_UNLIMITED,
            plan_expires_at=utc_now() - timedelta(days=3),
        )
        session.add_all([plat, expired_trial, active_pro, admin])
        await session.flush()

        solo_target = Target(
            platform_id=plat.id,
            external_username=f"solo_{uuid4().hex[:6]}",
            status="active",
        )
        shared_target = Target(
            platform_id=plat.id,
            external_username=f"shared_{uuid4().hex[:6]}",
            status="active",
        )
        admin_target = Target(
            platform_id=plat.id,
            external_username=f"admin_{uuid4().hex[:6]}",
            status="active",
        )
        session.add_all([solo_target, shared_target, admin_target])
        await session.flush()

        session.add_all(
            [
                UserTarget(user_id=expired_trial.id, target_id=solo_target.id, status="active"),
                UserTarget(user_id=expired_trial.id, target_id=shared_target.id, status="active"),
                UserTarget(user_id=active_pro.id, target_id=shared_target.id, status="active"),
                UserTarget(user_id=admin.id, target_id=admin_target.id, status="active"),
            ]
        )
        await session.commit()

        solo_id = solo_target.id
        shared_id = shared_target.id
        admin_tid = admin_target.id
        expired_uid = expired_trial.id
        pro_uid = active_pro.id

    paused = await enforce_expired_plans_once()
    assert paused >= 2

    # Second run must be idempotent (0 writes for already-paused rows)
    paused_again = await enforce_expired_plans_once()
    assert paused_again == 0

    async with session_scope() as session:
        # Expired user's links are both paused
        ut_solo = await session.get(UserTarget, {"user_id": expired_uid, "target_id": solo_id})
        ut_shared_exp = await session.get(UserTarget, {"user_id": expired_uid, "target_id": shared_id})
        ut_shared_pro = await session.get(UserTarget, {"user_id": pro_uid, "target_id": shared_id})
        assert ut_solo and ut_solo.status == "paused"
        assert ut_shared_exp and ut_shared_exp.status == "paused"
        assert ut_shared_pro and ut_shared_pro.status == "active"

        # Solo target paused; shared target STAYS ACTIVE for paying Pro user; admin target STAYS ACTIVE
        t_solo = await session.get(Target, solo_id)
        t_shared = await session.get(Target, shared_id)
        t_admin = await session.get(Target, admin_tid)
        assert t_solo and t_solo.status == "paused"
        assert t_shared and t_shared.status == "active"
        assert t_admin and t_admin.status == "active"

        audit = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.user_id == expired_uid,
                    AuditLog.action == "subscription.trial_expired",
                )
            )
        ).scalar_one_or_none()
        assert audit is not None


@pytest.mark.asyncio
async def test_poller_skips_expired_trial_targets_immediately():
    await _setup_db()
    plat_code = f"tk_poll_{uuid4().hex[:6]}"
    async with session_scope() as session:
        plat = Platform(code=plat_code, display_name="TikTok", adapter_class="dummy")
        expired_user = User(
            email=f"poll_exp_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=utc_now() - timedelta(seconds=30),
        )
        active_user = User(
            email=f"poll_act_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            plan_expires_at=utc_now() + timedelta(days=5),
        )
        session.add_all([plat, expired_user, active_user])
        await session.flush()

        t_expired = Target(
            platform_id=plat.id,
            external_username=f"exp_live_{uuid4().hex[:6]}",
            status="active",
        )
        t_active = Target(
            platform_id=plat.id,
            external_username=f"act_live_{uuid4().hex[:6]}",
            status="active",
        )
        session.add_all([t_expired, t_active])
        await session.flush()

        session.add_all(
            [
                UserTarget(user_id=expired_user.id, target_id=t_expired.id, status="active"),
                UserTarget(user_id=active_user.id, target_id=t_active.id, status="active"),
            ]
        )
        await session.commit()
        exp_tid = t_expired.id
        act_tid = t_active.id
        exp_uname = t_expired.external_username
        act_uname = t_active.external_username

    checked_usernames: list[str] = []

    class _FakeAdapter:
        async def check_live(self, resolved):
            checked_usernames.append(resolved.external_username)
            return LiveStatus(is_live=True, room_id="room_1", title="Live")

    class _FakeRegistry:
        def get(self, code: str):
            return _FakeAdapter() if code == plat_code else None

    await poller_main.poll_cycle(_FakeRegistry(), get_settings())  # type: ignore[arg-type]

    assert act_uname in checked_usernames
    assert exp_uname not in checked_usernames

    async with session_scope() as session:
        exp_sessions = (
            await session.execute(
                select(RecordingSession).where(RecordingSession.target_id == exp_tid)
            )
        ).scalars().all()
        act_sessions = (
            await session.execute(
                select(RecordingSession).where(RecordingSession.target_id == act_tid)
            )
        ).scalars().all()
        assert len(exp_sessions) == 0
        assert len(act_sessions) == 1


@pytest.mark.asyncio
async def test_admin_create_free_defaults_to_7d_trial_and_expired_filter_and_billing_plans():
    await _setup_db()
    async with session_scope() as session:
        admin = User(email=f"adm_tr_{uuid4().hex[:6]}@ex.com", role="owner", plan_tier=PLAN_UNLIMITED)
        session.add(admin)
        await session.commit()

        created = await users.create_user(
            payload=users.UserCreateIn(email=f"new_tr_{uuid4().hex[:6]}@ex.com", role="member"),
            current_user=admin,
            db=session,
        )
        assert created.plan_tier == PLAN_FREE
        assert created.is_trial is True
        assert created.trial_days_remaining == FREE_TRIAL_DAYS
        assert created.plan_expires_at is not None

        # Expire user via admin update and confirm `plan=expired` filter finds them
        await users.update_user(
            user_id=created.id,
            payload=users.UserUpdateIn(plan_expires_at=utc_now() - timedelta(hours=2)),
            current_user=admin,
            db=session,
        )
        listed = await users.list_users(
            page=1,
            page_size=20,
            q=created.email,
            role=None,
            plan=PLAN_EXPIRED,
            current_user=admin,
            db=session,
        )
        assert listed.total == 1
        assert listed.items[0].plan_tier == PLAN_EXPIRED
        assert listed.items[0].is_plan_expired is True
        assert listed.items[0].max_targets == 0
        assert listed.items[0].is_unlimited is False

    plans_out = await billing.get_billing_plans()
    assert plans_out.trial_days == FREE_TRIAL_DAYS
    free_plan = next(p for p in plans_out.plans if p.id == PLAN_FREE)
    assert free_plan.is_trial is True
    assert free_plan.trial_days == FREE_TRIAL_DAYS


def test_alembic_0028_migration_backfills_legacy_free_users_only(tmp_path: Path):
    db_path = tmp_path / "mig_0028.db"
    sync_engine = sa.create_engine(f"sqlite:///{db_path}")
    with sync_engine.begin() as conn:
        conn.execute(
            sa.text(
                "CREATE TABLE users ("
                "id TEXT PRIMARY KEY, "
                "email TEXT NOT NULL, "
                "role TEXT NOT NULL, "
                "plan_tier TEXT, "
                "plan_expires_at TIMESTAMP)"
            )
        )
        conn.execute(
            sa.text(
                "INSERT INTO users (id, email, role, plan_tier, plan_expires_at) VALUES "
                "('u1', 'legacy_free@ex.com', 'member', 'free', NULL),"
                "('u2', 'legacy_null@ex.com', 'member', NULL, NULL),"
                "('u3', 'owner@ex.com', 'owner', 'unlimited', NULL),"
                "('u4', 'pro@ex.com', 'member', 'pro', '2099-01-01 00:00:00')"
            )
        )

    mig_path = REPO_ROOT / "backend/packages/db/migrations/versions/0028_free_trial_7d.py"
    spec = importlib.util.spec_from_file_location("mig_0028", mig_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    with sync_engine.begin() as conn:
        ctx = MigrationContext.configure(conn)
        orig_op = mod.op
        mod.op = Operations(ctx)
        try:
            mod.upgrade()
        finally:
            mod.op = orig_op

    with sync_engine.connect() as conn:
        rows = {
            r[0]: (r[1], r[2])
            for r in conn.execute(
                sa.text("SELECT id, plan_tier, plan_expires_at FROM users")
            ).fetchall()
        }
        indexes = {idx["name"] for idx in sa.inspect(conn).get_indexes("users")}

    assert rows["u1"][0] == "free" and rows["u1"][1] is not None
    assert rows["u2"][0] == "free" and rows["u2"][1] is not None
    assert rows["u3"] == ("unlimited", None)
    assert rows["u4"] == ("pro", "2099-01-01 00:00:00")
    assert "ix_users_plan_expires_at" in indexes
    sync_engine.dispose()

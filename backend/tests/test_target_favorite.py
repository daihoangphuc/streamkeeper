"""Per-user favorite flag on watched targets (UserTarget.is_favorite)."""
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from apps.api.routers.targets import create_target, list_targets, update_target
from apps.api.schemas import TargetCreate, TargetUpdate
from packages.db.models import Base, Platform, User, UserTarget
from packages.db.session import engine, ensure_schema_compatibility, session_scope


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.fixture(autouse=True)
async def setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


@pytest.mark.asyncio
async def test_favorite_is_per_user_and_toggleable():
    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        user_a = User(email=f"fav_a_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        user_b = User(email=f"fav_b_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        session.add_all([plat, user_a, user_b])
        await session.flush()
        plat_code = plat.code
        uid_a = user_a.id
        uid_b = user_b.id

    req = DummyRequest()
    channel_name = f"creator_{uuid4().hex[:6]}"

    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        created = await create_target(
            TargetCreate(platform=plat_code, username=channel_name), req, session, ua
        )
        target_id = created.id
        assert created.is_favorite is False

    async with session_scope() as session:
        ub = await session.get(User, uid_b)
        created_b = await create_target(
            TargetCreate(platform=plat_code, username=channel_name), req, session, ub
        )
        assert created_b.id == target_id
        assert created_b.is_favorite is False

    # User A stars the channel; it must not leak to user B.
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        updated = await update_target(
            target_id, TargetUpdate(is_favorite=True), req, session, ua
        )
        assert updated.is_favorite is True
        assert updated.status == "active"

    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        ub = await session.get(User, uid_b)
        list_a = await list_targets(req, session, ua)
        list_b = await list_targets(req, session, ub)
        assert any(t.id == target_id and t.is_favorite for t in list_a)
        assert all(not t.is_favorite for t in list_b)
        link_a = await session.get(UserTarget, {"user_id": uid_a, "target_id": target_id})
        link_b = await session.get(UserTarget, {"user_id": uid_b, "target_id": target_id})
        assert link_a is not None and link_a.is_favorite is True
        assert link_b is not None and link_b.is_favorite is False

    # Unfavorite works and is idempotent without touching other settings.
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        updated = await update_target(
            target_id, TargetUpdate(is_favorite=False), req, session, ua
        )
        assert updated.is_favorite is False

    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        list_a = await list_targets(req, session, ua)
        assert any(t.id == target_id and not t.is_favorite for t in list_a)


@pytest.mark.asyncio
async def test_favorite_rejected_for_admin_without_own_watchlist_row():
    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        member = User(
            email=f"fav_m_{uuid4().hex[:6]}@ex.com",
            api_key_hash=uuid4().hex,
            role="user",
            plan_tier="unlimited",
        )
        admin = User(
            email=f"fav_adm_{uuid4().hex[:6]}@ex.com",
            api_key_hash=uuid4().hex,
            role="admin",
        )
        session.add_all([plat, member, admin])
        await session.flush()
        plat_code = plat.code
        member_id = member.id
        admin_id = admin.id

    req = DummyRequest()
    async with session_scope() as session:
        m = await session.get(User, member_id)
        created = await create_target(
            TargetCreate(platform=plat_code, username=f"creator_{uuid4().hex[:6]}"),
            req,
            session,
            m,
        )
        target_id = created.id

    async with session_scope() as session:
        adm = await session.get(User, admin_id)
        with pytest.raises(HTTPException) as exc:
            await update_target(
                target_id, TargetUpdate(is_favorite=True), req, session, adm
            )
        assert exc.value.status_code == 400
        assert exc.value.detail == "Target is not in your watchlist."

    async with session_scope() as session:
        assert await session.get(UserTarget, {"user_id": admin_id, "target_id": target_id}) is None


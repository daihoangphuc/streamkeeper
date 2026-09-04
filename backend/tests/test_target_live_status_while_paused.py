from __future__ import annotations

import uuid
from datetime import UTC, datetime
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from apps.api.routers.targets import _live_target_ids
from apps.poller import main as poller
from packages.adapters.base import LiveStatus
from packages.db.models import Base, Platform, RecordingSession, Target, User, UserTarget


@pytest.mark.asyncio
async def test_live_target_ids_includes_is_live_target_without_session(tmp_path: Path) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'test_live.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with factory() as session:
        plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
        session.add(plat)
        await session.flush()

        t1 = Target(platform_id=plat.id, external_username="streamer1", status="paused", is_live=True)
        t2 = Target(platform_id=plat.id, external_username="streamer2", status="active", is_live=False)
        session.add_all([t1, t2])
        await session.commit()

        # Target 1 is paused, has no recording session, but is_live=True
        live_ids = await _live_target_ids(session)
        assert t1.id in live_ids
        assert t2.id not in live_ids

    await engine.dispose()


@pytest.mark.asyncio
async def test_poller_updates_live_status_for_paused_target_without_opening_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'test_poller.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with factory() as session:
        plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
        session.add(plat)
        await session.flush()

        user = User(email="test@example.com", api_key_hash="hash")
        session.add(user)
        await session.flush()

        # Paused target
        t_paused = Target(
            platform_id=plat.id,
            external_username="paused_creator",
            status="paused",
            is_live=False,
            check_interval_seconds=1,
        )
        session.add(t_paused)
        await session.flush()

        link = UserTarget(user_id=user.id, target_id=t_paused.id)
        session.add(link)
        await session.commit()
        t_id = t_paused.id

    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            yield session
            await session.commit()

    monkeypatch.setattr("apps.poller.main.session_scope", mock_session_scope)

    class FakeAdapter:
        async def check_live(self, resolved):
            return LiveStatus(is_live=True, room_id="room_123")

    class FakeRegistry:
        def get(self, code):
            return FakeAdapter()

    class FakeSettings:
        poller_max_concurrency = 2
        poller_circuit_breaker_threshold = 5

    # Run poller cycle
    await poller.poll_cycle(FakeRegistry(), FakeSettings())

    # Verify:
    # 1. Target is_live should now be True in database
    # 2. NO recording session should be created (because target status is "paused")
    async with factory() as session:
        updated_target = await session.get(Target, t_id)
        assert updated_target.is_live is True

        from sqlalchemy import select
        sessions = (await session.execute(
            select(RecordingSession).where(RecordingSession.target_id == t_id)
        )).scalars().all()
        assert len(sessions) == 0

    await engine.dispose()

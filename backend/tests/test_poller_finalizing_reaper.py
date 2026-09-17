"""Reaper 'finalizing' ket trong poll_cycle: NULL-safe + skip retrying/flood.

Regression test cho bug: `phase != "retrying"` va `NOT LIKE` tren cot
nullable se cho ra NULL (= FALSE o WHERE) khi gia tri la NULL, khien reaper
khong bao gio match session finalizing binh thuong -> khoa target vinh vien.
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from apps.poller import main as poller
from packages.db.models import Base, Platform, RecordingSession, Target, User, UserTarget


def _old_naive() -> datetime:
    # SQLite DATETIME cua SQLAlchemy so sanh theo string; naive UTC 1h truoc
    # chac chan nho hon cutoff.
    return datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1)


@pytest.mark.asyncio
async def test_finalizing_reaper_null_safe_and_skips_retrying(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'test_reaper.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with factory() as session:
        plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
        session.add(plat)
        await session.flush()

        user = User(email="reaper@example.com", api_key_hash="hash")
        session.add(user)
        await session.flush()

        # Paused target: poller khong check live / khong mo session moi,
        # chi con phan reaper chay. Moi session 1 target rieng vi partial
        # unique index chi cho 1 non-terminal session / target.
        targets = []
        for name in ("reaper_normal", "reaper_retrying", "reaper_flood"):
            t = Target(
                platform_id=plat.id,
                external_username=name,
                status="paused",
                is_live=False,
                check_interval_seconds=3600,
            )
            session.add(t)
            await session.flush()
            session.add(UserTarget(user_id=user.id, target_id=t.id))
            targets.append(t)

        s_normal = RecordingSession(
            target_id=targets[0].id,
            status="finalizing",
            phase=None,
            error_message=None,
            ended_at=_old_naive(),
            progress_updated_at=None,
        )
        s_retrying = RecordingSession(
            target_id=targets[1].id,
            status="finalizing",
            phase="retrying",
            error_message="telegram flood wait (300s)",
            ended_at=_old_naive(),
            progress_updated_at=None,
        )
        s_flood = RecordingSession(
            target_id=targets[2].id,
            status="finalizing",
            phase="uploading",
            error_message="telegram flood wait (120s)",
            ended_at=_old_naive(),
            progress_updated_at=None,
        )
        session.add_all([s_normal, s_retrying, s_flood])
        await session.commit()
        ids = (s_normal.id, s_retrying.id, s_flood.id)

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            yield session
            await session.commit()

    monkeypatch.setattr("apps.poller.main.session_scope", mock_session_scope)

    from packages.adapters.base import LiveStatus

    class FakeAdapter:
        async def check_live(self, resolved):
            return LiveStatus(is_live=False)

    class FakeRegistry:
        def get(self, code):
            return FakeAdapter()

    class FakeSettings:
        poller_max_concurrency = 2
        poller_circuit_breaker_threshold = 5

    await poller.poll_cycle(FakeRegistry(), FakeSettings())

    async with factory() as session:
        normal = await session.get(RecordingSession, ids[0])
        retrying = await session.get(RecordingSession, ids[1])
        flood = await session.get(RecordingSession, ids[2])
        # Session thuong (NULL phase/error) phai bi reap — neu WHERE khong
        # NULL-safe, dong nay van la "finalizing" va test fail.
        assert normal.status == "failed"
        # Pause co chu dich (retrying / flood-wait) phai giu nguyen.
        assert retrying.status == "finalizing"
        assert flood.status == "finalizing"

    await engine.dispose()

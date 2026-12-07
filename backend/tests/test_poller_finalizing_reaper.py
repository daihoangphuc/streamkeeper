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
        for name in ("reaper_normal", "reaper_retrying", "reaper_flood", "reaper_retrying_abandoned"):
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
        s_retrying_abandoned = RecordingSession(
            target_id=targets[3].id,
            status="finalizing",
            phase="retrying",
            error_message="telegram flood wait (vanished node)",
            ended_at=datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=25),
            progress_updated_at=None,
        )
        session.add_all([s_normal, s_retrying, s_flood, s_retrying_abandoned])
        await session.commit()
        ids = (s_normal.id, s_retrying.id, s_flood.id, s_retrying_abandoned.id)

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
        abandoned = await session.get(RecordingSession, ids[3])
        # Session thuong (NULL phase/error) phai bi reap — neu WHERE khong
        # NULL-safe, dong nay van la "finalizing" va test fail.
        assert normal.status == "failed"
        # Pause co chu dich (retrying / flood-wait) trong 24h phai giu nguyen.
        assert retrying.status == "finalizing"
        assert flood.status == "finalizing"
        # Hard cap 24h: phien retrying bi bo quen >24h phai duoc giai phong.
        assert abandoned.status == "failed"

    await engine.dispose()


@pytest.mark.asyncio
async def test_report_progress_retrying_transitions_recording_to_finalizing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """report-progress(phase='retrying') moves an active edge recording to finalizing
    so retained sweeper uploads stay accepted (no 409 Session is not active)."""
    import uuid

    from httpx import ASGITransport, AsyncClient
    from sqlalchemy import select

    from apps.api.auth import hash_api_key
    from apps.api.main import app
    from apps.api.middleware import reset_rate_limit_state
    from packages.core.settings import get_settings
    from packages.db.session import engine, session_scope

    reset_rate_limit_state()
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_auth_failures_per_minute", 30)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    admin_key = f"reaper-admin-{uuid.uuid4().hex[:8]}"
    node_name = f"edge-retry-{uuid.uuid4().hex[:6]}"
    async with session_scope() as session:
        session.add(
            User(
                id=uuid.uuid4(),
                email=f"{admin_key}@example.com",
                api_key_hash=hash_api_key(admin_key),
                role="owner",
            )
        )
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
            session.add(plat)
            await session.flush()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        prov = await client.post(
            "/api/v1/nodes/provision",
            headers={"Authorization": f"Bearer {admin_key}"},
            json={"node_name": node_name, "region": "default"},
        )
        assert prov.status_code == 200, prov.text
        raw_token = prov.json()["worker_token"]

        async with session_scope() as session:
            plat = (
                await session.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            target = Target(
                external_username=f"retrying_{uuid.uuid4().hex[:6]}",
                platform_id=plat.id,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()
            rec = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id=node_name,
            )
            session.add(rec)
            await session.flush()
            rec_id = rec.id
            sid = str(rec.id)

        resp = await client.post(
            "/api/v1/nodes/report-progress",
            headers={"x-node-auth": raw_token},
            json={
                "session_id": sid,
                "node_name": node_name,
                "phase": "retrying",
                "progress_done": 5,
                "progress_total": 10,
                "progress_bytes_done": 50000,
            },
        )
        assert resp.status_code == 200, resp.text
        assert resp.json()["should_stop"] is False

    async with session_scope() as session:
        updated = await session.get(RecordingSession, rec_id)
        assert updated is not None
        assert updated.status == "finalizing"
        assert updated.phase == "retrying"
        assert updated.ended_at is not None

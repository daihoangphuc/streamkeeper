from __future__ import annotations

import asyncio
import uuid

import pytest

from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.main import app
from apps.api.auth import hash_api_key
from packages.db.models import Base, Platform, RecordingSession, Target, User, UserTarget
from packages.db.session import engine
from packages.db.session import session_scope


@pytest.fixture(autouse=True)
def prepare_schema_and_admin():
    async def setup():
        from sqlalchemy import select
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            if not (await db.execute(select(User.id).where(User.email == "admin@test.com"))).scalar_one_or_none():
                db.add(User(id=uuid.uuid4(), email="admin@test.com", api_key_hash=hash_api_key("test-key-123"), role="owner"))
            if not (await db.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one_or_none():
                db.add(Platform(code="tiktok", display_name="TikTok", adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter", is_enabled=True))
    asyncio.run(setup())


def test_overview_snapshot_is_consistent_during_finalization():
    client = TestClient(app)
    headers = {"Authorization": "Bearer overview-test-key"}

    async def seed():
        async with session_scope() as db:
            platform = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            test_user = User(id=uuid.uuid4(), email=f"overview-{uuid.uuid4().hex[:6]}@test.com", api_key_hash=hash_api_key("overview-test-key"), role="member")
            db.add(test_user)
            targets = []
            for i in range(4):
                target = Target(external_username=f"overview-snapshot-{uuid.uuid4().hex[:8]}", platform_id=platform.id, status="active", is_live=True)
                db.add(target)
                await db.flush()
                targets.append(target)
                db.add(UserTarget(user_id=test_user.id, target_id=target.id, status="active"))
                if i < 3:
                    db.add(RecordingSession(target_id=target.id, status="recording"))
            await db.flush()
            return [target.id for target in targets]

    ids = asyncio.run(seed())
    first = client.get("/api/v1/overview/snapshot", headers=headers)
    assert first.status_code == 200
    assert first.json() == {"live_count": 4, "recording_count": 3}

    async def finalize_one():
        async with session_scope() as db:
            row = (await db.execute(select(RecordingSession).where(RecordingSession.target_id == ids[0]))).scalar_one()
            row.status = "finalizing"

    asyncio.run(finalize_one())
    second = client.get("/api/v1/overview/snapshot", headers=headers)
    assert second.status_code == 200
    # Reproduce Live=4 / Recording=3, then move one capture to finalizing and
    # verify the snapshot becomes Live=4 / Recording=2 without mixing snapshots.
    # The two counters now come from one SQL statement, so the UI reports that state
    # explicitly instead of mixing a stale target response with a newer session list.
    assert second.json() == {"live_count": 4, "recording_count": 2}

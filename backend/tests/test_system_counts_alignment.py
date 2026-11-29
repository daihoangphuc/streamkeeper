"""The dashboard overview and /system must report the same business counters.

Regression: /system used to count raw rows (archived targets, deleted/zero-byte
file rows) while the overview scoped everything to live targets. It also showed
an archived target as live when its stale is_live flag was never cleared.
"""
from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from apps.api.auth import hash_api_key
from apps.api.main import app
from apps.api.routers import system as system_module
from apps.api.routers.overview import overview_archive_file_count, overview_target_count
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope


@pytest.fixture(autouse=True)
def prepare_schema_and_owner():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            if not (
                await db.execute(
                    select(User.id).where(User.email == "sys-align@test.com")
                )
            ).scalar_one_or_none():
                db.add(
                    User(
                        id=uuid.uuid4(),
                        email="sys-align@test.com",
                        api_key_hash=hash_api_key("sys-align-key"),
                        role="owner",
                    )
                )
            if not (
                await db.execute(select(Platform.id).where(Platform.code == "tiktok"))
            ).scalar_one_or_none():
                db.add(
                    Platform(
                        code="tiktok",
                        display_name="TikTok",
                        adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                        is_enabled=True,
                    )
                )

    asyncio.run(setup())
    system_module._status_cache = None
    yield
    system_module._status_cache = None


def test_system_counts_match_overview_scope():
    client = TestClient(app)
    headers = {"Authorization": "Bearer sys-align-key"}

    async def seed():
        async with session_scope() as db:
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            owner = (
                await db.execute(select(User).where(User.email == "sys-align@test.com"))
            ).scalar_one()
            suffix = uuid.uuid4().hex[:8]

            live = Target(
                platform_id=platform.id,
                external_username=f"align-live-{suffix}",
                status="active",
                is_live=True,
            )
            idle = Target(
                platform_id=platform.id,
                external_username=f"align-idle-{suffix}",
                status="active",
                is_live=False,
            )
            archived = Target(
                platform_id=platform.id,
                external_username=f"align-archived-{suffix}",
                status="archived",
                is_live=True,  # stale flag: must NOT be counted by either page
            )
            db.add_all([live, idle, archived])
            await db.flush()
            for target in (live, idle, archived):
                db.add(UserTarget(user_id=owner.id, target_id=target.id))

            capture = RecordingSession(target_id=live.id, status="recording")
            done = RecordingSession(target_id=idle.id, status="completed")
            zero = RecordingSession(target_id=archived.id, status="completed")
            db.add_all([capture, done, zero])
            await db.flush()
            db.add(
                RecordingFile(
                    session_id=capture.id,
                    storage_key=f"{suffix}/live.ts",
                    file_size_bytes=100,
                    state="active",
                )
            )
            db.add(
                RecordingFile(
                    session_id=done.id,
                    storage_key=f"{suffix}/deleted.ts",
                    file_size_bytes=200,
                    state="deleted",
                )
            )
            db.add(
                RecordingFile(
                    session_id=zero.id,
                    storage_key=f"{suffix}/zero-byte.ts",
                    file_size_bytes=0,
                    state="active",
                )
            )

    asyncio.run(seed())

    async def expected_scope_counts():
        # The suite shares one DB, so derive expectations instead of hardcoding
        # absolute numbers. Use the overview helpers as the source of truth so
        # the assertion checks /system's wiring, not a second copy of the SQL.
        async with session_scope() as db:
            owner = (
                await db.execute(select(User).where(User.email == "sys-align@test.com"))
            ).scalar_one()
            targets = await overview_target_count(db, owner)
            files = await overview_archive_file_count(db, owner)
            archived = (
                await db.execute(
                    select(func.count())
                    .select_from(Target)
                    .where(
                        Target.status == "archived",
                        Target.is_live.is_(True),
                        Target.external_username.like("align-archived-%"),
                    )
                )
            ).scalar_one()
        return targets, files, int(archived)

    expected_targets, expected_files, seeded_archived = asyncio.run(
        expected_scope_counts()
    )
    assert seeded_archived == 1  # seeded stale flag exists in the DB...

    overview = client.get("/api/v1/overview/snapshot", headers=headers)
    system = client.get("/api/v1/system/status", headers=headers)
    assert overview.status_code == 200
    assert system.status_code == 200

    overview_counts = overview.json()
    system_payload = system.json()
    assert system_payload["database"]["ok"] is True
    counts = system_payload["counts"]
    # ...but neither page counts it as live.
    assert counts["live_targets"] == overview_counts["live_count"]
    assert counts["active_sessions"] == overview_counts["recording_count"]
    assert counts["targets"] == expected_targets
    assert counts["recordings"] == expected_files

"""Regression: the Overview KPI and the 14-day chart must share one real scope.

Before the fix the KPI summed the newest 50 rows in the browser while the chart
summed up to 1600 paginated rows, so the two "storage" numbers never matched and
the chart silently truncated. Both now come from /api/v1/overview/storage.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, time, timedelta, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import hash_api_key
from apps.api.main import app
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

API_KEY = "overview-storage-test-key"


@pytest.fixture(autouse=True)
def prepare_schema_and_user():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            if not (
                await db.execute(select(User).where(User.email == "overview-storage@test.com"))
            ).scalar_one_or_none():
                db.add(
                    User(
                        id=uuid.uuid4(),
                        email="overview-storage@test.com",
                        api_key_hash=hash_api_key(API_KEY),
                        # Member + a private target isolates this test from the
                        # shared test DB (an owner would see every unowned file).
                        role="member",
                    )
                )
            if not (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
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


def test_storage_totals_are_all_time_and_days_are_windowed():
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {API_KEY}"}

    async def seed():
        async with session_scope() as db:
            user = (await db.execute(select(User).where(User.email == "overview-storage@test.com"))).scalar_one()
            platform = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            target = Target(
                external_username=f"storage-{uuid.uuid4().hex[:8]}",
                platform_id=platform.id,
                status="active",
            )
            db.add(target)
            await db.flush()

            now = datetime.now(timezone.utc)
            yesterday = now - timedelta(days=1)
            too_old = now - timedelta(days=30)
            # Legacy/unheld rows are only visible to a member who joined the
            # target before (or within 60s after) the session started, so
            # model that explicitly instead of relying on insert timing.
            db.add(
                UserTarget(
                    user_id=user.id,
                    target_id=target.id,
                    status="active",
                    added_at=too_old - timedelta(days=1),
                )
            )

            async def add_recording(created_at, size, duration, state="active"):
                session = RecordingSession(
                    target_id=target.id, status="completed", created_at=created_at
                )
                db.add(session)
                await db.flush()
                db.add(
                    RecordingFile(
                        session_id=session.id,
                        storage_key=f"storage/{uuid.uuid4().hex}",
                        file_size_bytes=size,
                        duration_seconds=duration,
                        created_at=created_at,
                        state=state,
                    )
                )

            # Counted in BOTH totals and the 14-day buckets.
            await add_recording(now, 100, 60)
            await add_recording(now, 200, 120)
            await add_recording(yesterday, 300, 180)
            # Counted in the all-time total only (outside the chart window).
            await add_recording(too_old, 999, 500)
            # Excluded from both, just like GET /api/v1/recordings.
            await add_recording(now, 0, 10)
            await add_recording(now, 777, 90, state="deleted")
            await db.flush()

    asyncio.run(seed())

    resp = client.get("/api/v1/overview/storage", headers=headers)
    assert resp.status_code == 200
    body = resp.json()

    # Real all-time totals: no LIMIT, no date filter, no empty/deleted ghosts.
    assert body["storage_count"] == 4
    assert body["storage_bytes"] == 1599
    assert body["storage_duration_seconds"] == 860

    # The chart buckets only the local 14-day window.
    assert len(body["days"]) == 14
    today_key = datetime.now(timezone.utc).date().isoformat()
    yesterday_key = (datetime.now(timezone.utc).date() - timedelta(days=1)).isoformat()
    by_key = {d["key"]: d for d in body["days"]}
    assert by_key[today_key]["count"] == 2
    assert by_key[today_key]["bytes"] == 300
    assert by_key[yesterday_key]["count"] == 1
    assert by_key[yesterday_key]["bytes"] == 300
    assert sum(d["count"] for d in body["days"]) == 3
    assert sum(d["bytes"] for d in body["days"]) == 600


def test_storage_scope_matches_recordings_list():
    """The KPI must not cover recordings the list endpoint hides (or vice versa)."""
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {API_KEY}"}

    storage = client.get("/api/v1/overview/storage", headers=headers).json()
    listed = client.get("/api/v1/recordings", params={"limit": 200}, headers=headers)
    assert listed.status_code == 200
    rows = listed.json()
    # The seeded DB is shared by both tests in this module; compare scope, not
    # a fixed number, so the assertion stays valid in either order.
    assert storage["storage_count"] == len(rows)
    assert storage["storage_bytes"] == sum(r["file_size_bytes"] or 0 for r in rows)
    assert storage["storage_duration_seconds"] == sum(r["duration_seconds"] or 0 for r in rows)


def test_per_day_offsets_move_a_record_across_a_dst_boundary(monkeypatch: pytest.MonkeyPatch):
    """One offset per day must be used, not the viewer's offset 'today'.

    A record at 23:30 UTC yesterday belongs to yesterday in UTC, but to today
    when tomorrow's local midnight moves one hour earlier (UTC+1). This is the
    DST case the old single-offset implementation got wrong.
    """
    from apps.api.routers import overview as overview_module

    today = datetime.now(timezone.utc).date()

    class _NoonUtcDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            fixed = datetime.combine(today, time(12, 0), tzinfo=timezone.utc)
            return fixed.astimezone(tz) if tz is not None else fixed.replace(tzinfo=None)

    # Pin wall clock to 12:00 UTC so UTC+1 (offset -60) stays on the same
    # calendar date as UTC even when tests run between 23:00 and 23:59 UTC.
    monkeypatch.setattr(overview_module, "datetime", _NoonUtcDatetime)

    client = TestClient(app)
    headers = {"Authorization": f"Bearer {API_KEY}"}
    params = {"days": 2}
    today_key = today.isoformat()
    yesterday_key = (today - timedelta(days=1)).isoformat()

    def bucket_bytes(response):
        return {d["key"]: d["bytes"] for d in response.json()["days"]}

    baseline = client.get("/api/v1/overview/storage", params=params, headers=headers)
    assert baseline.status_code == 200
    base = bucket_bytes(baseline)
    shifted_params = {**params, "tz_offsets_minutes": [0, -60, -60]}
    shifted_baseline = client.get("/api/v1/overview/storage", params=shifted_params, headers=headers)
    assert shifted_baseline.status_code == 200
    shifted_base = bucket_bytes(shifted_baseline)

    async def seed():
        created = datetime.combine(today - timedelta(days=1), time(23, 30), tzinfo=timezone.utc)
        async with session_scope() as db:
            user = (
                await db.execute(select(User).where(User.email == "overview-storage@test.com"))
            ).scalar_one()
            target = Target(
                external_username=f"storage-tz-{uuid.uuid4().hex[:8]}",
                platform_id=(await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one().id,
                status="active",
            )
            db.add(target)
            await db.flush()
            # Joined before the session started: legacy/unheld visibility.
            db.add(
                UserTarget(
                    user_id=user.id,
                    target_id=target.id,
                    status="active",
                    added_at=created - timedelta(days=1),
                )
            )
            session = RecordingSession(target_id=target.id, status="completed", created_at=created)
            db.add(session)
            await db.flush()
            db.add(
                RecordingFile(
                    session_id=session.id,
                    storage_key=f"storage/{uuid.uuid4().hex}",
                    file_size_bytes=4242,
                    duration_seconds=1,
                    created_at=created,
                    state="active",
                )
            )

    asyncio.run(seed())

    default = bucket_bytes(client.get("/api/v1/overview/storage", params=params, headers=headers))
    assert default[yesterday_key] - base[yesterday_key] == 4242
    assert default[today_key] - base[today_key] == 0

    # [yesterday, today, tomorrow] JS offsets: today is UTC+1 => -60.
    # Today's local midnight is therefore yesterday 23:00 UTC.
    shifted = bucket_bytes(
        client.get(
            "/api/v1/overview/storage",
            params=shifted_params,
            headers=headers,
        )
    )
    assert shifted[today_key] - shifted_base[today_key] == 4242
    assert shifted[yesterday_key] - shifted_base[yesterday_key] == 0


def test_top_targets_include_id_status_and_recordings_date_filter_respects_tz_offset():
    """Clicking a target or day column on /dashboard must match /api/v1/recordings."""
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {API_KEY}"}
    target_username = f"drilldown-{uuid.uuid4().hex[:8]}"
    seeded_target_id: dict[str, str] = {}
    # 2026-08-14 18:30 UTC == 2026-08-15 01:30 UTC+7 (JS offset -420)
    created_utc = datetime(2026, 8, 14, 18, 30, tzinfo=timezone.utc)

    async def seed():
        async with session_scope() as db:
            user = (
                await db.execute(select(User).where(User.email == "overview-storage@test.com"))
            ).scalar_one()
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            target = Target(
                external_username=target_username,
                display_name="Drilldown Creator",
                platform_id=platform.id,
                status="active",
            )
            db.add(target)
            await db.flush()
            seeded_target_id["id"] = str(target.id)
            # Joined before the session started: legacy/unheld visibility.
            db.add(
                UserTarget(
                    user_id=user.id,
                    target_id=target.id,
                    status="active",
                    added_at=created_utc - timedelta(days=1),
                )
            )
            session = RecordingSession(
                target_id=target.id, status="completed", created_at=created_utc
            )
            db.add(session)
            await db.flush()
            db.add(
                RecordingFile(
                    session_id=session.id,
                    storage_key=f"tiktok/{target_username}/{uuid.uuid4().hex}/playlist.m3u8",
                    file_size_bytes=50_000_000,
                    duration_seconds=300,
                    created_at=created_utc,
                    state="active",
                )
            )

    asyncio.run(seed())

    storage = client.get("/api/v1/overview/storage", headers=headers)
    assert storage.status_code == 200
    top_targets = storage.json()["top_targets"]
    matched = [t for t in top_targets if t["username"] == target_username]
    assert len(matched) == 1
    assert matched[0]["target_id"] == seeded_target_id["id"]
    assert matched[0]["status"] == "active"

    # In UTC (default tz_offset_minutes=0), 2026-08-14T18:30Z is NOT on 2026-08-15.
    utc_resp = client.get(
        "/api/v1/recordings",
        params={
            "target_id": seeded_target_id["id"],
            "date_from": "2026-08-15",
            "date_to": "2026-08-15",
        },
        headers=headers,
    )
    assert utc_resp.status_code == 200
    assert utc_resp.json() == []

    # In UTC+7 (tz_offset_minutes=-420), 2026-08-14T18:30Z IS on local day 2026-08-15.
    vn_resp = client.get(
        "/api/v1/recordings",
        params={
            "target_id": seeded_target_id["id"],
            "date_from": "2026-08-15",
            "date_to": "2026-08-15",
            "tz_offset_minutes": -420,
        },
        headers=headers,
    )
    assert vn_resp.status_code == 200
    assert len(vn_resp.json()) == 1
    assert vn_resp.json()[0]["target_id"] == seeded_target_id["id"]


"""Regressions for GET /api/v1/recordings X-Total-Count and pagination headers."""
from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timedelta, timezone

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
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, session_scope

API_KEY_A = "recordings-pagination-test-key-a"
API_KEY_B = "recordings-pagination-test-key-b"


@pytest.fixture(autouse=True)
def prepare_schema_and_users():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            for email, key in (
                ("rec-page-a@test.com", API_KEY_A),
                ("rec-page-b@test.com", API_KEY_B),
            ):
                if not (
                    await db.execute(select(User).where(User.email == email))
                ).scalar_one_or_none():
                    db.add(
                        User(
                            id=uuid.uuid4(),
                            email=email,
                            api_key_hash=hash_api_key(key),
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


def test_recordings_pagination_total_count_headers_and_isolation():
    client = TestClient(app)
    headers_a = {"Authorization": f"Bearer {API_KEY_A}"}
    headers_b = {"Authorization": f"Bearer {API_KEY_B}"}

    tag = uuid.uuid4().hex[:8]

    async def seed():
        async with session_scope() as db:
            user_a = (
                await db.execute(select(User).where(User.email == "rec-page-a@test.com"))
            ).scalar_one()
            user_b = (
                await db.execute(select(User).where(User.email == "rec-page-b@test.com"))
            ).scalar_one()
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()

            target_1 = Target(
                external_username=f"pg_chan1_{tag}",
                platform_id=platform.id,
                status="active",
            )
            target_2 = Target(
                external_username=f"pg_chan2_{tag}",
                platform_id=platform.id,
                status="active",
            )
            target_b = Target(
                external_username=f"pg_chanb_{tag}",
                platform_id=platform.id,
                status="active",
            )
            db.add_all([target_1, target_2, target_b])
            await db.flush()
            db.add_all(
                [
                    UserTarget(user_id=user_a.id, target_id=target_1.id, status="active"),
                    UserTarget(user_id=user_a.id, target_id=target_2.id, status="active"),
                    UserTarget(user_id=user_b.id, target_id=target_b.id, status="active"),
                ]
            )

            base_time = datetime.now(timezone.utc) - timedelta(hours=10)

            async def add_rec(
                owner: User,
                target: Target,
                *,
                minutes_offset: int,
                title: str,
                size: int = 1024,
                state: str = "active",
            ):
                sess = RecordingSession(
                    target_id=target.id,
                    status="completed",
                    title=title,
                )
                db.add(sess)
                await db.flush()
                rf = RecordingFile(
                    session_id=sess.id,
                    owner_user_id=owner.id,
                    storage_key=f"pg/{tag}/{uuid.uuid4().hex}/index.m3u8",
                    file_size_bytes=size,
                    duration_seconds=120,
                    format="hls",
                    state=state,
                    created_at=base_time + timedelta(minutes=minutes_offset),
                )
                db.add(rf)
                await db.flush()
                db.add(UserRecording(user_id=owner.id, recording_file_id=rf.id))

            # User A: 5 valid recordings on target_1 (3 with "special" title) + 2 on target_2
            for i in range(5):
                await add_rec(
                    user_a,
                    target_1,
                    minutes_offset=i,
                    title=f"special_{tag}_{i}" if i < 3 else f"normal_{tag}_{i}",
                )
            for i in range(2):
                await add_rec(
                    user_a,
                    target_2,
                    minutes_offset=10 + i,
                    title=f"chan2_{tag}_{i}",
                )
            # Excluded rows for User A: empty file (0 bytes) and deleted state
            await add_rec(user_a, target_1, minutes_offset=20, title=f"empty_{tag}", size=0)
            await add_rec(
                user_a, target_1, minutes_offset=21, title=f"deleted_{tag}", state="deleted"
            )
            # User B: 3 recordings (must NOT leak into User A's X-Total-Count)
            for i in range(3):
                await add_rec(user_b, target_b, minutes_offset=30 + i, title=f"other_{tag}_{i}")

            return str(target_1.id), str(target_2.id)

    target_1_id, target_2_id = asyncio.run(seed())

    # 1) Page 1 (limit=2, offset=0) -> has_more=1, X-Total-Count=5 for target_1
    r1 = client.get(
        "/api/v1/recordings",
        params={"target_id": target_1_id, "limit": 2, "offset": 0},
        headers=headers_a,
    )
    assert r1.status_code == 200
    assert len(r1.json()) == 2
    assert r1.headers.get("x-has-more") == "1"
    assert r1.headers.get("x-total-count") == "5"
    exposed = (r1.headers.get("access-control-expose-headers") or "").lower()
    assert "x-has-more" in exposed and "x-total-count" in exposed

    # 2) Last page (limit=2, offset=4) -> short-circuit path (has_more=0, len=1 -> 4+1=5)
    r_last = client.get(
        "/api/v1/recordings",
        params={"target_id": target_1_id, "limit": 2, "offset": 4},
        headers=headers_a,
    )
    assert r_last.status_code == 200
    assert len(r_last.json()) == 1
    assert r_last.headers.get("x-has-more") == "0"
    assert r_last.headers.get("x-total-count") == "5"

    # 3) Out-of-range offset (offset=20 > total=5) -> empty list but true X-Total-Count=5
    r_oob = client.get(
        "/api/v1/recordings",
        params={"target_id": target_1_id, "limit": 2, "offset": 20},
        headers=headers_a,
    )
    assert r_oob.status_code == 200
    assert r_oob.json() == []
    assert r_oob.headers.get("x-has-more") == "0"
    assert r_oob.headers.get("x-total-count") == "5"

    # 4) Search filter total count (`q=special_<tag>`) -> 3 total, limit=2 -> page 1 has 2 & total=3
    r_q = client.get(
        "/api/v1/recordings",
        params={"q": f"special_{tag}", "limit": 2, "offset": 0},
        headers=headers_a,
    )
    assert r_q.status_code == 200
    assert len(r_q.json()) == 2
    assert r_q.headers.get("x-has-more") == "1"
    assert r_q.headers.get("x-total-count") == "3"

    # 5) Single-page target_2 (2 items, limit=24) -> exact count 2 via zero-COUNT short-circuit
    r_t2 = client.get(
        "/api/v1/recordings",
        params={"target_id": target_2_id, "limit": 24, "offset": 0},
        headers=headers_a,
    )
    assert r_t2.status_code == 200
    assert len(r_t2.json()) == 2
    assert r_t2.headers.get("x-has-more") == "0"
    assert r_t2.headers.get("x-total-count") == "2"

    # 6) Multi-tenant isolation: User B only sees their own 3 matching recordings for this tag
    r_b = client.get(
        "/api/v1/recordings",
        params={"q": tag, "limit": 1, "offset": 0},
        headers=headers_b,
    )
    assert r_b.status_code == 200
    assert len(r_b.json()) == 1
    assert r_b.headers.get("x-has-more") == "1"
    assert r_b.headers.get("x-total-count") == "3"

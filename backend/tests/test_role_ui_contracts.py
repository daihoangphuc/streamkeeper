"""Tests for role is_admin flag on /users/me and session/recording livestream titles."""
from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.poller.main import _open_session
from packages.core.settings import get_settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


@pytest.fixture(autouse=True)
def _setup_schema():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await ensure_schema_compatibility()
        async with session_scope() as db:
            if not (await db.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one_or_none():
                db.add(
                    Platform(
                        code="tiktok",
                        display_name="TikTok",
                        adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                        is_enabled=True,
                    )
                )

    asyncio.run(setup())


def test_users_me_exposes_is_admin_accurately(monkeypatch):
    owner_key = generate_api_key()
    admin_key = generate_api_key()
    member_key = generate_api_key()
    viewer_key = generate_api_key()
    super_member_key = generate_api_key()
    super_email = f"super_{uuid.uuid4().hex[:6]}@ex.com"

    async def seed():
        async with session_scope() as db:
            db.add_all(
                [
                    User(email=f"owner_{uuid.uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=hash_api_key(owner_key)),
                    User(email=f"admin_{uuid.uuid4().hex[:6]}@ex.com", role="admin", api_key_hash=hash_api_key(admin_key)),
                    User(email=f"member_{uuid.uuid4().hex[:6]}@ex.com", role="member", api_key_hash=hash_api_key(member_key)),
                    User(email=f"viewer_{uuid.uuid4().hex[:6]}@ex.com", role="viewer", api_key_hash=hash_api_key(viewer_key)),
                    User(email=super_email, role="member", api_key_hash=hash_api_key(super_member_key)),
                ]
            )

    asyncio.run(seed())
    monkeypatch.setattr(get_settings(), "admin_emails", super_email)

    client = TestClient(app)
    for key, expected in [
        (owner_key, True),
        (admin_key, True),
        (member_key, False),
        (viewer_key, False),
        (super_member_key, True),
    ]:
        res = client.get("/api/v1/users/me", headers={"Authorization": f"Bearer {key}"})
        assert res.status_code == 200
        assert res.json()["is_admin"] is expected


def test_session_title_persisted_and_exposed_on_recordings():
    user_key = generate_api_key()

    async def seed():
        async with session_scope() as db:
            platform = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            user = User(
                email=f"titles_{uuid.uuid4().hex[:6]}@ex.com",
                role="member",
                api_key_hash=hash_api_key(user_key),
            )
            target = Target(
                external_username=f"creator_{uuid.uuid4().hex[:6]}",
                display_name="Trúc Linh Live",
                platform_id=platform.id,
                status="active",
                is_live=True,
            )
            db.add_all([user, target])
            await db.flush()
            db.add(UserTarget(user_id=user.id, target_id=target.id, status="active"))
            await db.flush()
            target_id = target.id

        opened = await _open_session(target_id, "room-9988", title="  Giao lưu tối cuối tuần  ")
        assert opened is True

        async with session_scope() as db:
            sess = (
                await db.execute(
                    select(RecordingSession).where(RecordingSession.target_id == target_id)
                )
            ).scalar_one()
            assert sess.title == "Giao lưu tối cuối tuần"
            rec = RecordingFile(
                session_id=sess.id,
                storage_key=f"{uuid.uuid4()}/index.m3u8",
                file_size_bytes=4096,
                duration_seconds=120,
                format="hls",
            )
            db.add(rec)
            await db.flush()
            return str(sess.id), str(rec.id), str(target_id)

    sess_id, rec_id, target_id = asyncio.run(seed())
    client = TestClient(app)
    headers = {"Authorization": f"Bearer {user_key}"}

    sess_res = client.get(f"/api/v1/sessions/{sess_id}", headers=headers)
    assert sess_res.status_code == 200
    assert sess_res.json()["title"] == "Giao lưu tối cuối tuần"

    rec_res = client.get(f"/api/v1/recordings/{rec_id}", headers=headers)
    assert rec_res.status_code == 200
    assert rec_res.json()["title"] == "Giao lưu tối cuối tuần"

    search_by_title = client.get("/api/v1/recordings", params={"q": "cuối tuần"}, headers=headers)
    assert search_by_title.status_code == 200
    assert [r["id"] for r in search_by_title.json()] == [rec_id]

    search_by_display = client.get(
        "/api/v1/recordings",
        params={"target_id": target_id, "q": "Trúc Linh"},
        headers=headers,
    )
    assert search_by_display.status_code == 200
    assert [r["id"] for r in search_by_display.json()] == [rec_id]

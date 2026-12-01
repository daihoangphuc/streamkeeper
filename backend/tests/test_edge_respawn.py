"""Edge respawn: refresh-stream endpoint + segment numbering helpers.

Khi CDN ngat luong giua live, edge worker phai respawn ffmpeg NGOAI cung
session voi URL moi cap boi master (refresh-stream) va so segment tiep tuc —
thay vi ket thuc session lam ban ghi vue thanh manh ngan.
"""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.db.models import Base, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope

KEY = "respawn-test-key-789"


@pytest.fixture()
def _db():
    state: dict[str, str] = {"username": f"respawnuser-{uuid.uuid4().hex[:6]}"}

    async def _init() -> None:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as session:
            user = (
                await session.execute(select(User).where(User.email == "respawn@test.com"))
            ).scalar_one_or_none()
            if user is None:
                session.add(
                    User(
                        id=uuid.uuid4(),
                        email="respawn@test.com",
                        api_key_hash=hash_api_key(KEY),
                        role="owner",
                    )
                )
            plat = (
                await session.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one_or_none()
            if plat is None:
                plat = Platform(
                    code="tiktok",
                    display_name="TikTok",
                    adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                    is_enabled=True,
                )
                session.add(plat)
        async with session_scope() as session:
            plat = (
                await session.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            target = Target(
                id=uuid.uuid4(),
                platform_id=plat.id,
                external_username=state["username"],
            )
            session.add(target)
        async with session_scope() as session:
            target = (
                await session.execute(
                    select(Target).where(Target.external_username == state["username"])
                )
            ).scalar_one()
            sess = RecordingSession(
                id=uuid.uuid4(),
                target_id=target.id,
                status="recording",
                worker_id="edge-test-node",
                room_external_id="7682222061032393502",
            )
            session.add(sess)

    asyncio.run(_init())

    # Doc lai session id vua tao (loc theo target duy nhat cua fixture nay de
    # khong đung session cua test khac khi chung DB file trong ca suite).
    async def _fetch() -> str:
        async with session_scope() as session:
            sess = (
                await session.execute(
                    select(RecordingSession)
                    .join(Target, Target.id == RecordingSession.target_id)
                    .where(Target.external_username == state["username"])
                )
            ).scalars().first()
            return str(sess.id)

    state["session_id"] = asyncio.run(_fetch())
    yield state


def test_refresh_stream_returns_candidates_and_live(monkeypatch, _db):
    class _FakeAdapter:
        async def get_stream_renditions(self, resolved):
            return [
                SimpleNamespace(
                    quality="source",
                    url="http://cdn.example/flv_a.flv",
                    headers={"UA": "x"},
                    protocol="flv",
                )
            ]

        async def check_live(self, resolved):
            return SimpleNamespace(is_live=True, room_id="123")

    async def fake_get_adapter(db, platform_row):
        return _FakeAdapter()

    monkeypatch.setattr("apps.api.routers.discovery.get_adapter", fake_get_adapter)

    client = TestClient(app)
    provisioned = client.post(
        "/api/v1/nodes/provision", headers={"Authorization": f"Bearer {KEY}"},
        json={"node_name": "edge-test-node", "region": "sg"},
    )
    assert provisioned.status_code == 200
    resp = client.post(
        "/api/v1/nodes/refresh-stream",
        json={"node_name": "edge-test-node", "session_id": _db["session_id"]},
        headers={"x-node-auth": provisioned.json()["worker_token"]},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["is_live"] is True
    assert data["candidates"][0]["url"] == "http://cdn.example/flv_a.flv"
    assert data["candidates"][0]["protocol"] == "flv"
    assert data["candidates"][0]["headers"] == {"UA": "x"}


def test_refresh_stream_rejects_foreign_node(monkeypatch, _db):
    client = TestClient(app)
    provisioned = client.post(
        "/api/v1/nodes/provision", headers={"Authorization": f"Bearer {KEY}"},
        json={"node_name": "some-other-node", "region": "sg"},
    )
    assert provisioned.status_code == 200
    resp = client.post(
        "/api/v1/nodes/refresh-stream",
        json={"node_name": "some-other-node", "session_id": _db["session_id"]},
        headers={"x-node-auth": provisioned.json()["worker_token"]},
    )
    assert resp.status_code == 200
    assert resp.json() == {"candidates": [], "is_live": False}


def test_seg_regex():
    from apps.edge_worker.main import _SEG_RE

    assert _SEG_RE.match("seg_00042.ts").group(1) == "00042"
    assert _SEG_RE.match("seg_00000.ts").group(1) == "00000"
    # File dang ghi (temp_file) va file khac phai khong khop
    assert _SEG_RE.match("seg_00042.ts.tmp") is None
    assert _SEG_RE.match("thumb.jpg") is None
    assert _SEG_RE.match("index.m3u8") is None


def test_edge_recorder_watchdog_tracks_known_segments():
    """Watchdog must compare len(known_segs) across ticks because streaming upload unlinks disk_segs."""
    from pathlib import Path

    recorder_src = Path(__file__).resolve().parents[1] / "apps" / "edge_worker" / "recorder.py"
    src = recorder_src.read_text(encoding="utf-8")
    assert "last_seg_count = len(known_segs)" in src
    assert "if len(known_segs) > last_seg_count:" in src
    assert "len(disk_segs) > last_seg_count" not in src

"""Telegram flood-wait handling: fast-fail + 429 pass-through to edge nodes.

Khi bot Telegram bi flood-limit voi retry_after dai (hang nghin giay — quan
sat that te: 4600-4800s), client phai bo ngay sau lan 429 dau tien thay vi
ngu 60s roi upload lai ca file 5 lan (That vat + treo request 5 phut), va
endpoint upload-segment phai tra 429 co retry_after de edge worker nghi dung
nhip thay vi nhan 500 roi retry danh nhau.
"""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

import packages.storage.telegram_client as tc_module
from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.db.models import Base, User
from packages.db.session import engine, session_scope
from packages.storage.telegram_client import TelegramClient, TelegramFloodWaitError


def _make_client(monkeypatch, handler) -> tuple[TelegramClient, list[float]]:
    """TelegramClient backed by httpx.MockTransport, with sleeps recorded."""
    client = TelegramClient(
        SimpleNamespace(
            telegram_bot_token="123:dummy",
            telegram_chat_id="-100123",
            telegram_api_base="http://telegram-bot-api:8081",
            telegram_min_upload_interval=0.0,
            telegram_min_api_interval=0.0,
            telegram_max_retries=5,
            telegram_request_timeout=120.0,
        )
    )
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    sleeps: list[float] = []

    async def _record_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    shim = SimpleNamespace(
        sleep=_record_sleep,
        to_thread=asyncio.to_thread,
        get_event_loop=asyncio.get_event_loop,
    )
    monkeypatch.setattr(tc_module, "asyncio", shim)
    return client, sleeps


def test_send_document_long_flood_wait_raises_immediately(monkeypatch, tmp_path):
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        return httpx.Response(
            429,
            json={"ok": False, "parameters": {"retry_after": 4600}},
        )

    client, sleeps = _make_client(monkeypatch, handler)
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 128)

    with pytest.raises(TelegramFloodWaitError) as excinfo:
        asyncio.run(client.send_document(str(seg), seg.name))

    assert excinfo.value.retry_after == 4600
    # Chi 1 lan goi Bot API: khong re-upload 5 lan cai file khi retry_after
    # dai hon chu ky nghi cua retry loop.
    assert len(attempts) == 1
    # Khong ngu 60s vo nghia — thong tin flood duoc day di ngay.
    assert all(s <= 1.0 for s in sleeps)


def test_send_document_short_flood_wait_still_retries(monkeypatch, tmp_path):
    state = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        state["n"] += 1
        if state["n"] == 1:
            return httpx.Response(429, json={"ok": False, "parameters": {"retry_after": 2}})
        return httpx.Response(
            200,
            json={
                "ok": True,
                "result": {
                    "message_id": 7,
                    "document": {"file_id": "f1", "file_size": 128},
                },
            },
        )

    client, sleeps = _make_client(monkeypatch, handler)
    seg = tmp_path / "seg_00001.ts"
    seg.write_bytes(b"y" * 128)

    result = asyncio.run(client.send_document(str(seg), seg.name))
    assert result["file_id"] == "f1"
    assert state["n"] == 2
    assert sleeps and sleeps[0] == 2.0


@pytest.fixture()
def _db_with_user():
    async def _init():
        from sqlalchemy import select

        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as session:
            existing = (
                await session.execute(
                    select(User.id).where(User.email == "flood-test@test.com")
                )
            ).scalar_one_or_none()
            if existing is None:
                # Key rieng cua module nay: cac module khac (test_edge_nodes_api)
                # cung hash "test-key-123" cho user cua ho — 2 user cung hash lam
                # _verify_node_auth (scalar_one_or_none) vo sat khi chay full suite.
                session.add(
                    User(
                        id=uuid.uuid4(),
                        email="flood-test@test.com",
                        api_key_hash=hash_api_key("flood-test-key-456"),
                        role="owner",
                    )
                )

    asyncio.run(_init())
    yield


def test_upload_segment_returns_429_with_retry_after(monkeypatch, _db_with_user):
    from packages.storage.telegram_client import TelegramFloodWaitError as FWE

    async def _raise(*args, **kwargs):
        raise FWE("sendDocument flood-limited (retry_after=4600s)", 4600.0)

    fake_storage = SimpleNamespace(upload_file=_raise)
    monkeypatch.setattr("packages.storage.get_storage", lambda *a, **k: fake_storage)

    # Endpoint upload-segment yeu cau session ton tai: upload vao UUID tuy y
    # khong lien quan phien nao gio bi tu choi 404 truoc khi cham storage.
    async def _make_session():
        from packages.db.models import RecordingSession, Target

        async with session_scope() as session:
            target = Target(
                external_username="creator_flood_test",
                platform_id=1,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id="flood-node",
            )
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_make_session())

    client = TestClient(app)
    provisioned = client.post(
        "/api/v1/nodes/provision",
        headers={"Authorization": "Bearer flood-test-key-456"},
        json={"node_name": "flood-node", "region": "sg"},
    )
    assert provisioned.status_code == 200
    resp = client.post(
        "/api/v1/nodes/upload-segment",
        data={"session_id": sess_id, "filename": "seg_00000.ts"},
        files={"file": ("seg_00000.ts", bytes([0x47]) + b"z" * 187, "video/mp2t")},
        headers={"x-node-auth": provisioned.json()["worker_token"]},
    )
    assert resp.status_code == 429
    body = resp.json()
    assert body["detail"]["status"] == "flood_wait"
    assert body["detail"]["retry_after"] == 4600

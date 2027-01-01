"""F22 upload DNS/transport resilience regression tests.

Covers:
- exhausted sendDocument DNS failures stop after the last attempt (no useless
  final backoff sleep) and raise a sanitized TelegramTransportError that never
  leaks the bot token;
- exhausted 5xx responses likewise do not sleep after the final attempt;
- Master upload endpoints map terminal transport errors to safe, retryable
  503 responses without leaking raw URLs/tokens.
"""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

import packages.storage.telegram_client as tc_module
from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.core.settings import Settings
from packages.db.models import Base, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope
from packages.storage.telegram_client import (
    TelegramCircuitOpenError,
    TelegramClient,
)


def _make_client(monkeypatch, *, max_retries: int, handler) -> tuple[TelegramClient, list[float], list[int]]:
    client = TelegramClient(
        Settings(
            telegram_bot_token="123456:SECRET-DNS-TOKEN",
            telegram_chat_id="-100123",
            telegram_api_base="https://api.telegram.org",
            telegram_min_upload_interval=0.0,
            telegram_min_api_interval=0.0,
            telegram_max_retries=max_retries,
            telegram_request_timeout=120.0,
        )
    )
    attempts: list[int] = []

    async def _post(*args, **kwargs):
        attempts.append(1)
        result = handler(len(attempts))
        if isinstance(result, BaseException):
            raise result
        return result

    client._client.post = AsyncMock(side_effect=_post)
    sleeps: list[float] = []

    async def _record_sleep(seconds: float) -> None:
        sleeps.append(seconds)

    shim = SimpleNamespace(
        sleep=_record_sleep,
        to_thread=asyncio.to_thread,
        get_event_loop=asyncio.get_event_loop,
    )
    monkeypatch.setattr(tc_module, "asyncio", shim)
    return client, sleeps, attempts


def test_send_document_dns_failure_no_sleep_after_final_attempt(monkeypatch, tmp_path):
    dns_error = httpx.ConnectError("[Errno 11001] getaddrinfo failed")

    def handler(_call: int):
        return dns_error

    client, sleeps, attempts = _make_client(monkeypatch, max_retries=3, handler=handler)
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 64)

    try:
        # Circuit breaker (threshold 3) opens on the 3rd systemic failure and
        # fail-fasts with a sanitized error instead of the old transport error.
        with pytest.raises(TelegramCircuitOpenError) as exc_info:
            asyncio.run(client.send_document(str(seg), seg.name))
        err = exc_info.value
        assert len(attempts) == 3
        # Only the gaps between attempts sleep; the final failure returns at once.
        assert len(sleeps) == 2
        assert "SECRET-DNS-TOKEN" not in str(err)
        assert "123456:SECRET-DNS-TOKEN" not in str(err)
        assert "https://api.telegram.org" not in str(err)
    finally:
        asyncio.run(client.close())


def test_send_document_5xx_no_sleep_after_final_attempt(monkeypatch, tmp_path):
    def handler(_call: int):
        return httpx.Response(500, json={"ok": False, "description": "internal"})

    client, sleeps, attempts = _make_client(monkeypatch, max_retries=3, handler=handler)
    seg = tmp_path / "seg_00001.ts"
    seg.write_bytes(b"y" * 64)

    try:
        with pytest.raises(TelegramCircuitOpenError, match="circuit open"):
            asyncio.run(client.send_document(str(seg), seg.name))
        assert len(attempts) == 3
        assert len(sleeps) == 2
    finally:
        asyncio.run(client.close())


def test_upload_endpoints_map_terminal_transport_error_to_safe_503(monkeypatch):
    admin_key = f"sk_dns_{uuid.uuid4().hex}"
    node_name = f"dns-node-{uuid.uuid4().hex[:6]}"

    async def _setup() -> str:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as session:
            from sqlalchemy import select

            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one_or_none()
            if plat is None:
                plat = Platform(code="tiktok", display_name="TikTok", adapter_class="TikTokAdapter")
                session.add(plat)
                await session.flush()
            session.add(
                User(
                    id=uuid.uuid4(),
                    email=f"dns_{uuid.uuid4().hex[:6]}@ex.com",
                    api_key_hash=hash_api_key(admin_key),
                    role="owner",
                )
            )
            target = Target(
                external_username=f"dns_creator_{uuid.uuid4().hex[:6]}",
                platform_id=plat.id,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(target_id=target.id, status="recording", worker_id=node_name)
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_setup())
    client = TestClient(app)
    prov = client.post(
        "/api/v1/nodes/provision",
        headers={"Authorization": f"Bearer {admin_key}"},
        json={"node_name": node_name, "region": "sg"},
    )
    assert prov.status_code == 200
    worker_token = prov.json()["worker_token"]

    raw_transport_error = httpx.ConnectError(
        "DNS lookup failed for https://api.telegram.org/bot123456:SECRET-URL-TOKEN/sendDocument"
    )

    async def _fail_upload(*_args, **_kwargs):
        raise raw_transport_error

    monkeypatch.setattr(
        "packages.storage.get_storage",
        lambda *a, **k: SimpleNamespace(upload_file=_fail_upload),
    )

    s_resp = client.post(
        "/api/v1/nodes/upload-segment",
        data={"session_id": sess_id, "filename": "seg_00000.ts"},
        files={"file": ("seg_00000.ts", bytes([0x47]) + b"z" * 187, "video/mp2t")},
        headers={"x-node-auth": worker_token},
    )
    assert s_resp.status_code == 503
    assert "SECRET-URL-TOKEN" not in s_resp.text
    assert "api.telegram.org" not in s_resp.text

    m_resp = client.post(
        "/api/v1/nodes/upload-manifest",
        data={
            "session_id": sess_id,
            "manifest_content": (
                "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:11\n"
                "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n"
                "#EXTINF:10.000000,\nseg_00000.ts\n"
            ),
        },
        headers={"x-node-auth": worker_token},
    )
    assert m_resp.status_code == 503
    assert "SECRET-URL-TOKEN" not in m_resp.text
    assert "api.telegram.org" not in m_resp.text

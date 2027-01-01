"""Telegram circuit breaker + poison-segment deferral (phase 2 PR-A).

Systemic Telegram failure (long flood 429, transport down, 5xx storm) must
fail fast instead of poking hundreds of segments / holding the single
postprocess slot; a per-file 4xx must never trip the breaker; one poison
segment must not head-of-line block later segments.
"""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from packages.core.settings import Settings
from packages.storage.telegram_client import (
    TelegramCircuitOpenError,
    TelegramClient,
    TelegramFloodWaitError,
)


def _client(handler, **overrides) -> TelegramClient:
    settings = Settings(
        telegram_bot_token="123456:test-token",
        telegram_chat_id="-100123",
        telegram_api_base="https://api.telegram.org",
        telegram_min_upload_interval=0.0,
        telegram_min_api_interval=0.0,
        telegram_max_retries=5,
        telegram_request_timeout=30.0,
        **overrides,
    )
    client = TelegramClient(settings)
    client._client.post = AsyncMock(side_effect=handler)
    return client


def _ok(size: int):
    return httpx.Response(
        200,
        json={
            "ok": True,
            "result": {
                "message_id": 1,
                "document": {"file_id": "f1", "file_size": size},
            },
        },
    )


@pytest.mark.asyncio
async def test_long_flood_opens_circuit_and_batch_fails_fast(tmp_path):
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 64)
    calls = 0

    async def handler(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(
            429, json={"ok": False, "parameters": {"retry_after": 4600}}
        )

    client = _client(handler)
    try:
        for _ in range(20):
            with pytest.raises(TelegramFloodWaitError):
                await client.send_document(str(seg), seg.name)
        # One real HTTP poke total; the other 19 fail fast in-process.
        assert calls == 1
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_transport_failures_open_circuit_before_retry_ladder(tmp_path):
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 64)
    calls = 0

    async def handler(*args, **kwargs):
        nonlocal calls
        calls += 1
        raise httpx.ConnectError("dns down")

    client = _client(handler)
    try:
        with pytest.raises(TelegramCircuitOpenError):
            await client.send_document(str(seg), seg.name)
        # Threshold 3 stops the 5-attempt ladder early.
        assert calls == 3
        with pytest.raises(TelegramCircuitOpenError):
            await client.send_document(str(seg), seg.name)
        assert calls == 3
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_half_open_probe_success_closes_and_failure_reopens(tmp_path):
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 64)
    state = {"mode": "flood", "calls": 0}

    async def handler(*args, **kwargs):
        state["calls"] += 1
        if state["mode"] == "flood":
            return httpx.Response(
                429, json={"ok": False, "parameters": {"retry_after": 4600}}
            )
        if state["mode"] == "down":
            raise httpx.ConnectError("still down")
        return _ok(64)

    client = _client(handler)
    try:
        with pytest.raises(TelegramFloodWaitError):
            await client.send_document(str(seg), seg.name)
        scope = "upload:123456"
        # Cooldown elapsed -> next call is the single half-open probe.
        client._circuits[scope].opened_until = time.monotonic() - 1
        state["mode"] = "down"
        with pytest.raises(TelegramCircuitOpenError):
            await client.send_document(str(seg), seg.name)
        # Probe failure re-opened the circuit: fail fast, no extra HTTP.
        calls_after_probe = state["calls"]
        with pytest.raises(TelegramCircuitOpenError):
            await client.send_document(str(seg), seg.name)
        assert state["calls"] == calls_after_probe
        # Next probe succeeds -> circuit closes, uploads flow again.
        client._circuits[scope].opened_until = time.monotonic() - 1
        state["mode"] = "ok"
        result = await client.send_document(str(seg), seg.name)
        assert result["file_id"] == "f1"
        assert client._circuits[scope].opened_until == 0.0
        assert client._circuits[scope].consecutive_failures == 0
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_per_file_4xx_does_not_open_circuit(tmp_path):
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"x" * 64)
    calls = 0

    async def handler(*args, **kwargs):
        nonlocal calls
        calls += 1
        return httpx.Response(
            400, json={"ok": False, "description": "Bad Request: file is too big"}
        )

    client = _client(handler)
    try:
        for _ in range(5):
            with pytest.raises(Exception, match="too big"):
                await client.send_document(str(seg), seg.name)
        # Every call reached Telegram; the breaker never opened.
        assert calls == 5
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_poison_segment_does_not_block_later_segments(monkeypatch, tmp_path):
    from apps.recorder_worker.main import _stream_upload_loop

    for i in range(3):
        (tmp_path / f"seg_{i:05d}.ts").write_bytes(b"x" * 32)
    attempts: list[str] = []
    uploaded: list[str] = []

    class FakeStorage:
        supports_local_path = False

        async def ensure_bucket(self):
            return None

        async def upload_file(self, path, key, mime, **kwargs):
            attempts.append(key)
            if key.endswith("seg_00000.ts"):
                raise RuntimeError("poison segment")
            uploaded.append(key)

    monkeypatch.setattr("packages.storage.get_storage", lambda settings: FakeStorage())
    settings = SimpleNamespace(
        stream_upload_interval_seconds=0.01,
        stream_upload_keep_tail=0,
        stream_upload_delete_after=False,
        stream_upload_poison_max_failures=1,
        stream_upload_poison_defer_seconds=3600.0,
        stream_upload_poison_max_defer_seconds=3600.0,
    )
    task = asyncio.create_task(
        _stream_upload_loop(settings, str(tmp_path), "base", "session-1")
    )
    try:
        await asyncio.sleep(0.15)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    # Later segments uploaded despite seg_00000 failing; poison deferred
    # after 1 failure instead of retried every tick; local file kept.
    assert any(k.endswith("seg_00001.ts") for k in uploaded)
    assert any(k.endswith("seg_00002.ts") for k in uploaded)
    assert attempts.count("base/seg_00000.ts") == 1
    assert (tmp_path / "seg_00000.ts").exists()

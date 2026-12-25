"""Regressions for the Smooth Recording Playback plan (finding 10: getFile resolution)."""
import asyncio

import httpx
import pytest

from packages.core.settings import Settings
from packages.storage import telegram_client as tc
from packages.storage.telegram import TelegramStorage


def _settings(tmpdir: str) -> Settings:
    return Settings(
        telegram_bot_token="111:BOT1",
        telegram_bot_tokens="111:BOT1,222:BOT2",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=tmpdir,
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )


@pytest.mark.asyncio
async def test_owner_getfile_ceiling_excludes_semaphore_queue_time(tmp_path, monkeypatch):
    """Queued behind the 3-slot getFile cap, the owner bot still resolves."""
    monkeypatch.setenv("TELEGRAM_GETFILE_CONCURRENCY", "3")
    storage = TelegramStorage(_settings(str(tmp_path)))
    fid = "fid_owner_queued"
    storage.client._file_id_tokens[fid] = "111:BOT1"
    monkeypatch.setattr(tc, "_OWNER_GETFILE_CEILING_SECONDS", 0.15)

    def handler(request: httpx.Request) -> httpx.Response:
        if "/bot111:BOT1/getFile" in str(request.url):
            return httpx.Response(
                200, json={"ok": True, "result": {"file_path": "documents/owner.ts"}}
            )
        return httpx.Response(400, json={"ok": False, "description": "Bad Request: wrong file_id"})

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    sem = tc._getfile_semaphore()
    try:
        for _ in range(3):
            await sem.acquire()
        loop = asyncio.get_running_loop()
        for _ in range(3):
            loop.call_later(0.25, sem.release)
        resolved = await storage.client.get_file_path(fid)
        assert resolved == "documents/owner.ts"
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_owner_transient_timeout_keeps_owner_in_fallback_probe(tmp_path, monkeypatch):
    """A transient owner timeout keeps the owner in the parallel re-probe."""
    storage = TelegramStorage(_settings(str(tmp_path)))
    fid = "fid_owner_transient"
    storage.client._file_id_tokens[fid] = "111:BOT1"
    monkeypatch.setattr(tc, "_OWNER_GETFILE_CEILING_SECONDS", 0.15)
    owner_calls = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal owner_calls
        if "/bot111:BOT1/getFile" in str(request.url):
            owner_calls += 1
            if owner_calls == 1:
                await asyncio.sleep(0.5)
            return httpx.Response(
                200, json={"ok": True, "result": {"file_path": "documents/owner2.ts"}}
            )
        return httpx.Response(400, json={"ok": False, "description": "Bad Request: wrong file_id"})

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        resolved = await storage.client.get_file_path(fid)
        assert resolved == "documents/owner2.ts"
        assert owner_calls == 2
    finally:
        await storage.client.close()

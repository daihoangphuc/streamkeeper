import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from packages.core.settings import Settings
from packages.storage.telegram_client import TelegramClient, _retry_backoff_delay


def test_retry_backoff_delay_is_jittered_and_bounded(monkeypatch):
    """Fixed retry delays must be jittered (±20%), with the cap preserved."""
    monkeypatch.setattr(
        "packages.storage.telegram_client.random.uniform", lambda _lo, _hi: 0.8
    )
    assert _retry_backoff_delay(1) == pytest.approx(0.8)

    monkeypatch.setattr(
        "packages.storage.telegram_client.random.uniform", lambda _lo, _hi: 1.2
    )
    assert _retry_backoff_delay(3) == pytest.approx(6.0)   # base 5s
    assert _retry_backoff_delay(999) == pytest.approx(36.0)  # capped at base 30s

    monkeypatch.undo()
    samples = {_retry_backoff_delay(2) for _ in range(20)}
    assert len(samples) > 1


@pytest.mark.asyncio
async def test_telegram_rate_limiter_light():
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.1,
        telegram_min_upload_interval=0.5,
    )
    client = TelegramClient(settings)

    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json = MagicMock(return_value={"ok": True, "result": {"file_path": "path"}})
    client._client.request = AsyncMock(return_value=mock_resp)

    sleep_calls = []
    original_sleep = asyncio.sleep

    async def mock_sleep(delay):
        sleep_calls.append(delay)
        await original_sleep(0.001)

    with patch("asyncio.sleep", mock_sleep):
        await client.get_file_path("id1")
        await client.get_file_path("id2")
        await client.get_file_path("id3")

    assert len(sleep_calls) >= 2
    for delay in sleep_calls:
        assert delay > 0.08


@pytest.mark.asyncio
async def test_telegram_rate_limiter_heavy():
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.01,
        telegram_min_upload_interval=0.5,
    )
    client = TelegramClient(settings)

    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json = MagicMock(return_value={
        "ok": True,
        "result": {
            "message_id": 999,
            "document": {
                "file_id": "file_123",
                "file_size": 11,
            }
        }
    })
    client._client.post = AsyncMock(return_value=mock_resp)

    import os
    import tempfile
    with tempfile.NamedTemporaryFile(delete=False) as tmp:
        tmp.write(b"hello world")
        tmp_path = tmp.name

    try:
        sleep_calls = []
        original_sleep = asyncio.sleep

        async def mock_sleep(delay):
            sleep_calls.append(delay)
            await original_sleep(0.001)

        with patch("asyncio.sleep", mock_sleep):
            await client.send_document(tmp_path, "test.ts")
            await client.send_document(tmp_path, "test2.ts")

        assert any(delay > 0.4 for delay in sleep_calls)
    finally:
        os.remove(tmp_path)

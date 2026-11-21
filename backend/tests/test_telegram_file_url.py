"""Regression: local Bot API absolute file_path must not be appended verbatim
to /file/bot<token>/ (it is interpreted relative to the data dir -> 404)."""
from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from packages.storage.telegram_client import TelegramClient


def _client(handler) -> TelegramClient:
    client = TelegramClient(
        SimpleNamespace(
            telegram_bot_token="123:dummy",
            telegram_chat_id="-100123",
            telegram_api_base="http://telegram-bot-api:8081",
            telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
            telegram_min_upload_interval=0.0,
            telegram_min_api_interval=0.0,
            telegram_max_retries=5,
            telegram_request_timeout=120.0,
        )
    )
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return client


@pytest.mark.asyncio
async def test_absolute_local_path_is_stripped_before_file_url() -> None:
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, content=b"segment-bytes")

    # Path does not exist on disk -> must fall back to HTTP with stripped prefix.
    client = _client(handler)
    chunks = [
        c
        async for c in client.stream_file(
            "/var/lib/telegram-bot-api/123/documents/file_0.ts"
        )
    ]

    assert b"".join(chunks) == b"segment-bytes"
    assert len(seen) == 1
    # First candidate must be the correct local-mode form: both the data dir
    # and the per-bot directory are stripped, leaving documents/file_0.ts.
    assert seen[0].endswith("/file/bot123:dummy/documents/file_0.ts")
    assert "var/lib" not in seen[0]


@pytest.mark.asyncio
async def test_404_on_nonfinal_candidate_is_debug_not_error(monkeypatch) -> None:
    """A losing path candidate is a normal probe, not an error-level event."""
    from packages.storage import telegram_client as tc_module

    events: list[tuple[str, str]] = []

    class FakeLog:
        def debug(self, event, **kwargs):
            events.append(("debug", event))

        def info(self, event, **kwargs):
            events.append(("info", event))

        def warning(self, event, **kwargs):
            events.append(("warning", event))

        def error(self, event, **kwargs):
            events.append(("error", event))

    monkeypatch.setattr(tc_module, "log", FakeLog())

    seen: list[str] = []
    calls = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        seen.append(str(request.url))
        if calls == 1:
            return httpx.Response(404)
        return httpx.Response(200, content=b"ok")

    client = _client(handler)
    chunks = [
        c
        async for c in client.stream_file(
            "/var/lib/telegram-bot-api/123/documents/file_0.ts"
        )
    ]

    assert b"".join(chunks) == b"ok"
    assert len(seen) == 2  # first candidate missed, second succeeded
    assert ("debug", "telegram.download_path_miss") in events
    assert not any(level == "error" for level, _ in events)

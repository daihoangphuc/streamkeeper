"""Regression: TelegramClient actually uses its client-wide upload semaphore."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import httpx


def test_send_document_acquires_client_upload_slot(tmp_path):
    class TrackingSlot:
        def __init__(self) -> None:
            self.entered = 0
            self.exited = 0

        async def __aenter__(self):
            self.entered += 1
            return self

        async def __aexit__(self, *exc):
            self.exited += 1
            return False

    from packages.storage import telegram_client as tc_module

    client = tc_module.TelegramClient(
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
    slot = TrackingSlot()
    client._upload_slots = slot

    payload = b"x" * 64
    segment = tmp_path / "seg.ts"
    segment.write_bytes(payload)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "ok": True,
                "result": {
                    "document": {"file_id": "fid-upload-slot", "file_size": len(payload)},
                    "message_id": 7,
                },
            },
        )

    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

    result = asyncio.run(client.send_document(str(segment), "seg.ts"))

    assert result["file_id"] == "fid-upload-slot"
    # The semaphore created in __init__ used to be dead code; prove it is held.
    assert slot.entered == 1
    assert slot.exited == 1

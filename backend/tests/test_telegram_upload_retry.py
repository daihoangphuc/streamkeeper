import asyncio
import os
import tempfile
import pytest
import httpx
from unittest.mock import AsyncMock, patch, MagicMock

from packages.core.settings import Settings
from packages.storage.telegram_client import TelegramClient


@pytest.mark.asyncio
async def test_telegram_upload_retry_non_empty_retry():
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_max_retries=3,
        telegram_min_upload_interval=0.0,
    )
    client = TelegramClient(settings)

    with tempfile.NamedTemporaryFile(delete=False) as tmp:
        tmp.write(b"hello world")
        tmp_path = tmp.name

    try:
        expected_size = os.path.getsize(tmp_path)
        
        # We want to mock client._client.post
        # First call returns 429 status code
        # Second call returns 200 with ok=True and matching file_size
        response_429 = MagicMock(spec=httpx.Response)
        response_429.status_code = 429
        response_429.json.return_value = {"parameters": {"retry_after": 0.01}}
        
        response_200 = MagicMock(spec=httpx.Response)
        response_200.status_code = 200
        response_200.json.return_value = {
            "ok": True,
            "result": {
                "message_id": 999,
                "document": {
                    "file_id": "file_123_abc",
                    "file_size": expected_size,
                }
            }
        }

        posted_files = []

        async def mock_post(url, files=None, data=None, **kwargs):
            # Read the files content to check if it's empty
            if files and "document" in files:
                filename, fh, content_type = files["document"]
                # Read the file content
                content = fh.read()
                posted_files.append(content)
            
            if len(posted_files) == 1:
                return response_429
            return response_200

        with patch.object(client._client, "post", side_effect=mock_post):
            res = await client.send_document(tmp_path, "test.ts")
            
            assert res["file_id"] == "file_123_abc"
            assert len(posted_files) == 2
            # Both attempts must have read the correct non-empty content
            assert posted_files[0] == b"hello world"
            assert posted_files[1] == b"hello world"

    finally:
        os.unlink(tmp_path)
        await client.close()


@pytest.mark.asyncio
async def test_telegram_upload_file_size_mismatch():
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_max_retries=1,
        telegram_min_upload_interval=0.0,
    )
    client = TelegramClient(settings)

    with tempfile.NamedTemporaryFile(delete=False) as tmp:
        tmp.write(b"hello world")
        tmp_path = tmp.name

    try:
        response_200 = MagicMock(spec=httpx.Response)
        response_200.status_code = 200
        response_200.json.return_value = {
            "ok": True,
            "result": {
                "message_id": 999,
                "document": {
                    "file_id": "file_123_abc",
                    # Mismatch file size: 5 instead of 11
                    "file_size": 5,
                }
            }
        }

        with patch.object(client._client, "post", return_value=response_200):
            with pytest.raises(ValueError, match="Telegram stored 5 bytes but the local file is 11 bytes"):
                await client.send_document(tmp_path, "test.ts")

    finally:
        os.unlink(tmp_path)
        await client.close()

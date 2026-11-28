import os
import tempfile
from unittest.mock import MagicMock, patch

import httpx
import pytest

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


@pytest.mark.asyncio
async def test_ts_segment_skips_sha256_and_m3u8_is_hashed(monkeypatch, tmp_path):
    from sqlalchemy import select

    from packages.core.settings import get_settings
    from packages.db.models import Base, TelegramObject
    from packages.db.session import engine, session_scope
    from packages.storage.telegram import TelegramStorage

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    storage = TelegramStorage(settings)

    async def mock_send_document(path, filename, content_type, **_kwargs):
        return {"file_id": "file_123", "message_id": 456, "chat_id": "chat_789"}

    monkeypatch.setattr(storage.client, "send_document", mock_send_document)

    m3u8_file = tmp_path / "index.m3u8"
    m3u8_file.write_text("playlist content", encoding="utf-8")
    ts_file = tmp_path / "seg_00001.ts"
    ts_file.write_text("ts segment data", encoding="utf-8")

    m3u8_key = f"recordings/test_sha_{tmp_path.name}/index.m3u8"
    ts_key = f"recordings/test_sha_{tmp_path.name}/seg_00001.ts"
    await storage.upload_file(str(m3u8_file), m3u8_key, "application/x-mpegURL")
    await storage.upload_file(str(ts_file), ts_key, "video/MP2T")

    async with session_scope() as session:
        obj_m3u8 = (
            await session.execute(select(TelegramObject).where(TelegramObject.storage_key == m3u8_key))
        ).scalar_one()
        obj_ts = (
            await session.execute(select(TelegramObject).where(TelegramObject.storage_key == ts_key))
        ).scalar_one()
        assert obj_m3u8.sha256 is not None and len(obj_m3u8.sha256) == 64
        assert obj_ts.sha256 is None

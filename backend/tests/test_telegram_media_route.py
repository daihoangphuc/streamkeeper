import os
import tempfile
import pytest
from unittest.mock import AsyncMock, patch, MagicMock
from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage
from apps.api.routers._telegram_media import serve_media_telegram


@pytest.mark.asyncio
async def test_serve_media_telegram_segment_from_cache():
    # Setup test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        settings = Settings(
            telegram_bot_token="123456:ABC-DEF",
            telegram_chat_id="-1001234567890",
            telegram_api_base="https://api.telegram.org",
            telegram_cache_dir=tmpdir,
            secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
        )
        store = TelegramStorage(settings)

        await store.ensure_bucket()

        key = "twitch/foo/sess1/seg_00000.ts"
        cache_path = store._get_cache_path(key)
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        with open(cache_path, "wb") as fh:
            fh.write(b"fake TS segment content")

        exp = "123456"
        sig = "abcdef"

        response = await serve_media_telegram(store, key, exp, sig, dl=0, p=1)

        assert isinstance(response, FileResponse)
        assert response.media_type == "video/mp2t"
        assert response.headers.get("Accept-Ranges") == "bytes"

    # Clean up test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_manifest_rewrites_query():
    # Setup test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        settings = Settings(
            telegram_bot_token="123456:ABC-DEF",
            telegram_chat_id="-1001234567890",
            telegram_api_base="https://api.telegram.org",
            telegram_cache_dir=tmpdir,
            secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
        )
        store = TelegramStorage(settings)
        await store.ensure_bucket()

        key = "twitch/foo/sess1/index.m3u8"
        cache_path = store._get_cache_path(key)
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        with open(cache_path, "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXTINF:6.0,\nseg_00000.ts\n")

        exp = "123456"
        sig = "abcdef"

        response = await serve_media_telegram(store, key, exp, sig, dl=0, p=1)

        assert isinstance(response, Response)
        assert response.headers.get("Cache-Control") == "no-store"
        assert "seg_00000.ts?exp=123456&sig=abcdef&p=1" in response.body.decode("utf-8")

    # Clean up test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_missing_object_404():
    # Setup test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        settings = Settings(
            telegram_bot_token="123456:ABC-DEF",
            telegram_chat_id="-1001234567890",
            telegram_api_base="https://api.telegram.org",
            telegram_cache_dir=tmpdir,
            secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
        )
        store = TelegramStorage(settings)
        await store.ensure_bucket()

        key = "twitch/foo/sess1/missing.ts"

        exp = "123456"
        sig = "abcdef"

        with pytest.raises(HTTPException) as excinfo:
            await serve_media_telegram(store, key, exp, sig, dl=0, p=1)

        assert excinfo.value.status_code == 404

    # Clean up test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)

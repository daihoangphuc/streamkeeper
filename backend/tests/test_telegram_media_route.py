import os
import tempfile

import pytest
from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

from apps.api.routers._telegram_media import serve_media_telegram
from packages.core.settings import Settings
from packages.db.models import Base
from packages.db.session import engine
from packages.storage.telegram import TelegramStorage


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
        assert response.headers.get("X-StreamKeeper-Media-Source") == "local-cache"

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


@pytest.mark.asyncio
async def test_serve_media_telegram_manifest_fallback_synthesized_when_manifest_missing():
    from packages.db.models import TelegramObject
    from packages.db.session import session_scope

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

        prefix = "a4a70be5-82dc-47b4-920d-25b6d49a5417"
        # Seed segments in DB (như tình trạng thực tế trên Telegram của user)
        async with session_scope() as session:
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_00000.ts",
                    file_id="tg_file_id_0",
                    state="uploaded",
                    content_type="video/mp2t",
                )
            )
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_00001.ts",
                    file_id="tg_file_id_1",
                    state="uploaded",
                    content_type="video/mp2t",
                )
            )

        exp = "999999"
        sig = "val_sig"
        key = f"{prefix}/index.m3u8"

        # Request index.m3u8 - không có trong DB nhưng có segments -> Tự động sinh VOD manifest
        response = await serve_media_telegram(store, key, exp, sig, dl=0, p=1)

        assert isinstance(response, Response)
        body = response.body.decode("utf-8")
        assert "#EXTM3U" in body
        assert "#EXT-X-PLAYLIST-TYPE:VOD" in body
        assert "#EXT-X-ENDLIST" in body
        assert f"seg_00000.ts?exp={exp}&sig={sig}&p=1" in body
        assert f"seg_00001.ts?exp={exp}&sig={sig}&p=1" in body

        # Đảm bảo manifest đã được ghi vào cache disk
        cache_path = store._get_cache_path(key)
        assert os.path.exists(cache_path)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


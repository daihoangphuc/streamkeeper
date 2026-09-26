import os
from datetime import datetime, timedelta, timezone

import pytest

from apps.api.routers import _telegram_media, recordings
from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


class _CacheStorage:
    def __init__(self, root: str):
        self.root = root

    @staticmethod
    def prefix_of(key: str) -> str:
        return key.rsplit("/", 1)[0]

    def cache_path_for(self, key: str) -> str:
        return os.path.join(self.root, *key.split("/"))


@pytest.mark.asyncio
async def test_cached_export_playlist_rewrites_segments_to_local_paths(tmp_path, monkeypatch):
    storage = _CacheStorage(str(tmp_path))
    prefix = "recording-123"
    segment = storage.cache_path_for(f"{prefix}/seg_00001.ts")
    os.makedirs(os.path.dirname(segment), exist_ok=True)
    with open(segment, "wb") as fh:
        fh.write(b"segment")

    async def load_manifest(*_args):
        return "#EXTM3U\n#EXTINF:10.0,\nseg_00001.ts?token=x\n#EXT-X-ENDLIST\n"

    monkeypatch.setattr(_telegram_media, "_load_manifest_body", load_manifest)
    monkeypatch.setattr(recordings, "get_settings", lambda: None)

    output_dir = str(tmp_path / "export")
    os.makedirs(output_dir)
    playlist = await recordings._write_cached_export_playlist(
        storage, f"{prefix}/index.m3u8", output_dir
    )

    assert playlist == os.path.join(output_dir, "export.m3u8")
    with open(playlist, encoding="utf-8") as fh:
        body = fh.read()
    assert f"{segment}\n" in body
    assert "seg_00001.ts?token=x" not in body
    assert "#EXTINF:10.0," in body


@pytest.mark.asyncio
async def test_cached_export_playlist_falls_back_when_segment_is_missing(tmp_path, monkeypatch):
    storage = _CacheStorage(str(tmp_path))

    async def load_manifest(*_args):
        return "#EXTM3U\n#EXTINF:10.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n"

    monkeypatch.setattr(_telegram_media, "_load_manifest_body", load_manifest)
    monkeypatch.setattr(recordings, "get_settings", lambda: None)

    assert (
        await recordings._write_cached_export_playlist(
            storage, "recording-123/index.m3u8", str(tmp_path)
        )
        is None
    )


@pytest.mark.asyncio
async def test_botapi_export_playlist_uses_existing_local_source_file(tmp_path, monkeypatch):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    source = tmp_path / "bot-api" / "documents" / "segment.ts"
    source.parent.mkdir(parents=True)
    source.write_bytes(b"original segment")
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=str(tmp_path / "cache"),
        telegram_bot_api_data_dir=str(tmp_path / "bot-api"),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)
    prefix = "recording-local"
    key = f"{prefix}/seg_00001.ts"
    async with session_scope() as session:
        session.add(
            TelegramObject(
                storage_key=key,
                file_id="telegram-file-1",
                state="uploaded",
                content_type="video/mp2t",
                size_bytes=source.stat().st_size,
                file_path_cache=str(source),
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )
        )

    async def load_manifest(*_args):
        return "#EXTM3U\n#EXTINF:10.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n"

    monkeypatch.setattr(_telegram_media, "_load_manifest_body", load_manifest)
    monkeypatch.setattr(recordings, "get_settings", lambda: settings)
    output_dir = tmp_path / "export"
    output_dir.mkdir()

    try:
        playlist = await recordings._write_botapi_export_playlist(
            storage, f"{prefix}/index.m3u8", str(output_dir)
        )
        assert playlist == str(output_dir / "export-local.m3u8")
        assert source.as_posix() in open(playlist, encoding="utf-8").read()
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)

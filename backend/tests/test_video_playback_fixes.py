"""Video playback fixes: Range support on cold segments, seek-hint time -> segment
resolution, manifest VOD fast-path (skip session DB check), and the bounded
on-the-fly manifest synthesis."""
import asyncio
import os
import tempfile
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, Response
from fastapi.testclient import TestClient

from apps.api.routers._telegram_media import (
    segment_index_for_time,
    serve_media_telegram,
)
from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


def _settings(tmpdir: str) -> Settings:
    return Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=tmpdir,
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )


def _range_request(header_value: str) -> Request:
    return Request(
        scope={
            "type": "http",
            "method": "GET",
            "headers": [(b"range", header_value.encode())],
            "query_string": b"",
        }
    )


def test_file_response_serves_real_http_byte_ranges(tmp_path):
    """Exercise Starlette's locked FileResponse over ASGI, not just its class."""
    payload = bytes(range(256))
    media_path = tmp_path / "sample.mp4"
    media_path.write_bytes(payload)
    test_app = FastAPI()

    @test_app.get("/media")
    async def media():
        return FileResponse(media_path, media_type="video/mp4", headers={"Accept-Ranges": "bytes"})

    client = TestClient(test_app)
    response = client.get("/media", headers={"Range": "bytes=10-19"})
    assert response.status_code == 206
    assert response.headers["content-range"] == "bytes 10-19/256"
    assert response.headers["accept-ranges"] == "bytes"
    assert response.content == payload[10:20]

    suffix = client.get("/media", headers={"Range": "bytes=-4"})
    assert suffix.status_code == 206
    assert suffix.headers["content-range"] == "bytes 252-255/256"
    assert suffix.content == payload[-4:]


async def _seed_object(**kwargs) -> None:
    async with session_scope() as session:
        session.add(TelegramObject(**kwargs))


@pytest.mark.asyncio
async def test_serve_media_telegram_range_materializes_uncached_segment():
    """Cold segment + Range header: materialize into disk cache, serve FileResponse
    (Starlette answers 206) instead of a Range-ignoring StreamingResponse."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    payload = b"0123456789" * 200
    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        key = "twitch/foo/sess1/seg_00042.ts"
        # Path stored in the DB points nowhere on disk -> the only way to serve it
        # is streaming from "Telegram" (stubbed below).
        remote_path = "/nonexistent/bot-api/documents/file_42.ts"
        await _seed_object(
            storage_key=key,
            file_id="tg_file_id_42",
            state="uploaded",
            size_bytes=len(payload),
            content_type="video/mp2t",
            file_path_cache=remote_path,
            file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )

        async def fake_stream(file_path, chunk_size=256 * 1024):
            assert file_path == remote_path
            yield payload

        store.client.stream_file = fake_stream

        response = await serve_media_telegram(
            store, key, "123", "sig", dl=0, p=1, request=_range_request("bytes=0-99")
        )

        assert isinstance(response, FileResponse)
        assert response.headers.get("Accept-Ranges") == "bytes"
        assert response.headers.get("X-StreamKeeper-Media-Source") == "origin-fetch"
        cache_path = store._get_cache_path(key)
        assert os.path.exists(cache_path)
        with open(cache_path, "rb") as fh:
            assert fh.read() == payload

        # A second Range request must now be served straight from the cache file.
        response2 = await serve_media_telegram(
            store, key, "123", "sig", dl=0, p=1, request=_range_request("bytes=100-199")
        )
        assert isinstance(response2, FileResponse)
        assert response2.path == cache_path
        assert response2.headers.get("X-StreamKeeper-Media-Source") == "local-cache"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_cold_segment_materializes_before_response():
    """A cold HLS fragment is complete before response headers are sent."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    payload = b"abcdef" * 50
    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        key = "twitch/foo/sess1/seg_00000.ts"
        await _seed_object(
            storage_key=key,
            file_id="tg_file_id_0",
            state="uploaded",
            size_bytes=len(payload),
            content_type="video/mp2t",
            file_path_cache="/nonexistent/bot-api/documents/file_0.ts",
            file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )

        async def fake_stream(file_path, chunk_size=256 * 1024):
            yield payload

        store.client.stream_file = fake_stream

        response = await serve_media_telegram(store, key, "123", "sig", dl=0, p=1)
        assert isinstance(response, FileResponse)
        assert response.path == store.cache_path_for(key)
        assert os.path.getsize(response.path) == len(payload)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cold_hls_segment_retries_failure_and_returns_http_error_before_streaming():
    """Upstream failures become retryable HTTP responses, not truncated 200s."""
    from fastapi import HTTPException

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()
        key = "twitch/foo/sess1/seg_00011.ts"
        await _seed_object(
            storage_key=key,
            file_id="tg_file_id_11",
            state="uploaded",
            size_bytes=20,
            content_type="video/mp2t",
            file_path_cache="/nonexistent/bot-api/documents/file_11.ts",
            file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )
        calls = 0

        async def failed_stream(_file_path, chunk_size=256 * 1024):
            nonlocal calls
            calls += 1
            if False:
                yield b""
            raise OSError("temporary upstream disconnect")

        store.client.stream_file = failed_stream
        with pytest.raises(HTTPException) as exc:
            await serve_media_telegram(store, key, "123", "sig", dl=0, p=1)

        assert exc.value.status_code == 502
        assert calls == 3
        assert not os.path.exists(store.cache_path_for(key) + ".partial")

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cancelled_remote_stream_cleans_partial_cache_file():
    """A cancelled non-HLS stream does not retain a partial file or descriptor."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()
        key = "twitch/foo/sess1/recording.mp4"
        remote_path = "/nonexistent/bot-api/documents/file_11.ts"
        await _seed_object(
            storage_key=key,
            file_id="tg_file_id_11",
            state="uploaded",
            size_bytes=20,
            content_type="video/mp4",
            file_path_cache=remote_path,
            file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )

        async def fake_stream(_file_path, chunk_size=256 * 1024):
            yield b"partial fragment bytes"
            await asyncio.Event().wait()

        store.client.stream_file = fake_stream
        response = await serve_media_telegram(store, key, "123", "sig", dl=0, p=0)
        iterator = response.body_iterator
        assert await anext(iterator) == b"partial fragment bytes"
        await iterator.aclose()

        assert not os.path.exists(store.cache_path_for(key) + ".partial")

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_media_error_response_does_not_echo_telegram_bot_token(monkeypatch):
    from fastapi import HTTPException

    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await _seed_object(
            storage_key="twitch/foo/sess1/seg_00000.ts",
            file_id="tg_file_id_0",
            state="uploaded",
            size_bytes=20,
            content_type="video/mp2t",
        )

        async def fail_with_sensitive_url(*_args, **_kwargs):
            raise RuntimeError("request to https://api.telegram.org/bot123456:ABC-DEF/getFile failed")

        monkeypatch.setattr(module, "get_or_refresh_file_path", fail_with_sensitive_url)
        with pytest.raises(HTTPException) as exc_info:
            await serve_media_telegram(
                store, "twitch/foo/sess1/seg_00000.ts", "1", "sig", dl=0, p=1
            )

        assert exc_info.value.detail == "Unable to resolve media file"
        assert "123456:ABC-DEF" not in exc_info.value.detail

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_segment_index_for_time_accumulates_extinf():
    """time_seconds -> segment index via real #EXTINF durations, not a fixed guess."""
    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        key = "sess1/index.m3u8"
        cache_path = store._get_cache_path(key)
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        body = (
            "#EXTM3U\n"
            "#EXT-X-TARGETDURATION:10\n"
            "#EXTINF:10.0,\nseg_00000.ts\n"
            "#EXTINF:10.0,\nseg_00001.ts\n"
            "#EXTINF:10.0,\nseg_00002.ts\n"
            "#EXT-X-ENDLIST\n"
        )
        with open(cache_path, "w", encoding="utf-8") as fh:
            fh.write(body)

        assert await segment_index_for_time(store, key, store.settings, 0.0) == 0
        assert await segment_index_for_time(store, key, store.settings, 9.9) == 0
        assert await segment_index_for_time(store, key, store.settings, 10.0) == 1
        assert await segment_index_for_time(store, key, store.settings, 25.0) == 2
        # Beyond the end of the playlist -> clamp to the last segment.
        assert await segment_index_for_time(store, key, store.settings, 999.0) == 2


@pytest.mark.asyncio
async def test_serve_media_telegram_manifest_with_endlist_skips_session_db_check(monkeypatch):
    """A finished (ENDLIST-bearing) manifest must not hit the session DB at all."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        key = "sess1/index.m3u8"
        cache_path = store._get_cache_path(key)
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        with open(cache_path, "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n")

        calls = {"n": 0}

        async def spy(_key: str) -> bool:
            calls["n"] += 1
            return False

        monkeypatch.setattr(_session_still_recording_module(), "_session_still_recording", spy)

        response = await serve_media_telegram(store, key, "77", "sig", dl=0, p=1)

        assert calls["n"] == 0
        assert isinstance(response, Response)
        assert "seg_00000.ts?exp=77&sig=sig&p=1" in response.body.decode("utf-8")

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_manifest_without_endlist_still_checks_session(monkeypatch):
    """Missing ENDLIST (still-open live playlist) keeps the session-status check."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        key = "sess1/index.m3u8"
        cache_path = store._get_cache_path(key)
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        with open(cache_path, "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n")

        calls = {"n": 0}

        async def spy(_key: str) -> bool:
            calls["n"] += 1
            return True  # still recording -> must NOT append ENDLIST

        monkeypatch.setattr(_session_still_recording_module(), "_session_still_recording", spy)

        response = await serve_media_telegram(store, key, "77", "sig", dl=0, p=1)

        assert calls["n"] == 1
        assert "#EXT-X-ENDLIST" not in response.body.decode("utf-8")

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


def _session_still_recording_module():
    from apps.api.routers import _telegram_media as module

    return module


@pytest.mark.asyncio
async def test_serve_media_telegram_manifest_fallback_filters_non_segments():
    """On-the-fly synthesis only reads seg_% rows in SQL: thumbnails and other
    objects in the same session prefix never leak into the playlist, and split
    parts (seg_NNNNN_pNN.ts) stay in order after their parent."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    with tempfile.TemporaryDirectory() as tmpdir:
        store = TelegramStorage(_settings(tmpdir))
        await store.ensure_bucket()

        prefix = "b4a70be5-82dc-47b4-920d-25b6d49a5417"
        for name in (
            "seg_00000.ts",
            "seg_00001.ts",
            "seg_00001_p00.ts",
            "seg_00001_p01.ts",
            "seg_00002.ts",
        ):
            await _seed_object(
                storage_key=f"{prefix}/{name}",
                file_id=f"tg_file_id_{name}",
                state="uploaded",
                content_type="video/mp2t",
            )
        await _seed_object(
            storage_key=f"{prefix}/thumb.jpg",
            file_id="tg_file_id_thumb",
            state="uploaded",
            content_type="image/jpeg",
        )

        key = f"{prefix}/index.m3u8"
        response = await serve_media_telegram(store, key, "999999", "val_sig", dl=0, p=1)

        body = response.body.decode("utf-8")
        assert "#EXTM3U" in body
        assert "#EXT-X-PLAYLIST-TYPE:VOD" in body
        assert "#EXT-X-ENDLIST" in body
        assert "thumb.jpg" not in body
        order = [
            ln.split("?")[0] for ln in body.splitlines() if ln and not ln.startswith("#")
        ]
        assert order == [
            "seg_00000.ts",
            "seg_00001.ts",
            "seg_00001_p00.ts",
            "seg_00001_p01.ts",
            "seg_00002.ts",
        ]

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


def test_session_uuid_from_key_supports_nested_and_legacy_keys():
    import uuid

    from apps.api.routers._telegram_media import _session_uuid_from_key

    expected = uuid.UUID("2f77976f-bb8c-4b12-b863-942cedb0b4f9")
    assert _session_uuid_from_key(f"tiktok/nhan0.4/{expected}/index.m3u8") == expected
    assert _session_uuid_from_key(f"{expected}/index.m3u8") == expected
    assert _session_uuid_from_key("tiktok/nhan0.4/not-a-uuid/index.m3u8") is None


@pytest.mark.asyncio
async def test_playback_recording_bounds_warm_segments(tmp_path, monkeypatch):
    import uuid
    from types import SimpleNamespace

    from apps.api.routers import _telegram_media, recordings

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    rec_id = uuid.uuid4()
    row = SimpleNamespace(
        storage_key=f"tiktok/nhan0.4/{rec_id}/index.m3u8",
        format="hls",
    )

    async def fake_owned(*_args, **_kwargs):
        return row

    recorded_max: list[int | None] = []

    async def spy_warm(_store, _key, _settings, max_segments=None):
        recorded_max.append(max_segments)

    spawned: list[asyncio.Task] = []

    def fake_spawn(coro):
        task = asyncio.create_task(coro)
        spawned.append(task)
        return task

    monkeypatch.setattr(recordings, "_owned_recording", fake_owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "_spawn_background_task", fake_spawn)
    monkeypatch.setattr(_telegram_media, "warm_playback_cache", spy_warm)

    fake_req = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    fake_user = SimpleNamespace(id=uuid.uuid4())
    try:
        await recordings.playback_recording(
            rec_id, fake_req, prefetch=True, session=None, user=fake_user
        )
        # A-P10 latest-wins: drain between calls, otherwise the second warm
        # legitimately supersedes the first before it starts.
        if spawned:
            await asyncio.gather(*spawned)
            spawned.clear()
        await recordings.playback_recording(
            rec_id, fake_req, prefetch=False, session=None, user=fake_user
        )
        if spawned:
            await asyncio.gather(*spawned)
        assert recorded_max == [2, 6]
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_cached_export_playlist_sanitizes_dirty_manifest(tmp_path, monkeypatch):
    from apps.api.export_engine import write_cached_export_playlist
    from apps.api.routers import _telegram_media

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "tiktok/nhan0.4/sess-clean"
    for seg_name in ("seg_00000.ts", "seg_00002.ts"):
        path = storage.cache_path_for(f"{prefix}/{seg_name}")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as fh:
            fh.write(b"ts-data")

    dirty_manifest = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:2592\n"
        "#EXTINF:10.000,\n"
        "seg_00000.ts\n"
        "#EXTINF:2591.500,\n"
        "seg_00001.ts\n"
        "#EXTINF:0.000,\n"
        "seg_00001b.ts\n"
        "#EXTINF:10.000,\n"
        "seg_00002.ts\n"
        "#EXT-X-ENDLIST\n"
    )

    async def fake_load_manifest(*_args):
        return dirty_manifest

    monkeypatch.setattr(_telegram_media, "_load_manifest_body", fake_load_manifest)
    out_dir = tmp_path / "out"
    out_dir.mkdir()
    try:
        playlist = await write_cached_export_playlist(
            storage, f"{prefix}/index.m3u8", str(out_dir), settings
        )
        assert playlist == str(out_dir / "export.m3u8")
        content = open(playlist, encoding="utf-8").read()
        assert "seg_00000.ts" in content
        assert "seg_00002.ts" in content
        assert "seg_00001.ts" not in content
        assert "seg_00001b.ts" not in content
        assert "#EXT-X-DISCONTINUITY" in content
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_seek_hint_hover_uses_zero_window(tmp_path, monkeypatch):
    import uuid
    from types import SimpleNamespace

    from apps.api.routers import _telegram_media, recordings

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    rec_id = uuid.uuid4()
    row = SimpleNamespace(
        storage_key=f"tiktok/nhan0.4/{rec_id}/index.m3u8",
        format="hls",
    )

    async def fake_owned(*_args, **_kwargs):
        return row

    recorded_windows: list[tuple[int, int]] = []

    async def spy_warm(_store, _key, _settings, target_segment: int, window: int = 3):
        recorded_windows.append((target_segment, window))

    spawned: list[asyncio.Task] = []

    def fake_spawn(coro):
        task = asyncio.create_task(coro)
        spawned.append(task)
        return task

    monkeypatch.setattr(recordings, "_owned_recording", fake_owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "_spawn_background_task", fake_spawn)
    monkeypatch.setattr(_telegram_media, "warm_seek_cache", spy_warm)

    fake_req = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    fake_user = SimpleNamespace(id=uuid.uuid4())
    try:
        resp_hover = await recordings.seek_hint(
            rec_id, fake_req, segment=12, time_seconds=None, hover=True, session=None, user=fake_user
        )
        # A-P10 latest-wins: drain between calls, otherwise the committed
        # seek warm legitimately supersedes the hover warm before it starts.
        if spawned:
            await asyncio.gather(*spawned)
            spawned.clear()
        resp_seek = await recordings.seek_hint(
            rec_id, fake_req, segment=12, time_seconds=None, hover=False, session=None, user=fake_user
        )
        assert resp_hover.status_code == 202
        assert resp_seek.status_code == 202
        if spawned:
            await asyncio.gather(*spawned)
        assert recorded_windows == [(12, 0), (12, 3)]
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_warm_seek_cache_zero_window_fetches_only_target_segment(tmp_path, monkeypatch):
    from apps.api.routers import _telegram_media

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "tiktok/nhan0.4/sess-hover"
    for idx in (1, 2, 3):
        await _seed_object(
            storage_key=f"{prefix}/seg_{idx:05d}.ts",
            file_id=f"tg_file_id_{idx}",
            state="uploaded",
            size_bytes=12,
            content_type="video/mp2t",
        )

    downloaded: list[str] = []

    async def spy_download(_store, key: str, _settings, prefetched_obj=None):
        downloaded.append(key)

    monkeypatch.setattr(_telegram_media, "_download_key_to_cache", spy_download)
    try:
        await _telegram_media.warm_seek_cache(
            storage, f"{prefix}/index.m3u8", settings, target_segment=2, window=0
        )
        task = _telegram_media._SEEK_WARM_TASKS.get(f"{prefix}:seek:2:hover")
        if task is not None:
            await task
        assert downloaded == [f"{prefix}/seg_00002.ts"]
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_resolves_multi_bot_pool_segment(tmp_path):
    """Segments uploaded via a secondary bot in bot_tokens_pool resolve and stream."""
    import httpx

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="111:PRIMARY",
        telegram_bot_tokens="111:PRIMARY,222:SECONDARY",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    payload = b"pool-segment-bytes"
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "/bot111:PRIMARY/getFile" in url:
            return httpx.Response(400, json={"ok": False, "description": "Bad Request: wrong file_id"})
        if "/bot222:SECONDARY/getFile" in url:
            return httpx.Response(200, json={"ok": True, "result": {"file_path": "documents/seg_01366.ts"}})
        if "/file/bot222:SECONDARY/documents/seg_01366.ts" in url:
            return httpx.Response(200, content=payload)
        return httpx.Response(404)

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    key = "twitch/foo/sess-pool/seg_01366.ts"
    await _seed_object(
        storage_key=key,
        file_id="pool_file_id_1366",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
    )

    try:
        response = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert isinstance(response, FileResponse)
        with open(response.path, "rb") as fh:
            assert fh.read() == payload
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_retries_transient_get_file_and_ignores_db_write_lock(tmp_path, monkeypatch):
    """A transient getFile error on attempt 1 recovers on retry, and a DB cache write
    error does not crash an already-resolved segment."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    payload = b"retry-recovered-bytes"
    key = "twitch/foo/sess-retry/seg_00077.ts"
    await _seed_object(
        storage_key=key,
        file_id="tg_file_retry_77",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
    )

    attempts = 0

    async def flaky_get_file_path(_file_id: str) -> str:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise TimeoutError("transient getFile timeout")
        return "documents/seg_00077.ts"

    async def fake_stream(_file_path: str, chunk_size: int = 65536):
        yield payload

    orig_scope = module.session_scope

    class FlakyWriteScope:
        calls = 0

        async def __aenter__(self):
            FlakyWriteScope.calls += 1
            if FlakyWriteScope.calls == 2:
                raise RuntimeError("sqlite database is locked")
            self._inner = orig_scope()
            return await self._inner.__aenter__()

        async def __aexit__(self, *args):
            return await self._inner.__aexit__(*args)

    storage.client.get_file_path = flaky_get_file_path
    storage.client.stream_file = fake_stream
    monkeypatch.setattr(module, "session_scope", lambda: FlakyWriteScope())

    try:
        response = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert isinstance(response, FileResponse)
        assert attempts == 2
        with open(response.path, "rb") as fh:
            assert fh.read() == payload
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_serve_media_telegram_refreshes_stale_cached_path_on_404(tmp_path):
    """If a cached remote path answers 404 from Bot API, serve_media_telegram refreshes once."""
    import httpx

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    payload = b"fresh-after-404"
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    key = "twitch/foo/sess-exp/seg_00500.ts"
    await _seed_object(
        storage_key=key,
        file_id="tg_file_exp_500",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
        file_path_cache="/var/lib/telegram-bot-api/documents/stale_500.ts",
        file_path_expires_at=datetime.now(timezone.utc) - timedelta(hours=2),
    )

    calls = 0

    async def fresh_get_file_path(_file_id: str) -> str:
        nonlocal calls
        calls += 1
        return "documents/fresh_500.ts"

    async def fake_stream(file_path: str, chunk_size: int = 65536):
        if "stale_500.ts" in file_path:
            req = httpx.Request("GET", "https://api.telegram.org/file/bot123/stale_500.ts")
            raise httpx.HTTPStatusError(
                "404 Not Found",
                request=req,
                response=httpx.Response(404, request=req),
            )
        yield payload

    storage.client.get_file_path = fresh_get_file_path
    storage.client.stream_file = fake_stream
    try:
        response = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert calls == 1
        assert isinstance(response, FileResponse)
        with open(response.path, "rb") as fh:
            assert fh.read() == payload
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_load_manifest_body_serializes_concurrent_requests_without_500(tmp_path):
    """Concurrent /media/.../index.m3u8 and /storyboard.vtt calls must share one download via _KeyLock."""
    from apps.api.routers._telegram_media import _load_manifest_body

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await store_ensure_and_seed(storage)
    manifest_body = "#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n"
    key = "twitch/foo/sess-m-race/index.m3u8"
    await _seed_object(
        storage_key=key,
        file_id="tg_manifest_race",
        state="uploaded",
        size_bytes=len(manifest_body.encode("utf-8")),
        content_type="application/vnd.apple.mpegurl",
        file_path_cache="documents/race.m3u8",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )

    stream_calls = 0

    async def slow_stream(_file_path: str, chunk_size: int = 65536):
        nonlocal stream_calls
        stream_calls += 1
        await asyncio.sleep(0.05)
        yield manifest_body.encode("utf-8")

    storage.client.stream_file = slow_stream
    try:
        res_a, res_b = await asyncio.gather(
            _load_manifest_body(storage, key, settings),
            _load_manifest_body(storage, key, settings),
        )
        assert res_a == manifest_body
        assert res_b == manifest_body
        assert stream_calls == 1
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


async def store_ensure_and_seed(storage: TelegramStorage) -> None:
    await storage.ensure_bucket()


@pytest.mark.asyncio
async def test_load_manifest_body_refreshes_stale_404_and_synthesizes_on_total_failure(tmp_path):
    """Manifest fetch refreshes once on 404, synthesizes VOD (without persisting) on outage, and returns 502 if empty."""
    import httpx
    from fastapi import HTTPException

    from apps.api.routers._telegram_media import _load_manifest_body

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    manifest_body = "#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n"

    key_refresh = "twitch/foo/sess-m-404/index.m3u8"
    await _seed_object(
        storage_key=key_refresh,
        file_id="tg_manifest_404",
        state="uploaded",
        size_bytes=len(manifest_body.encode("utf-8")),
        content_type="application/vnd.apple.mpegurl",
        file_path_cache="documents/stale.m3u8",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )

    key_synth = "twitch/foo/sess-m-synth/index.m3u8"
    await _seed_object(
        storage_key=key_synth,
        file_id="tg_manifest_synth",
        state="uploaded",
        size_bytes=len(manifest_body.encode("utf-8")),
        content_type="application/vnd.apple.mpegurl",
        file_path_cache="documents/broken_synth.m3u8",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )
    await _seed_object(
        storage_key="twitch/foo/sess-m-synth/seg_00000.ts",
        file_id="tg_seg_synth_0",
        state="uploaded",
        size_bytes=50_000,
        content_type="video/mp2t",
    )

    key_empty = "twitch/foo/sess-m-empty/index.m3u8"
    await _seed_object(
        storage_key=key_empty,
        file_id="tg_manifest_empty",
        state="uploaded",
        size_bytes=len(manifest_body.encode("utf-8")),
        content_type="application/vnd.apple.mpegurl",
        file_path_cache="documents/broken_empty.m3u8",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )

    refresh_calls = 0

    async def fake_get_file_path(_file_id: str) -> str:
        nonlocal refresh_calls
        refresh_calls += 1
        return "documents/fresh.m3u8"

    async def fake_stream(file_path: str, chunk_size: int = 65536):
        if "stale.m3u8" in file_path:
            req = httpx.Request("GET", "https://api.telegram.org/file/bot123/stale.m3u8")
            raise httpx.HTTPStatusError("404", request=req, response=httpx.Response(404, request=req))
        if "fresh.m3u8" in file_path:
            yield manifest_body.encode("utf-8")
            return
        if False:
            yield b""
        raise OSError("network unavailable")

    storage.client.get_file_path = fake_get_file_path
    storage.client.stream_file = fake_stream
    try:
        recovered = await _load_manifest_body(storage, key_refresh, settings)
        assert recovered == manifest_body
        assert refresh_calls == 1

        synth = await _load_manifest_body(storage, key_synth, settings)
        assert "#EXTM3U" in synth
        assert "seg_00000.ts" in synth
        assert not os.path.exists(storage.cache_path_for(key_synth))

        with pytest.raises(HTTPException) as exc_info:
            await _load_manifest_body(storage, key_empty, settings)
        assert exc_info.value.status_code == 502
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_storyboard_vtt_falls_back_to_thumbnail_instead_of_500(tmp_path, monkeypatch):
    """If manifest loading fails with 502, storyboard_vtt falls back to a thumbnail cue rather than returning 500."""
    import uuid
    from types import SimpleNamespace

    from fastapi import HTTPException

    from apps.api.routers import _telegram_media, recordings

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    rec_id = uuid.uuid4()
    row = SimpleNamespace(
        id=rec_id,
        format="hls",
        duration_seconds=120,
        storyboard_key=None,
        thumbnail_key="twitch/foo/sess-vtt/thumb.jpg",
        storage_key="twitch/foo/sess-vtt/index.m3u8",
    )

    async def fake_owned(*_args, **_kwargs):
        return row

    async def failing_manifest(*_args, **_kwargs):
        raise HTTPException(status_code=502, detail="Unable to load media manifest")

    monkeypatch.setattr(recordings, "_owned_recording", fake_owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(_telegram_media, "_load_clean_manifest_body", failing_manifest)

    fake_req = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    fake_user = SimpleNamespace(id=uuid.uuid4())
    try:
        resp = await recordings.storyboard_vtt(rec_id, fake_req, session=None, user=fake_user)
        assert resp.status_code == 200
        assert resp.media_type == "text/vtt"
        body = resp.body.decode("utf-8")
        assert body.startswith("WEBVTT")
        assert "00:00:00.000 --> 00:02:00.000" in body
        assert "thumb.jpg" in body
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_serve_media_telegram_non_ts_resolve_failure_returns_502(tmp_path):
    """Non-.ts Telegram resolution failures return retryable 502 instead of 500."""
    from fastapi import HTTPException

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    key = "twitch/foo/sess-mp4/recording.mp4"
    await _seed_object(
        storage_key=key,
        file_id="tg_mp4_fail",
        state="uploaded",
        size_bytes=1024,
        content_type="video/mp4",
    )

    async def fail_get_file(_file_id: str) -> str:
        raise TimeoutError("bot-api timeout")

    storage.client.get_file_path = fail_get_file
    try:
        with pytest.raises(HTTPException) as exc_info:
            await serve_media_telegram(storage, key, "999", "sig", dl=0, p=0)
        assert exc_info.value.status_code == 502
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cold_ts_with_null_cache_serves_local_bot_api_without_sync_copy(tmp_path, monkeypatch):
    """Cold .ts with file_path_cache=None resolving to a local Bot API file serves
    directly via FileResponse instead of blocking first byte on a full cache copy."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    botapi_dir = tmp_path / "botapi"
    docs_dir = botapi_dir / "documents"
    docs_dir.mkdir(parents=True)
    local_ts = docs_dir / "file_99.ts"
    payload = b"local-bot-api-cold-ts-bytes"
    local_ts.write_bytes(payload)

    cache_dir = tmp_path / "tgcache"
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_api_data_dir=str(botapi_dir),
        telegram_cache_dir=str(cache_dir),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()

    key = "twitch/foo/sess-local/seg_00099.ts"
    await _seed_object(
        storage_key=key,
        file_id="tg_local_99",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
        file_path_cache=None,
    )

    async def resolve_relative(_file_id: str) -> str:
        return "documents/file_99.ts"

    async def forbidden_download(*_args, **_kwargs):
        raise AssertionError("_download_key_to_cache must not block local bot-api FileResponse")

    scheduled_copies: list[str] = []
    monkeypatch.setattr(storage.client, "get_file_path", resolve_relative)
    monkeypatch.setattr(module, "_download_key_to_cache", forbidden_download)
    monkeypatch.setattr(
        module,
        "_schedule_cache_copy",
        lambda k, path, _st: scheduled_copies.append(f"{k}:{path}"),
    )

    try:
        resp = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert isinstance(resp, FileResponse)
        assert os.path.normpath(resp.path) == os.path.normpath(str(local_ts))
        assert resp.headers.get("X-StreamKeeper-Media-Source") == "origin-volume"
        assert [os.path.normpath(x) for x in scheduled_copies] == [
            os.path.normpath(f"{key}:{local_ts}")
        ]
    finally:
        for t in list(module._PREFETCH_TASKS):
            t.cancel()
        if module._PREFETCH_TASKS:
            await asyncio.gather(*list(module._PREFETCH_TASKS), return_exceptions=True)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_warm_seek_cache_serializes_target_and_cancels_competing_tasks(tmp_path, monkeypatch):
    """warm_seek_cache finishes target_segment before tail and cancels playback/old seeks."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "twitch/foo/sess-seek-prio"
    for idx in (10, 11, 12, 20, 21):
        await _seed_object(
            storage_key=f"{prefix}/seg_{idx:05d}.ts",
            file_id=f"fid_{idx}",
            state="uploaded",
            size_bytes=16,
            content_type="video/mp2t",
        )

    pb_cancelled = asyncio.Event()
    old_seek_cancelled = asyncio.Event()
    pb_started = asyncio.Event()
    old_seek_started = asyncio.Event()

    async def fake_bg(started: asyncio.Event, flag: asyncio.Event):
        started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            flag.set()
            raise

    pb_task = asyncio.create_task(fake_bg(pb_started, pb_cancelled))
    old_seek_task = asyncio.create_task(fake_bg(old_seek_started, old_seek_cancelled))
    await asyncio.gather(pb_started.wait(), old_seek_started.wait())
    module._PLAYBACK_WARM_TASKS[prefix] = pb_task
    module._SEEK_WARM_TASKS[f"{prefix}:seek:10"] = old_seek_task

    events: list[str] = []

    async def spy_download(_store, key: str, _settings, prefetched_obj=None):
        events.append(f"start:{key.rsplit('/', 1)[-1]}")
        if key.endswith("seg_00020.ts"):
            await asyncio.sleep(0.02)
        events.append(f"done:{key.rsplit('/', 1)[-1]}")

    monkeypatch.setattr(module, "_download_key_to_cache", spy_download)
    try:
        await module.warm_seek_cache(storage, f"{prefix}/index.m3u8", settings, target_segment=20, window=1)
        task = module._SEEK_WARM_TASKS.get(f"{prefix}:seek:20")
        assert task is not None
        await task
        await asyncio.gather(pb_task, old_seek_task, return_exceptions=True)

        assert pb_cancelled.is_set()
        assert old_seek_cancelled.is_set()
        assert events.index("done:seg_00020.ts") < events.index("start:seg_00021.ts")
    finally:
        module._PLAYBACK_WARM_TASKS.pop(prefix, None)
        for k in list(module._SEEK_WARM_TASKS):
            if k.startswith(f"{prefix}:seek:"):
                module._SEEK_WARM_TASKS.pop(k, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_warm_seek_cache_does_not_wait_for_foreground_stream(tmp_path, monkeypatch):
    """A user seek must warm its window even while foreground media is streaming.

    The previous implementation put look-ahead behind _wait_for_foreground_idle()
    (15s timeout) plus the shared 1-slot background semaphore.
    """
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "tiktok/foo/sess-seek-no-wait"
    for idx in (10, 11, 12, 13):
        await _seed_object(
            storage_key=f"{prefix}/seg_{idx:05d}.ts",
            file_id=f"fid_{idx}",
            state="uploaded",
            size_bytes=16,
            content_type="video/mp2t",
        )

    downloaded: list[str] = []

    async def spy_download(_store, key: str, _settings, prefetched_obj=None):
        downloaded.append(key.rsplit("/", 1)[-1])

    monkeypatch.setattr(module, "_download_key_to_cache", spy_download)
    loop = asyncio.get_running_loop()
    started = loop.time()
    try:
        async with module._ForegroundMediaGuard():
            await module.warm_seek_cache(
                storage, f"{prefix}/index.m3u8", settings, target_segment=10, window=3
            )
            task = module._SEEK_WARM_TASKS.get(f"{prefix}:seek:10")
            assert task is not None
            await task
        assert loop.time() - started < 2.0
        assert downloaded[0] == "seg_00010.ts"
        assert set(downloaded) == {
            "seg_00010.ts",
            "seg_00011.ts",
            "seg_00012.ts",
            "seg_00013.ts",
        }
    finally:
        for k in list(module._SEEK_WARM_TASKS):
            if k.startswith(f"{prefix}:seek:"):
                module._SEEK_WARM_TASKS.pop(k, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_warm_playback_cache_tail_yields_to_foreground_media(tmp_path, monkeypatch):
    """warm_playback_cache(max_segments=6) pauses selected[1:] while _ForegroundMediaGuard is active."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "twitch/foo/sess-yield"
    for idx in range(3):
        await _seed_object(
            storage_key=f"{prefix}/seg_{idx:05d}.ts",
            file_id=f"fid_{idx}",
            state="uploaded",
            size_bytes=16,
            content_type="video/mp2t",
        )
    # Seed cached manifest so _warm_manifest is an instant cache hit.
    m_path = storage.cache_path_for(f"{prefix}/index.m3u8")
    os.makedirs(os.path.dirname(m_path), exist_ok=True)
    with open(m_path, "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n")

    downloaded: list[str] = []
    seg0_done = asyncio.Event()

    async def spy_download(_store, key: str, _settings, prefetched_obj=None):
        downloaded.append(key.rsplit("/", 1)[-1])
        if key.endswith("seg_00000.ts"):
            seg0_done.set()

    monkeypatch.setattr(module, "_download_key_to_cache", spy_download)
    try:
        async with module._ForegroundMediaGuard():
            await module.warm_playback_cache(storage, f"{prefix}/index.m3u8", settings, max_segments=6)
            await asyncio.wait_for(seg0_done.wait(), timeout=2.0)
            await asyncio.sleep(0.05)
            # While foreground guard stays active, tail segments must remain paused.
            assert downloaded == ["seg_00000.ts"]

        task = module._PLAYBACK_WARM_TASKS.get(prefix)
        if task is not None:
            await asyncio.wait_for(task, timeout=2.0)
        assert downloaded == ["seg_00000.ts", "seg_00001.ts", "seg_00002.ts"]
    finally:
        module._PLAYBACK_WARM_TASKS.pop(prefix, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_playback_recording_warms_resume_segment_when_start_seconds_given(tmp_path, monkeypatch):
    """playback_recording(..., start_seconds>0) invokes warm_seek_cache on the resolved segment."""
    import uuid
    from types import SimpleNamespace

    from apps.api.routers import _telegram_media, recordings

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    rec_id = uuid.uuid4()
    row = SimpleNamespace(
        storage_key=f"twitch/foo/{rec_id}/index.m3u8",
        format="hls",
    )

    async def fake_owned(*_args, **_kwargs):
        return row

    seek_calls: list[tuple[int, int]] = []
    playback_calls: list[int | None] = []

    async def fake_seg_index(_store, _key, _settings, t_sec: float, **kwargs):
        assert t_sec == pytest.approx(125.5)
        return 6

    async def spy_seek(_store, _key, _settings, target_segment: int, window: int = 3):
        seek_calls.append((target_segment, window))

    async def spy_playback(_store, _key, _settings, max_segments=None):
        playback_calls.append(max_segments)

    spawned: list[asyncio.Task] = []
    monkeypatch.setattr(recordings, "_owned_recording", fake_owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "_spawn_background_task", lambda c: spawned.append(asyncio.create_task(c)) or spawned[-1])
    monkeypatch.setattr(_telegram_media, "segment_index_for_time", fake_seg_index)
    monkeypatch.setattr(_telegram_media, "warm_seek_cache", spy_seek)
    monkeypatch.setattr(_telegram_media, "warm_playback_cache", spy_playback)

    fake_req = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    fake_user = SimpleNamespace(id=uuid.uuid4())
    try:
        await recordings.playback_recording(
            rec_id, fake_req, prefetch=True, start_seconds=125.5, session=None, user=fake_user
        )
        await recordings.playback_recording(
            rec_id, fake_req, prefetch=False, start_seconds=125.5, session=None, user=fake_user
        )
        if spawned:
            await asyncio.gather(*spawned)
        assert seek_calls == [(6, 0), (6, 3)]
        assert playback_calls == []
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_vod_manifest_mem_cache_reuses_parsed_timeline_and_invalidates_on_change(tmp_path, monkeypatch):
    """_VOD_MANIFEST_MEM_CACHE serves clean manifest + bisect seek without re-reading disk."""
    from apps.api.routers import _telegram_media as module

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    key = "twitch/foo/sess-mem/index.m3u8"
    cache_path = storage.cache_path_for(key)
    os.makedirs(os.path.dirname(cache_path), exist_ok=True)
    with open(cache_path, "w", encoding="utf-8") as fh:
        fh.write(
            "#EXTM3U\n"
            "#EXT-X-TARGETDURATION:10\n"
            "#EXT-X-SK-TRACK-MAP:1\n"
            "#EXTINF:10.0,\nseg_00000.ts\n"
            "#EXTINF:10.0,\nseg_00001.ts\n"
            "#EXT-X-ENDLIST\n"
        )

    read_calls = 0
    orig_read = module._read_text_sync

    def spy_read(path: str) -> str:
        nonlocal read_calls
        if path == cache_path:
            read_calls += 1
        return orig_read(path)

    monkeypatch.setattr(module, "_read_text_sync", spy_read)
    try:
        assert await module.segment_index_for_time(storage, key, settings, 12.0) == 1
        assert read_calls == 1
        # Repeated seek-hints hit RAM without re-reading disk.
        assert await module.segment_index_for_time(storage, key, settings, 2.0) == 0
        assert await module.segment_index_for_time(storage, key, settings, 15.0) == 1
        assert read_calls == 1

        # Rewriting manifest with a new size invalidates the cached mtime/size entry.
        with open(cache_path, "w", encoding="utf-8") as fh:
            fh.write(
                "#EXTM3U\n"
                "#EXT-X-TARGETDURATION:10\n"
                "#EXT-X-SK-TRACK-MAP:1\n"
                "#EXTINF:10.0,\nseg_00000.ts\n"
                "#EXTINF:10.0,\nseg_00001.ts\n"
                "#EXTINF:10.0,\nseg_00002.ts\n"
                "#EXT-X-ENDLIST\n"
            )
        assert await module.segment_index_for_time(storage, key, settings, 25.0) == 2
        assert read_calls == 2
    finally:
        for k in list(module._VOD_MANIFEST_MEM_CACHE):
            if k[0] == cache_path:
                module._VOD_MANIFEST_MEM_CACHE.pop(k, None)
        await storage.client.close()


@pytest.mark.asyncio
async def test_public_cloud_api_file_path_candidates_avoids_bogus_404_variants(tmp_path):
    """On https://api.telegram.org, mapped /var/lib/telegram-bot-api/documents/file_x.ts
    must emit ONLY 'documents/file_x.ts', never bogus 404 fallback paths."""
    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_bot_tokens="111:BOT1,222:BOT2,333:BOT3,444:BOT4",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)
    try:
        cands = storage.client._file_path_candidates(
            "/var/lib/telegram-bot-api/documents/file_999.ts"
        )
        assert cands == ["documents/file_999.ts"]
        cands_with_bot = storage.client._file_path_candidates(
            "/var/lib/telegram-bot-api/444/documents/file_999.ts"
        )
        assert cands_with_bot == ["documents/file_999.ts"]
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_multi_bot_get_file_path_probes_in_parallel(tmp_path):
    """Cold segment owned by the 4th bot in a 4-bot pool resolves in ~1 RTT via parallel probe."""
    import time

    import httpx

    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_bot_tokens="111:BOT1,222:BOT2,333:BOT3,444:BOT4",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)

    async def slow_handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        await asyncio.sleep(0.08)
        if "/bot444:BOT4/getFile" in url:
            return httpx.Response(200, json={"ok": True, "result": {"file_path": "documents/bot4.ts"}})
        return httpx.Response(400, json={"ok": False, "description": "Bad Request: wrong file_id"})

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(slow_handler))
    try:
        t0 = time.perf_counter()
        resolved = await storage.client.get_file_path("cold_file_bot4")
        elapsed = time.perf_counter() - t0
        assert resolved == "documents/bot4.ts"
        # 4 sequential 80ms calls would take >= 0.32s; parallel must finish near 1 RTT.
        assert elapsed < 0.24
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_switching_videos_cancels_stale_cross_prefix_background_tasks(tmp_path, monkeypatch):
    """Opening or seeking Video 3 cancels background warm/seek/prefetch tasks from Video 1 & 2."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()

    prefix_v1 = "tiktok/u/video-1"
    prefix_v2 = "tiktok/u/video-2"
    prefix_v3 = "tiktok/u/video-3"
    await _seed_object(
        storage_key=f"{prefix_v3}/seg_00050.ts",
        file_id="fid_v3_50",
        state="uploaded",
        size_bytes=16,
        content_type="video/mp2t",
    )

    started = [asyncio.Event() for _ in range(3)]
    cancelled = [asyncio.Event() for _ in range(3)]

    async def sleeper(idx: int):
        started[idx].set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled[idx].set()
            raise

    t_v1_warm = asyncio.create_task(sleeper(0))
    t_v2_seek = asyncio.create_task(sleeper(1))
    t_v2_pref = asyncio.create_task(sleeper(2))
    await asyncio.gather(*(ev.wait() for ev in started))

    module._PLAYBACK_WARM_TASKS[prefix_v1] = t_v1_warm
    module._SEEK_WARM_TASKS[f"{prefix_v2}:seek:80"] = t_v2_seek
    module._track_prefetch_task(prefix_v2, t_v2_pref)

    downloaded: list[str] = []

    async def spy_download(_store, key: str, _settings, prefetched_obj=None):
        downloaded.append(key)

    monkeypatch.setattr(module, "_download_key_to_cache", spy_download)
    try:
        await module.warm_seek_cache(
            storage, f"{prefix_v3}/index.m3u8", settings, target_segment=50, window=1
        )
        v3_task = module._SEEK_WARM_TASKS.get(f"{prefix_v3}:seek:50")
        assert v3_task is not None
        await v3_task
        await asyncio.gather(t_v1_warm, t_v2_seek, t_v2_pref, return_exceptions=True)

        assert all(ev.is_set() for ev in cancelled)
        assert downloaded == [f"{prefix_v3}/seg_00050.ts"]
    finally:
        for k in list(module._PLAYBACK_WARM_TASKS):
            module._PLAYBACK_WARM_TASKS.pop(k, None)
        for k in list(module._SEEK_WARM_TASKS):
            module._SEEK_WARM_TASKS.pop(k, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_multi_bot_same_file_path_collision_resolves_owning_bot_and_stamps_bot_id(tmp_path):
    """Production regression: 4 bots share identical documents/file_N.ts names on Cloud API.

    A legacy non-expired file_path_cache without <bot_id> must not download Bot 1's
    unrelated documents/file_500.ts and fail with incomplete segment 502; it must
    resolve Bot 3, stamp /333/ into file_path_cache, and survive container restarts
    with zero extra getFile RPCs.
    """
    import httpx
    from sqlalchemy import select

    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    bot1_bytes = b"W" * (188 * 12)  # 2256 bytes (wrong bot's file)
    bot3_bytes = b"R" * (188 * 10)  # 1880 bytes (actual seg_00904.ts owned by Bot 3)

    def _make_settings() -> Settings:
        return Settings(
            telegram_bot_token="111:BOT1",
            telegram_bot_tokens="111:BOT1,222:BOT2,333:BOT3,444:BOT4",
            telegram_chat_id="-1001234567890",
            telegram_api_base="https://api.telegram.org",
            telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
            telegram_min_api_interval=0.0,
            telegram_cache_dir=str(tmp_path),
            secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
        )

    get_file_calls: list[str] = []
    download_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/getFile"):
            get_file_calls.append(url)
            if "/bot333:BOT3/getFile" in url:
                return httpx.Response(
                    200,
                    json={
                        "ok": True,
                        "result": {
                            "file_path": "documents/file_500.ts",
                            "file_size": len(bot3_bytes),
                        },
                    },
                )
            return httpx.Response(
                400, json={"ok": False, "description": "Bad Request: wrong file_id"}
            )
        if "/file/" in url:
            download_urls.append(url)
            if "/file/bot111:BOT1/documents/file_500.ts" in url:
                return httpx.Response(200, content=bot1_bytes)
            if "/file/bot333:BOT3/documents/file_500.ts" in url:
                return httpx.Response(200, content=bot3_bytes)
        return httpx.Response(404)

    key = "803a3da9-5fde-411d-ab02-ec6b8d241cc0/seg_00904.ts"
    await _seed_object(
        storage_key=key,
        file_id="fid_seg_904_bot3",
        state="uploaded",
        size_bytes=len(bot3_bytes),
        content_type="video/mp2t",
        # Legacy cached path without <bot_id>/ and still within TTL.
        file_path_cache="/var/lib/telegram-bot-api/documents/file_500.ts",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(minutes=30),
    )

    storage1 = TelegramStorage(_make_settings())
    await storage1.ensure_bucket()
    storage1.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    storage2: TelegramStorage | None = None
    try:
        resp1 = await serve_media_telegram(storage1, key, "999", "sig", dl=0, p=1)
        assert isinstance(resp1, FileResponse)
        with open(resp1.path, "rb") as fh:
            assert fh.read() == bot3_bytes
        assert not any("/bot111:BOT1/" in u for u in download_urls)
        assert any("/file/bot333:BOT3/documents/file_500.ts" in u for u in download_urls)

        # Wait for fire-and-forget DB persistence to flush the stamped <bot_id> path.
        if module._DB_PERSIST_TASKS:
            await asyncio.gather(*list(module._DB_PERSIST_TASKS), return_exceptions=True)

        async with session_scope() as session:
            row = (
                await session.execute(select(TelegramObject).where(TelegramObject.storage_key == key))
            ).scalar_one()
            assert row.file_path_cache == "/var/lib/telegram-bot-api/333/documents/file_500.ts"

        # Simulate container restart (empty RAM caches, empty disk cache) -> must use
        # Bot 3 directly from the stamped <bot_id> path with ZERO getFile RPCs.
        os.remove(storage1.cache_path_for(key))
        module._FILE_PATH_MEM_CACHE.clear()
        get_file_calls.clear()
        download_urls.clear()

        storage2 = TelegramStorage(_make_settings())
        await storage2.ensure_bucket()
        storage2.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        resp2 = await serve_media_telegram(storage2, key, "999", "sig", dl=0, p=1)
        assert isinstance(resp2, FileResponse)
        with open(resp2.path, "rb") as fh:
            assert fh.read() == bot3_bytes
        assert get_file_calls == []
        assert download_urls == ["https://api.telegram.org/file/bot333:BOT3/documents/file_500.ts"]
    finally:
        await storage1.client.close()
        if storage2 is not None:
            await storage2.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_stream_file_content_length_mismatch_skips_colliding_bot(tmp_path):
    """When owning bot is unknown, stream_file rejects a colliding bot via Content-Length."""
    import httpx

    wrong_bytes = b"A" * 2256
    right_bytes = b"B" * 1880

    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_bot_tokens="111:BOT1,222:BOT2",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        seen.append(url)
        if "/bot111:BOT1/" in url:
            return httpx.Response(200, content=wrong_bytes)
        if "/bot222:BOT2/" in url:
            return httpx.Response(200, content=right_bytes)
        return httpx.Response(404)

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        chunks = [
            c
            async for c in storage.client.stream_file(
                "documents/file_77.ts", expected_size=len(right_bytes)
            )
        ]
        assert b"".join(chunks) == right_bytes
        assert len(seen) == 2
        assert "/bot111:BOT1/documents/file_77.ts" in seen[0]
        assert "/bot222:BOT2/documents/file_77.ts" in seen[1]
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_segment_size_mismatch_forces_refresh_and_reconciles_stale_db_size(tmp_path):
    """A size mismatch forces a fresh getFile retry and reconciles stale DB size_bytes."""
    import httpx
    from sqlalchemy import select

    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    real_bytes = b"Z" * (188 * 10)  # 1880 bytes
    stale_db_size = 188 * 8  # 1504 bytes (stale DB metadata)

    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    key = "twitch/foo/sess-reconcile/seg_00012.ts"
    await _seed_object(
        storage_key=key,
        file_id="fid_reconcile_12",
        state="uploaded",
        size_bytes=stale_db_size,
        content_type="video/mp2t",
        file_path_cache="/var/lib/telegram-bot-api/documents/old_12.ts",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(minutes=30),
    )

    get_file_count = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal get_file_count
        url = str(request.url)
        if url.endswith("/getFile"):
            get_file_count += 1
            return httpx.Response(
                200,
                json={
                    "ok": True,
                    "result": {
                        "file_path": "documents/fresh_12.ts",
                        "file_size": len(real_bytes),
                    },
                },
            )
        if "/file/bot111:BOT1/documents/old_12.ts" in url:
            return httpx.Response(200, content=b"X" * 2000)
        if "/file/bot111:BOT1/documents/fresh_12.ts" in url:
            return httpx.Response(200, content=real_bytes)
        return httpx.Response(404)

    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        resp = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert isinstance(resp, FileResponse)
        assert get_file_count == 1
        with open(resp.path, "rb") as fh:
            assert fh.read() == real_bytes

        if module._DB_PERSIST_TASKS:
            await asyncio.gather(*list(module._DB_PERSIST_TASKS), return_exceptions=True)

        async with session_scope() as session:
            row = (
                await session.execute(select(TelegramObject).where(TelegramObject.storage_key == key))
            ).scalar_one()
            assert row.size_bytes == len(real_bytes)
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_expired_multi_bot_path_uses_persisted_bot_id_with_single_get_file_rpc(tmp_path):
    """After >45m TTL expiry & restart, persisted bot_id routes getFile in 1 RPC (zero 400 fan-out)."""
    import httpx
    from sqlalchemy import select

    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    payload = b"S" * (188 * 8)
    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_bot_tokens="111:BOT1,222:BOT2,333:BOT3,444:BOT4",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    key = "twitch/foo/sess-botid/seg_00120.ts"
    await _seed_object(
        storage_key=key,
        file_id="fid_owned_by_bot3",
        bot_id="333",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
        # Expired 2 hours ago (typical >45m old recording after container restart).
        file_path_cache="/var/lib/telegram-bot-api/333/documents/expired_120.ts",
        file_path_expires_at=datetime.now(timezone.utc) - timedelta(hours=2),
    )

    get_file_urls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/getFile"):
            get_file_urls.append(url)
            if "/bot333:BOT3/getFile" in url:
                return httpx.Response(
                    200,
                    json={
                        "ok": True,
                        "result": {"file_path": "documents/fresh_120.ts", "file_size": len(payload)},
                    },
                )
            return httpx.Response(400, json={"ok": False, "description": "wrong file_id"})
        if "/file/bot333:BOT3/documents/fresh_120.ts" in url:
            return httpx.Response(200, content=payload)
        return httpx.Response(404)

    module._FILE_PATH_MEM_CACHE.clear()
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        resp = await serve_media_telegram(storage, key, "999", "sig", dl=0, p=1)
        assert isinstance(resp, FileResponse)
        with open(resp.path, "rb") as fh:
            assert fh.read() == payload
        # Exactly 1 getFile RPC to Bot 333 — zero 400 fan-out to Bot 1/2/4!
        assert get_file_urls == ["https://api.telegram.org/bot333:BOT3/getFile"]

        if module._DB_PERSIST_TASKS:
            await asyncio.gather(*list(module._DB_PERSIST_TASKS), return_exceptions=True)

        async with session_scope() as session:
            row = (
                await session.execute(select(TelegramObject).where(TelegramObject.storage_key == key))
            ).scalar_one()
            assert row.bot_id == "333"
            assert row.file_path_cache == "/var/lib/telegram-bot-api/333/documents/fresh_120.ts"
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_get_file_path_fails_fast_on_long_429_instead_of_stalling_player(tmp_path):
    """Interactive getFile must not sleep 30-60s on a 429; fail fast within hls.js TTFB budget."""
    import time

    import httpx

    settings = Settings(
        telegram_bot_token="111:BOT1",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)
    calls = 0

    def handler(_request: httpx.Request) -> httpx.Response:
        nonlocal calls
        calls += 1
        return httpx.Response(
            429, json={"ok": False, "parameters": {"retry_after": 30}, "description": "Too Many Requests"}
        )

    storage.client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        t0 = time.perf_counter()
        with pytest.raises(httpx.HTTPStatusError) as exc_info:
            await storage.client.get_file_path("fid_429")
        elapsed = time.perf_counter() - t0
        assert exc_info.value.response.status_code == 429
        assert calls == 1
        assert elapsed < 1.0
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_deep_seek_cancels_opening_warm_and_stops_retry_on_client_disconnect(tmp_path):
    """Seeking past seg_00005 cancels opening warm task, and disconnected clients skip retries."""
    from fastapi import HTTPException

    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "twitch/foo/sess-deep-seek"
    key = f"{prefix}/seg_00050.ts"
    await _seed_object(
        storage_key=key,
        file_id="fid_deep_50",
        state="uploaded",
        size_bytes=188,
        content_type="video/mp2t",
        file_path_cache="/nonexistent/documents/file_50.ts",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )

    warm_started = asyncio.Event()
    warm_cancelled = asyncio.Event()

    async def opening_warm():
        warm_started.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            warm_cancelled.set()
            raise

    warm_task = asyncio.create_task(opening_warm())
    await warm_started.wait()
    module._PLAYBACK_WARM_TASKS[prefix] = warm_task

    stream_calls = 0

    async def failing_stream(_file_path: str, chunk_size: int = 65536):
        nonlocal stream_calls
        stream_calls += 1
        if False:
            yield b""
        raise OSError("upstream hiccup")

    class DisconnectedRequest:
        headers: dict[str, str] = {}

        async def is_disconnected(self) -> bool:
            return stream_calls >= 1

    storage.client.stream_file = failing_stream
    try:
        with pytest.raises(HTTPException) as exc_info:
            await serve_media_telegram(
                storage, key, "999", "sig", dl=0, p=1, request=DisconnectedRequest()  # type: ignore[arg-type]
            )
        assert exc_info.value.status_code == 502
        await asyncio.gather(warm_task, return_exceptions=True)
        assert warm_cancelled.is_set()
        # Client disconnected after attempt 1 -> must NOT waste attempts 2 & 3!
        assert stream_calls == 1
    finally:
        module._PLAYBACK_WARM_TASKS.pop(prefix, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_vod_manifest_sets_edge_cache_header_while_live_stays_no_store(tmp_path, monkeypatch):
    """Finished VOD manifests advertise X-StreamKeeper-Vod: 1 for CF Edge caching; live stays no-store."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    storage = TelegramStorage(_settings(str(tmp_path)))
    await storage.ensure_bucket()

    vod_key = "sess-vod-hdr/index.m3u8"
    vod_path = storage.cache_path_for(vod_key)
    os.makedirs(os.path.dirname(vod_path), exist_ok=True)
    with open(vod_path, "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n")

    live_key = "sess-live-hdr/index.m3u8"
    live_path = storage.cache_path_for(live_key)
    os.makedirs(os.path.dirname(live_path), exist_ok=True)
    with open(live_path, "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n")

    async def fake_still_recording(_key: str) -> bool:
        return True

    monkeypatch.setattr(module, "_session_still_recording", fake_still_recording)
    try:
        vod_res = await serve_media_telegram(storage, vod_key, "999", "sig", dl=0, p=1)
        assert vod_res.headers.get("X-StreamKeeper-Vod") == "1"
        assert vod_res.headers.get("Cache-Control") == "no-store"

        live_res = await serve_media_telegram(storage, live_key, "999", "sig", dl=0, p=1)
        assert live_res.headers.get("X-StreamKeeper-Vod") is None
        assert live_res.headers.get("Cache-Control") == "no-store"
    finally:
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_warm_ahead_cache_does_not_cancel_opening_playback_warm(tmp_path):
    """Continuous playhead lookahead warms upcoming segments without cancelling opening warm."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "sess-ahead-warm"
    payload = b"A" * 188

    for idx in (6, 7):
        await _seed_object(
            storage_key=f"{prefix}/seg_{idx:05d}.ts",
            file_id=f"fid_ahead_{idx}",
            state="uploaded",
            size_bytes=len(payload),
            content_type="video/mp2t",
            file_path_cache=f"/nonexistent/documents/ahead_{idx}.ts",
            file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
        )

    async def fake_stream(_file_path: str, chunk_size: int = 65536):
        yield payload

    storage.client.stream_file = fake_stream

    opening_cancelled = False

    async def dummy_opening():
        nonlocal opening_cancelled
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            opening_cancelled = True
            raise

    opening_task = asyncio.create_task(dummy_opening())
    module._PLAYBACK_WARM_TASKS[prefix] = opening_task
    try:
        await module.warm_ahead_cache(storage, f"{prefix}/index.m3u8", settings, 6, window=1)
        pending = list(module._PREFETCH_TASKS_BY_PREFIX.get(prefix, ()))
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

        assert opening_cancelled is False
        assert not opening_task.done()
        assert os.path.exists(storage.cache_path_for(f"{prefix}/seg_00006.ts"))
        assert os.path.exists(storage.cache_path_for(f"{prefix}/seg_00007.ts"))
    finally:
        module._PLAYBACK_WARM_TASKS.pop(prefix, None)
        module._AHEAD_WARM_TASKS.pop(prefix, None)
        opening_task.cancel()
        await asyncio.gather(opening_task, return_exceptions=True)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_warm_ahead_deduplicates_and_deep_segment_serve_cancels_distant_warm_tasks(tmp_path):
    """Overlapping warm_ahead_cache calls deduplicate; fetching a far segment cancels stale seeks."""
    from apps.api.routers import _telegram_media as module

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = _settings(str(tmp_path))
    storage = TelegramStorage(settings)
    await storage.ensure_bucket()
    prefix = "sess-deep-cancel-stale"
    payload = b"S" * 188

    await _seed_object(
        storage_key=f"{prefix}/seg_00135.ts",
        file_id="fid_135",
        state="uploaded",
        size_bytes=len(payload),
        content_type="video/mp2t",
        file_path_cache="/nonexistent/documents/seg_135.ts",
        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
    )

    async def fake_stream(_file_path: str, chunk_size: int = 65536):
        yield payload

    storage.client.stream_file = fake_stream

    old_seek_cancelled = asyncio.Event()
    old_ahead_cancelled = asyncio.Event()
    nearby_seek_cancelled = asyncio.Event()

    async def hold(flag: asyncio.Event):
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            flag.set()
            raise

    old_seek = asyncio.create_task(hold(old_seek_cancelled))
    nearby_seek = asyncio.create_task(hold(nearby_seek_cancelled))
    old_ahead = asyncio.create_task(hold(old_ahead_cancelled))
    await asyncio.sleep(0)

    module._SEEK_WARM_TASKS[f"{prefix}:seek:10"] = old_seek
    module._SEEK_WARM_TASKS[f"{prefix}:seek:134"] = nearby_seek
    module._AHEAD_WARM_TASKS[prefix] = (12, old_ahead)

    try:
        # Overlapping warm_ahead_cache call near active_start=12 must deduplicate (no new task)
        await module.warm_ahead_cache(storage, f"{prefix}/index.m3u8", settings, 13, window=2)
        assert module._AHEAD_WARM_TASKS[prefix][1] is old_ahead
        assert not old_ahead.done()

        # Serving seg_00135 directly cancels distant seek:10 & ahead:12, keeping nearby seek:134
        resp = await serve_media_telegram(storage, f"{prefix}/seg_00135.ts", "999", "sig", dl=0, p=1)
        assert isinstance(resp, FileResponse)
        await asyncio.gather(old_seek, old_ahead, return_exceptions=True)

        assert old_seek_cancelled.is_set()
        assert old_ahead_cancelled.is_set()
        assert not nearby_seek_cancelled.is_set()
        assert not nearby_seek.done()
    finally:
        for t in (old_seek, nearby_seek, old_ahead):
            t.cancel()
        await asyncio.gather(old_seek, nearby_seek, old_ahead, return_exceptions=True)
        module._SEEK_WARM_TASKS.pop(f"{prefix}:seek:10", None)
        module._SEEK_WARM_TASKS.pop(f"{prefix}:seek:134", None)
        module._AHEAD_WARM_TASKS.pop(prefix, None)
        await storage.client.close()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)

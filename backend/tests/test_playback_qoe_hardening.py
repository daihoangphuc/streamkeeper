"""Regression tests for StreamKeeper QoE hardening on constrained 2 vCPU / 1 GB VPS.

Covers:
1. _KeyLock / _FileIdLock ref-count cleanup when waiters are cancelled mid-acquire.
2. _active_seek_tasks ignoring speculative `:hover` probes while honoring real seeks.
3. Mid-stream client disconnect abort (HTTP 499 + .partial cleanup) vs shared-waiter protection.
4. Cached local FileResponse releasing _ForegroundMediaGuard immediately for pipeline overlap.
5. Multi-video switch cancellation, hover-prefetch upgrade, and cross-prefix warm_ahead_cache.
"""

import asyncio
import os
import tempfile
import time
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, StreamingResponse

from apps.api.routers import _telegram_media as tm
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


async def _seed_object(**kwargs) -> None:
    async with session_scope() as session:
        session.add(TelegramObject(**kwargs))


async def _settle_bg_tasks() -> None:
    """Cancel and drain background prefetch/warm/persist tasks so they never hold
    pooled SQLite connections during teardown or across per-test event loops."""
    current = asyncio.current_task()
    tasks: list[asyncio.Task] = []
    for task in list(tm._PREFETCH_TASKS):
        if task is not current:
            tasks.append(task)
    for task in list(tm._DB_PERSIST_TASKS):
        if task is not current:
            tasks.append(task)
    for task in list(tm._PLAYBACK_WARM_TASKS.values()):
        if task is not current:
            tasks.append(task)
    for task in list(tm._SEEK_WARM_TASKS.values()):
        if task is not current:
            tasks.append(task)
    for _idx, task in list(tm._AHEAD_WARM_TASKS.values()):
        if task is not current:
            tasks.append(task)
    tm._PLAYBACK_WARM_TASKS.clear()
    tm._PLAYBACK_WARM_TARGETS.clear()
    tm._SEEK_WARM_TASKS.clear()
    tm._AHEAD_WARM_TASKS.clear()
    tm._PREFETCH_TASKS_BY_PREFIX.clear()
    tm._INFLIGHT_SEGMENTS.clear()
    tm.invalidate_tg_obj_mem_cache()
    for task in tasks:
        if not task.done():
            task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.fixture(autouse=True)
async def _isolate_db_loop():
    """Dispose SQLAlchemy's AsyncAdaptedQueuePool before and after each test so its
    internal asyncio.Queue is always bound to the current test's event loop."""
    await _settle_bg_tasks()
    await engine.dispose()
    yield
    await _settle_bg_tasks()
    await engine.dispose()


@pytest.mark.asyncio
async def test_key_lock_and_file_id_lock_release_refs_when_cancelled_during_acquire():
    """Cancelled tasks waiting on _KeyLock or _FileIdLock must never leak ref-counts."""
    key = "twitch/qoe/cancel-lock/seg_00001.ts"
    fid = "tg_qoe_cancel_fid_1"

    entered = asyncio.Event()
    release = asyncio.Event()

    async def holder_key() -> None:
        async with tm._KeyLock(key):
            entered.set()
            await release.wait()

    async def waiter_key() -> None:
        async with tm._KeyLock(key):
            pass

    t_holder = asyncio.create_task(holder_key())
    await entered.wait()
    t_waiter = asyncio.create_task(waiter_key())
    await asyncio.sleep(0.02)
    assert tm._key_lock_waiter_count(key) == 2

    t_waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t_waiter
    assert tm._key_lock_waiter_count(key) == 1

    release.set()
    await t_holder
    assert tm._key_lock_waiter_count(key) == 0
    assert key not in tm._prefetch_key_locks

    # Same contract for _FileIdLock
    entered_f = asyncio.Event()
    release_f = asyncio.Event()

    async def holder_fid() -> None:
        async with tm._FileIdLock(fid):
            entered_f.set()
            await release_f.wait()

    async def waiter_fid() -> None:
        async with tm._FileIdLock(fid):
            pass

    tf_holder = asyncio.create_task(holder_fid())
    await entered_f.wait()
    tf_waiter = asyncio.create_task(waiter_fid())
    await asyncio.sleep(0.02)
    assert tm._file_id_locks[fid][1] == 2

    tf_waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await tf_waiter
    assert tm._file_id_locks[fid][1] == 1

    release_f.set()
    await tf_holder
    assert fid not in tm._file_id_locks


@pytest.mark.asyncio
async def test_active_seek_tasks_ignores_hover_tasks():
    """Hover seek probes for the same video must NOT freeze background lookahead."""
    prefix = "twitch/qoe/hover-filter"
    blocker = asyncio.Event()

    async def _hang() -> None:
        await blocker.wait()

    hover_task = asyncio.create_task(_hang())
    real_task = asyncio.create_task(_hang())
    hover_key = f"{prefix}:seek:10:hover"
    real_key = f"{prefix}:seek:25"
    tm._SEEK_WARM_TASKS[hover_key] = hover_task
    try:
        # Only hover task active -> must NOT count as an active blocking seek.
        assert tm._active_seek_tasks(prefix) == []

        # Adding a real seek task -> only the real seek task is returned.
        tm._SEEK_WARM_TASKS[real_key] = real_task
        active = tm._active_seek_tasks(prefix)
        assert active == [real_task]
    finally:
        tm._SEEK_WARM_TASKS.pop(hover_key, None)
        tm._SEEK_WARM_TASKS.pop(real_key, None)
        blocker.set()
        await asyncio.gather(hover_task, real_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_midstream_client_disconnect_aborts_sole_cold_download_with_499():
    """When the only client closes the socket mid-download, abort immediately with 499."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/abort-499/seg_00007.ts"
            chunk = b"X" * (256 * 1024)
            total_chunks = 6
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_abort_7",
                state="uploaded",
                size_bytes=len(chunk) * total_chunks,
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_abort_7.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            disconnected = False
            chunks_yielded = 0
            stream_calls = 0

            async def fake_stream(file_path, chunk_size=256 * 1024):
                nonlocal disconnected, chunks_yielded, stream_calls
                stream_calls += 1
                for i in range(total_chunks):
                    chunks_yielded += 1
                    yield chunk
                    if i == 0:
                        disconnected = True
                        # Exceed the 0.25s disconnect-check throttle cleanly.
                        await asyncio.sleep(0.28)

            store.client.stream_file = fake_stream

            class _DisconnectableRequest(Request):
                async def is_disconnected(self) -> bool:
                    return disconnected

            req = _DisconnectableRequest(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [],
                    "query_string": b"",
                }
            )

            resp = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert resp.status_code == 499
            assert stream_calls == 1
            assert chunks_yielded < total_chunks
            cache_path = store.cache_path_for(key)
            assert not os.path.exists(cache_path)
            assert not os.path.exists(cache_path + ".partial")
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_midstream_disconnect_completes_when_shared_waiter_holds_key_lock():
    """Do NOT abort a cold download if another concurrent waiter shares _KeyLock."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/shared-waiter/seg_00008.ts"
            chunk = b"Y" * (64 * 1024)
            payload = chunk * 3
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_shared_8",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_shared_8.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            chunk1_sent = asyncio.Event()
            second_waiter_queued = asyncio.Event()
            client1_disconnected = False

            async def fake_stream(file_path, chunk_size=256 * 1024):
                nonlocal client1_disconnected
                for i in range(3):
                    yield chunk
                    if i == 0:
                        chunk1_sent.set()
                        await second_waiter_queued.wait()
                        client1_disconnected = True
                        await asyncio.sleep(0.28)

            store.client.stream_file = fake_stream

            class _Client1Request(Request):
                async def is_disconnected(self) -> bool:
                    return client1_disconnected

            class _Client2Request(Request):
                async def is_disconnected(self) -> bool:
                    return False

            req1 = _Client1Request(
                scope={"type": "http", "method": "GET", "headers": [], "query_string": b""}
            )
            req2 = _Client2Request(
                scope={"type": "http", "method": "GET", "headers": [], "query_string": b""}
            )

            t1 = asyncio.create_task(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req1)
            )
            await chunk1_sent.wait()
            t2 = asyncio.create_task(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req2)
            )
            # Wait until request 2 enters _KeyLock(key) so waiter count >= 2.
            deadline = time.monotonic() + 2.0
            while tm._key_lock_waiter_count(key) < 2 and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert tm._key_lock_waiter_count(key) >= 2
            second_waiter_queued.set()

            resp1, resp2 = await asyncio.gather(t1, t2)
            assert isinstance(resp1, FileResponse)
            assert isinstance(resp2, FileResponse)
            # Cached local responses must be plain FileResponse (not _GuardedFileResponse)
            # so _ForegroundMediaGuard is released as soon as bytes are on disk.
            assert type(resp1) is FileResponse
            assert type(resp2) is FileResponse
            assert tm._foreground_media_inflight == 0
            assert os.path.getsize(store.cache_path_for(key)) == len(payload)
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_multi_video_switch_cancels_prior_tasks_and_upgrades_hover(monkeypatch):
    """Switching videos must cancel prior tasks, upgrade hover warm, and let ahead-warm
    cancel other-prefix stale tasks without cancelling same-prefix opening warm."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            for vid in ("v1", "v2", "v3", "v4"):
                for idx in range(3):
                    await _seed_object(
                        storage_key=f"twitch/qoe/{vid}/seg_{idx:05d}.ts",
                        file_id=f"fid_{vid}_{idx}",
                        state="uploaded",
                        size_bytes=1024,
                        content_type="video/mp2t",
                        file_path_cache=f"/nonexistent/{vid}_{idx}.ts",
                        file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                    )
                # Write minimal manifest to cache so _warm_manifest is instant.
                m_path = store.cache_path_for(f"twitch/qoe/{vid}/index.m3u8")
                os.makedirs(os.path.dirname(m_path), exist_ok=True)
                with open(m_path, "w", encoding="utf-8") as fh:
                    fh.write("#EXTM3U\n#EXTINF:20.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n")

            gate = asyncio.Event()

            async def slow_download(st, key, cfg, prefetched_obj=None, **kwargs):
                await gate.wait()

            monkeypatch.setattr(tm, "_download_key_to_cache", slow_download)

            # 1. Real open on v1 (max_segments=6)
            await tm.warm_playback_cache(store, "twitch/qoe/v1/index.m3u8", settings, max_segments=6)
            v1_task = tm._PLAYBACK_WARM_TASKS["twitch/qoe/v1"]
            await asyncio.sleep(0.02)
            assert not v1_task.done()

            # 2. Hover prefetch on v2 (max_segments=2): must NOT cancel v1's active open warm!
            await tm.warm_playback_cache(store, "twitch/qoe/v2/index.m3u8", settings, max_segments=2)
            v2_hover_task = tm._PLAYBACK_WARM_TASKS["twitch/qoe/v2"]
            await asyncio.sleep(0.02)
            assert not v1_task.cancelled()
            assert tm._PLAYBACK_WARM_TARGETS["twitch/qoe/v2"] == 2

            # 3. Hover prefetch on v3 (max_segments=2): cancels stale hover on v2, keeps v1!
            await tm.warm_playback_cache(store, "twitch/qoe/v3/index.m3u8", settings, max_segments=2)
            v3_hover_task = tm._PLAYBACK_WARM_TASKS["twitch/qoe/v3"]
            await asyncio.sleep(0.02)
            assert v2_hover_task.cancelled()
            assert not v1_task.cancelled()
            assert not v3_hover_task.done()

            # 4. Real open on v3 (max_segments=6): upgrades v3 hover task AND cancels v1!
            await tm.warm_playback_cache(store, "twitch/qoe/v3/index.m3u8", settings, max_segments=6)
            v3_real_task = tm._PLAYBACK_WARM_TASKS["twitch/qoe/v3"]
            await asyncio.sleep(0.02)
            assert v1_task.cancelled()
            assert v3_hover_task.cancelled()
            assert v3_real_task is not v3_hover_task
            assert tm._PLAYBACK_WARM_TARGETS["twitch/qoe/v3"] == 6

            # 5. warm_ahead_cache on SAME prefix v3 must NOT cancel v3's opening warm
            await tm.warm_ahead_cache(store, "twitch/qoe/v3/index.m3u8", settings, 1, window=2)
            await asyncio.sleep(0.02)
            assert not v3_real_task.cancelled()

            # 6. warm_ahead_cache on DIFFERENT prefix v4 (cached-URL multi-video open)
            #    MUST cancel v3's stale opening warm and ahead warm!
            await tm.warm_ahead_cache(store, "twitch/qoe/v4/index.m3u8", settings, 0, window=2)
            await asyncio.sleep(0.02)
            assert v3_real_task.cancelled()

            # Cleanup
            tm._cancel_stale_background_tasks("twitch/qoe/cleanup")
            gate.set()
            await asyncio.sleep(0.02)
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_hls_streams_first_chunk_before_download_finishes_and_finalizes_cache():
    """With x-sk-progressive: 1, chunk 1 streams to the browser BEFORE chunk 2 finishes
    downloading from Telegram, and the full segment still materializes into tg_cache."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/cut-through/seg_00012.m4s"
            chunk1 = b"A" * 16384
            chunk2 = b"B" * 16384
            payload = chunk1 + chunk2
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_ct_12",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/iso.segment",
                file_path_cache="/nonexistent/bot-api/documents/file_ct_12.m4s",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            allow_chunk2 = asyncio.Event()

            async def staggered_stream(file_path, chunk_size=256 * 1024):
                yield chunk1
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )

            resp = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert isinstance(resp, StreamingResponse)
            assert resp.headers.get("X-StreamKeeper-Media-Source") == "origin-cut-through"

            # Chunk 1 must arrive immediately even though chunk 2 is still blocked on Telegram!
            it = resp.body_iterator
            got1 = await asyncio.wait_for(anext(it), timeout=1.0)
            assert got1 == chunk1
            assert not os.path.exists(store.cache_path_for(key))

            # Release chunk 2 and drain iterator -> cache_path finalizes and locks release cleanly.
            allow_chunk2.set()
            got2 = await asyncio.wait_for(anext(it), timeout=1.0)
            assert got2 == chunk2
            with pytest.raises(StopAsyncIteration):
                await anext(it)

            cache_path = store.cache_path_for(key)
            assert os.path.exists(cache_path)
            with open(cache_path, "rb") as fh:
                assert fh.read() == payload
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_hls_retries_before_headers_and_returns_502_on_failure():
    """Upstream errors before chunk 1 must retry and return HTTP 502 (never truncated 200)."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/cut-through-502/seg_00013.m4s"
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_ct_13",
                state="uploaded",
                size_bytes=4096,
                content_type="video/iso.segment",
                file_path_cache="/nonexistent/bot-api/documents/file_ct_13.m4s",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            calls = 0

            async def failing_stream(_file_path, chunk_size=256 * 1024):
                nonlocal calls
                calls += 1
                if False:
                    yield b""
                raise OSError("telegram reset before first chunk")

            store.client.stream_file = failing_stream

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )

            with pytest.raises(HTTPException) as exc:
                await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert exc.value.status_code == 502
            assert calls == 3
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
            assert not os.path.exists(store.cache_path_for(key))
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_hls_cleans_partial_and_locks_on_midstream_abort():
    """Closing a cut-through stream mid-way deletes .partial and releases all locks/guards."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/cut-through-abort/seg_00014.m4s"
            chunk = b"Z" * 16384
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_ct_14",
                state="uploaded",
                size_bytes=len(chunk) * 4,
                content_type="video/iso.segment",
                file_path_cache="/nonexistent/bot-api/documents/file_ct_14.m4s",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            async def hanging_stream(_file_path, chunk_size=256 * 1024):
                yield chunk
                await asyncio.Event().wait()

            store.client.stream_file = hanging_stream

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )

            resp = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert isinstance(resp, StreamingResponse)
            it = resp.body_iterator
            assert await anext(it) == chunk
            await it.aclose()

            cache_path = store.cache_path_for(key)
            assert not os.path.exists(cache_path)
            cache_dir = os.path.dirname(cache_path)
            if os.path.isdir(cache_dir):
                assert not any(name.endswith(".partial") for name in os.listdir(cache_dir))
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_joins_inflight_seek_warm_before_full_download_completes():
    """When warm_seek_cache starts downloading a cold segment first (holding _KeyLock),
    an arriving x-sk-progressive: 1 request MUST join its _InFlightSegment and stream
    chunk 1 immediately BEFORE chunk 2 finishes downloading from Telegram."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            prefix = "twitch/qoe/join-inflight"
            key = f"{prefix}/seg_00090.ts"
            chunk1 = b"A" * 131072
            chunk2 = b"B" * 131072
            payload = chunk1 + chunk2
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_join_90",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_join_90.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            chunk1_yielded = asyncio.Event()
            allow_chunk2 = asyncio.Event()
            stream_calls = 0

            async def staggered_stream(_file_path, chunk_size=131072):
                nonlocal stream_calls
                stream_calls += 1
                yield chunk1
                chunk1_yielded.set()
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream

            # 1. Simulate POST /seek-hint arriving 100ms BEFORE hls.js GET /media/.../seg_00090.ts
            await tm.warm_seek_cache(store, f"{prefix}/index.m3u8", settings, target_segment=90, window=0)
            await asyncio.wait_for(chunk1_yielded.wait(), timeout=2.0)
            # Wait until chunk1 has been flushed to .partial and registered on _InFlightSegment
            deadline = time.monotonic() + 2.0
            while (
                key not in tm._INFLIGHT_SEGMENTS
                or tm._INFLIGHT_SEGMENTS[key].bytes_written < len(chunk1)
            ) and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert key in tm._INFLIGHT_SEGMENTS
            assert tm._INFLIGHT_SEGMENTS[key].bytes_written == len(chunk1)

            # 2. Foreground progressive request arrives while warm_seek_cache still holds _KeyLock!
            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )
            resp = await asyncio.wait_for(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req),
                timeout=1.0,
            )
            assert isinstance(resp, StreamingResponse)
            assert resp.headers.get("X-StreamKeeper-Media-Source") == "origin-cut-through"

            # Chunk 1 must arrive immediately even though chunk 2 is still blocked on Telegram!
            it = resp.body_iterator
            got1 = await asyncio.wait_for(anext(it), timeout=1.0)
            assert got1 == chunk1
            assert not os.path.exists(store.cache_path_for(key))
            assert stream_calls == 1

            # 3. Release chunk 2 -> reader finishes, cache finalizes cleanly with 0 open-handle races
            allow_chunk2.set()
            got2 = await asyncio.wait_for(anext(it), timeout=1.0)
            assert got2 == chunk2
            with pytest.raises(StopAsyncIteration):
                await anext(it)

            # Let background seek task exit cleanly
            seek_task = tm._SEEK_WARM_TASKS.get(f"{prefix}:seek:90:hover")
            if seek_task:
                await asyncio.wait_for(seek_task, timeout=2.0)

            cache_path = store.cache_path_for(key)
            assert os.path.exists(cache_path)
            with open(cache_path, "rb") as fh:
                assert fh.read() == payload
            cache_dir = os.path.dirname(cache_path)
            assert not any(name.endswith(".partial") for name in os.listdir(cache_dir))
            assert stream_calls == 1
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
            assert key not in tm._INFLIGHT_SEGMENTS
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_foreground_cut_through_pauses_background_prefetch_and_lookahead_until_complete():
    """Active cold foreground cut-through segment gets 100% exclusive Telegram bandwidth:
    _prefetch_next and warm_ahead_cache pause until it completes."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            prefix = "twitch/qoe/fg-exclusive"
            c1 = b"1" * 16384
            c2 = b"2" * 16384
            payload = c1 + c2
            for idx in (50, 51, 52):
                await _seed_object(
                    storage_key=f"{prefix}/seg_{idx:05d}.ts",
                    file_id=f"tg_qoe_fg_{idx}",
                    state="uploaded",
                    size_bytes=len(payload),
                    content_type="video/mp2t",
                    file_path_cache=f"/nonexistent/bot-api/documents/file_fg_{idx}.ts",
                    file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
                )

            allow_seg50_end = asyncio.Event()
            streamed_paths: list[str] = []

            async def fake_stream(file_path, chunk_size=131072):
                streamed_paths.append(file_path)
                yield c1
                if "file_fg_50.ts" in file_path:
                    await allow_seg50_end.wait()
                yield c2

            store.client.stream_file = fake_stream

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )
            resp = await tm.serve_media_telegram(
                store, f"{prefix}/seg_00050.ts", "123", "sig", dl=0, p=1, request=req
            )
            assert isinstance(resp, StreamingResponse)
            it = resp.body_iterator
            assert await asyncio.wait_for(anext(it), timeout=1.0) == c1
            assert tm._foreground_media_inflight == 1

            # Trigger background lookahead AND prefetch while seg_00050 is mid-stream
            await tm.warm_ahead_cache(store, f"{prefix}/index.m3u8", settings, 51, window=1)
            await tm._prefetch_next(f"{prefix}/seg_00050.ts", 2, store, settings)
            await asyncio.sleep(0.08)

            # Zero competing Telegram downloads for seg_51 / seg_52 while seg_50 is still streaming!
            assert streamed_paths == ["/nonexistent/bot-api/documents/file_fg_50.ts"]

            # Complete seg_00050 -> foreground guard releases and seg_00051 immediately warms
            allow_seg50_end.set()
            assert await asyncio.wait_for(anext(it), timeout=1.0) == c2
            with pytest.raises(StopAsyncIteration):
                await anext(it)

            deadline = time.monotonic() + 2.0
            while not os.path.exists(store.cache_path_for(f"{prefix}/seg_00051.ts")) and time.monotonic() < deadline:
                await asyncio.sleep(0.02)
            assert os.path.exists(store.cache_path_for(f"{prefix}/seg_00051.ts"))
            await _settle_bg_tasks()
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_tg_obj_mem_cache_eliminates_duplicate_db_lookup_and_invalidates_on_delete(monkeypatch):
    """warm_seek_cache seeds _TG_OBJ_MEM_CACHE so serve_media_telegram skips redundant SQLite
    lookups on cold segments, and deleting the object invalidates its RAM entry immediately."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            prefix = "twitch/qoe/mem-meta"
            key = f"{prefix}/seg_00077.ts"
            payload = b"M" * 4096
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_mem_77",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_mem_77.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            async def fake_stream(_file_path, chunk_size=131072):
                yield payload

            store.client.stream_file = fake_stream

            # Seed metadata cache via warm_seek_cache
            await tm.warm_seek_cache(store, f"{prefix}/index.m3u8", settings, target_segment=77, window=0)
            task = tm._SEEK_WARM_TASKS.get(f"{prefix}:seek:77:hover")
            if task:
                await asyncio.wait_for(task, timeout=2.0)
            assert tm._get_cached_tg_obj(store, key) is not None

            # Remove cached disk file to force cold lookup, then assert ZERO session_scope calls
            os.remove(store.cache_path_for(key))
            db_calls = 0
            orig_scope = tm.session_scope

            def counting_scope():
                nonlocal db_calls
                db_calls += 1
                return orig_scope()

            monkeypatch.setattr(tm, "session_scope", counting_scope)

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )
            resp = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert isinstance(resp, StreamingResponse)
            # Segment metadata came from RAM: zero DB lookups to produce headers.
            assert db_calls == 0
            got = b"".join([chunk async for chunk in resp.body_iterator])
            assert got == payload
            # A-P2: prefetch of N+1/N+2 now spawns after the first chunk, so
            # its single next-key lookup may land during the drain. That is
            # the only DB call allowed; the segment lookup itself stays at 0.
            assert db_calls <= 1

            # Deleting cache entries must invalidate the RAM metadata snapshot
            await store._remove_cache_entries_batch([key])
            assert tm._get_cached_tg_obj(store, key) is None
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_sets_content_length_and_protects_inflight_writer_from_cancellation():
    """Cut-through streaming (both joined and direct) must emit Content-Length so downstream
    proxies/Edge Cache can detect truncation, and stale-task cancellation must NEVER cancel
    an active background _InFlightSegment writer that still has foreground readers."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            prefix = "twitch/qoe/protect-inflight"
            key = f"{prefix}/seg_00044.m4s"
            chunk1 = b"F" * 131072
            chunk2 = b"M" * 131072
            payload = chunk1 + chunk2
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_protect_44",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/iso.segment",
                file_path_cache="/nonexistent/bot-api/documents/file_protect_44.m4s",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            chunk1_yielded = asyncio.Event()
            allow_chunk2 = asyncio.Event()

            async def staggered_stream(_file_path, chunk_size=524288):
                # .m4s segments must use 512 KiB chunks to cut hls.js MP4Demuxer O(N^2) copies 4x
                assert chunk_size == tm._FMP4_STREAM_CHUNK_BYTES
                yield chunk1
                chunk1_yielded.set()
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream

            # Background warm_seek_cache starts downloading seg_00044.m4s
            await tm.warm_seek_cache(store, f"{prefix}/index.m3u8", settings, target_segment=44, window=0)
            await asyncio.wait_for(chunk1_yielded.wait(), timeout=2.0)
            deadline = time.monotonic() + 2.0
            while (
                key not in tm._INFLIGHT_SEGMENTS
                or tm._INFLIGHT_SEGMENTS[key].bytes_written < len(chunk1)
            ) and time.monotonic() < deadline:
                await asyncio.sleep(0.01)

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                }
            )
            resp = await asyncio.wait_for(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req),
                timeout=1.0,
            )
            assert isinstance(resp, StreamingResponse)
            assert resp.headers.get("Content-Length") == str(len(payload))

            it = resp.body_iterator
            assert await asyncio.wait_for(anext(it), timeout=1.0) == chunk1

            # Trigger BOTH distant same-prefix cancellation AND cross-prefix stale cancellation
            # while the foreground viewer is still reading seg_00044.m4s!
            tm._cancel_distant_same_prefix_tasks(prefix, 60)
            tm._cancel_stale_background_tasks("twitch/qoe/other-video")
            await asyncio.sleep(0.05)

            # Writer must STILL be alive and finish delivering chunk2 intact (no mid-stream truncation!)
            allow_chunk2.set()
            assert await asyncio.wait_for(anext(it), timeout=1.0) == chunk2
            with pytest.raises(StopAsyncIteration):
                await anext(it)

            cache_path = store.cache_path_for(key)
            deadline = time.monotonic() + 2.0
            while not os.path.exists(cache_path) and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert os.path.exists(cache_path)
            with open(cache_path, "rb") as fh:
                assert fh.read() == payload
            await _settle_bg_tasks()
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_raises_on_midstream_disconnect_instead_of_clean_eof():
    """If client disconnects mid-stream during cut-through, body generator MUST raise
    _ClientDisconnectedError instead of returning cleanly (which would emit a truncated 200 OK)."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            settings = _settings(tmpdir)
            store = TelegramStorage(settings)
            await store.ensure_bucket()

            key = "twitch/qoe/cut-through-disc/seg_00045.m4s"
            c1 = b"A" * 16384
            c2 = b"B" * 16384
            payload = c1 + c2
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_disc_45",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/iso.segment",
                file_path_cache="/nonexistent/bot-api/documents/file_disc_45.m4s",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            disconnected = False

            async def receive():
                if disconnected:
                    return {"type": "http.disconnect"}
                await asyncio.sleep(0.05)
                return {"type": "http.request", "body": b"", "more_body": False}

            req = Request(
                scope={
                    "type": "http",
                    "method": "GET",
                    "headers": [(b"x-sk-progressive", b"1")],
                    "query_string": b"",
                },
                receive=receive,
            )

            async def fake_is_disconnected():
                return disconnected

            req.is_disconnected = fake_is_disconnected  # type: ignore[method-assign]

            async def slow_stream(_file_path, chunk_size=524288):
                yield c1
                await asyncio.sleep(0.3)
                yield c2

            store.client.stream_file = slow_stream

            resp = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            assert isinstance(resp, StreamingResponse)
            assert resp.headers.get("Content-Length") == str(len(payload))
            it = resp.body_iterator
            assert await anext(it) == c1
            disconnected = True
            with pytest.raises(tm._ClientDisconnectedError):
                await anext(it)
            assert not os.path.exists(store.cache_path_for(key))
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
    finally:
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_cut_through_direct_download_is_joinable_by_second_progressive_request():
    """Finding 3: a second progressive request for the SAME cold key must JOIN the
    first request's in-flight direct download (tail-read .partial) instead of
    blocking on _KeyLock for the full segment. Only ONE Telegram stream happens."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    it1 = it2 = None
    allow_chunk2 = asyncio.Event()
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()

            key = "twitch/qoe/join-direct/seg_00031.ts"
            chunk1 = b"A" * 131072
            chunk2 = b"B" * 131072
            payload = chunk1 + chunk2
            await _seed_object(
                storage_key=key,
                file_id="tg_qoe_join_direct_31",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_join_direct_31.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            stream_calls = 0

            async def staggered_stream(_file_path, chunk_size=131072):
                nonlocal stream_calls
                stream_calls += 1
                yield chunk1
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream

            def _prog_req():
                return Request(
                    scope={
                        "type": "http",
                        "method": "GET",
                        "headers": [(b"x-sk-progressive", b"1")],
                        "query_string": b"",
                    }
                )

            resp1 = await tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=_prog_req())
            assert isinstance(resp1, StreamingResponse)
            it1 = resp1.body_iterator
            got1_first = await asyncio.wait_for(anext(it1), timeout=2.0)
            assert got1_first == chunk1

            deadline = time.monotonic() + 2.0
            while (
                key not in tm._INFLIGHT_SEGMENTS
                or tm._INFLIGHT_SEGMENTS[key].bytes_written < len(chunk1)
            ) and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert key in tm._INFLIGHT_SEGMENTS
            assert tm._INFLIGHT_SEGMENTS[key].first_chunk_ready.is_set()

            resp2 = await asyncio.wait_for(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=_prog_req()),
                timeout=2.0,
            )
            assert isinstance(resp2, StreamingResponse)
            it2 = resp2.body_iterator
            got2_first = await asyncio.wait_for(anext(it2), timeout=2.0)
            assert got2_first == chunk1
            assert stream_calls == 1, "second progressive request must JOIN, not re-download"

            allow_chunk2.set()

            async def _drain(it):
                return b"".join([ch async for ch in it])

            rest1, rest2 = await asyncio.gather(_drain(it1), _drain(it2))
            assert got1_first + rest1 == payload
            assert got2_first + rest2 == payload

            deadline = time.monotonic() + 2.0
            while not os.path.exists(store.cache_path_for(key)) and time.monotonic() < deadline:
                await asyncio.sleep(0.01)
            assert os.path.exists(store.cache_path_for(key))
            with open(store.cache_path_for(key), "rb") as fh:
                assert fh.read() == payload
            assert stream_calls == 1
            assert tm._foreground_media_inflight == 0
            assert tm._key_lock_waiter_count(key) == 0
            assert key not in tm._INFLIGHT_SEGMENTS
    finally:
        allow_chunk2.set()
        for it in (it1, it2):
            if it is not None:
                try:
                    await it.aclose()
                except Exception:
                    pass
        await _settle_bg_tasks()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)

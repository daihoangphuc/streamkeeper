"""Regression tests for the playback/export optimization batch (A-P1/P2/P8/P9/P10, A-R2/R5/R7).

- A-P1: cold HLS segment + ``Range: bytes=0-`` cut-through streams with 200;
  every other Range form keeps materialize-then-206.
- A-P2: N+1/N+2 prefetch spawns right after the first cut-through chunk.
- A-P8: rewritten+gzipped VOD manifest LRU keyed by the exact grant
  (key/exp/sig/r/m) + body fingerprint; live manifests never cached.
- A-P9: private Cache-Control bounded by exp for MP4 stream + export download.
- A-P10: R2-mirrored check runs in the background warm task, not awaited by
  playback/seek-hint responses.
- A-R2: session-opened event wakes the recorder claim loop (same process).
- A-R5: export botapi playlist probes one segment before resolving the rest
  and cancels outstanding resolves at the first non-local segment.
- A-R7: export disk requirement is ~2.2x source + 512 MiB.
"""

import asyncio
import gzip
import os
import re
import tempfile
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import Request
from fastapi.responses import FileResponse, StreamingResponse

from apps.api import export_engine
from apps.api.routers import _telegram_media as tm
from apps.api.routers import recordings
from apps.worker import queue as worker_queue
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


async def _settle() -> None:
    await asyncio.sleep(0.05)
    current = asyncio.current_task()
    tasks = [
        t
        for t in list(tm._PREFETCH_TASKS) + list(tm._DB_PERSIST_TASKS)
        if t is not current and not t.done()
    ]
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    tm._INFLIGHT_SEGMENTS.clear()
    tm.invalidate_tg_obj_mem_cache()
    await engine.dispose()


def _request(headers: list[tuple[bytes, bytes]]) -> Request:
    return Request(
        scope={"type": "http", "method": "GET", "headers": headers, "query_string": b""}
    )


# --- A-P1 / A-P2 ------------------------------------------------------------


@pytest.mark.parametrize(
    ("header", "expected"),
    [
        ("bytes=0-", True),
        ("bytes=0- ", True),
        ("Bytes=0-", True),
        ("bytes=0-999", False),
        ("bytes=0-0", False),
        ("bytes=100-", False),
        ("bytes=-500", False),
        ("bytes=0-1,5-9", False),
        ("", False),
    ],
)
def test_open_ended_zero_range_detection(header, expected):
    assert tm._is_open_ended_zero_range(header) is expected


@pytest.mark.asyncio
async def test_range_zero_cold_segment_cut_through_and_prefetch_after_first_chunk(monkeypatch):
    """A-P1+A-P2: Range bytes=0- streams chunk 1 before the download finishes
    (200, no Content-Range) and prefetch spawns immediately, exactly once."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    prefetch_calls: list[str] = []
    monkeypatch.setattr(
        tm,
        "_spawn_prefetch_next",
        lambda key, store, settings, seg_range=None: prefetch_calls.append(key),
    )
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()
            key = "twitch/perf/range-zero/seg_00007.ts"
            chunk1, chunk2 = b"A" * 16384, b"B" * 16384
            payload = chunk1 + chunk2
            await _seed_object(
                storage_key=key,
                file_id="tg_perf_range_zero",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_rz.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )
            allow_chunk2 = asyncio.Event()

            async def staggered_stream(_file_path, chunk_size=256 * 1024):
                yield chunk1
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream
            req = _request([(b"range", b"bytes=0-")])
            resp = await tm.serve_media_telegram(
                store, key, "123", "sig", dl=0, p=1, request=req
            )
            assert isinstance(resp, StreamingResponse)
            assert resp.status_code == 200
            assert "content-range" not in resp.headers
            it = resp.body_iterator
            assert await asyncio.wait_for(anext(it), timeout=1.0) == chunk1
            # Prefetch already spawned while chunk 2 is still blocked upstream.
            assert prefetch_calls == [key]
            assert not os.path.exists(store.cache_path_for(key))

            allow_chunk2.set()
            assert await asyncio.wait_for(anext(it), timeout=1.0) == chunk2
            with pytest.raises(StopAsyncIteration):
                await anext(it)
            assert prefetch_calls == [key]  # still exactly once after completion
            with open(store.cache_path_for(key), "rb") as fh:
                assert fh.read() == payload
    finally:
        await _settle()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_range_offset_cold_segment_still_materializes_before_response():
    """A-P1 guardrail: bytes=100- must NOT cut through; the full segment is
    materialized first and served as a FileResponse (206 handled by Starlette)."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()
            key = "twitch/perf/range-offset/seg_00008.ts"
            chunk1, chunk2 = b"A" * 16384, b"B" * 16384
            await _seed_object(
                storage_key=key,
                file_id="tg_perf_range_offset",
                state="uploaded",
                size_bytes=len(chunk1) + len(chunk2),
                content_type="video/mp2t",
                file_path_cache="/nonexistent/bot-api/documents/file_ro.ts",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )
            allow_chunk2 = asyncio.Event()

            async def staggered_stream(_file_path, chunk_size=256 * 1024):
                yield chunk1
                await allow_chunk2.wait()
                yield chunk2

            store.client.stream_file = staggered_stream
            req = _request([(b"range", b"bytes=100-")])
            task = asyncio.create_task(
                tm.serve_media_telegram(store, key, "123", "sig", dl=0, p=1, request=req)
            )
            await asyncio.sleep(0.1)
            assert not task.done()  # still materializing; no early response
            allow_chunk2.set()
            resp = await asyncio.wait_for(task, timeout=2.0)
            assert isinstance(resp, FileResponse)
    finally:
        await _settle()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


# --- A-P8 -------------------------------------------------------------------


def _vod_body(n_segments: int = 60) -> str:
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:8"]
    for i in range(n_segments):
        lines.append("#EXTINF:8.000,")
        lines.append(f"seg_{i:05d}.ts")
    lines.append("#EXT-X-ENDLIST")
    return "\n".join(lines) + "\n"


@pytest.fixture
def _clear_manifest_cache():
    tm._REWRITTEN_MANIFEST_CACHE.clear()
    tm._REWRITTEN_MANIFEST_CACHE_BYTES = 0
    yield
    tm._REWRITTEN_MANIFEST_CACHE.clear()
    tm._REWRITTEN_MANIFEST_CACHE_BYTES = 0


@pytest.mark.asyncio
async def test_manifest_rewrite_cache_keyed_by_grant_and_body(monkeypatch, _clear_manifest_cache):
    body = _vod_body()
    state = {"body": body}

    async def fake_load(_store, _key, _settings):
        return state["body"]

    monkeypatch.setattr(tm, "_load_clean_manifest_body", fake_load)
    gzip_calls = 0
    real_compress = gzip.compress

    def counting_compress(data, compresslevel=9, **kwargs):
        nonlocal gzip_calls
        gzip_calls += 1
        return real_compress(data, compresslevel=compresslevel, **kwargs)

    monkeypatch.setattr(tm.gzip, "compress", counting_compress)

    store = SimpleNamespace(prefix_of=lambda k: k.rsplit("/", 1)[0], settings=None)
    key = "twitch/perf/manifest/index.m3u8"
    exp = str(int(time.time()) + 3600)
    req = _request([(b"accept-encoding", b"gzip")])

    first = await tm.serve_media_telegram(store, key, exp, "sigAAA", dl=0, p=1, request=req)
    assert first.headers.get("Content-Encoding") == "gzip"
    assert b"sig=sigAAA" in gzip.decompress(first.body)
    assert gzip_calls == 1

    # Identical grant + body: served from cache, no second rewrite/gzip.
    second = await tm.serve_media_telegram(store, key, exp, "sigAAA", dl=0, p=1, request=req)
    assert second.body == first.body
    assert gzip_calls == 1

    # Different sig: must miss and embed only the new grant (no cross-grant leak).
    third = await tm.serve_media_telegram(store, key, exp, "sigBBB", dl=0, p=1, request=req)
    assert gzip_calls == 2
    assert b"sig=sigBBB" in gzip.decompress(third.body)
    assert b"sigAAA" not in gzip.decompress(third.body)

    # Different exp bucket: miss.
    exp2 = str(int(time.time()) + 7200)
    await tm.serve_media_telegram(store, key, exp2, "sigAAA", dl=0, p=1, request=req)
    assert gzip_calls == 3

    # Changed body (same grant): fingerprint forces a miss.
    state["body"] = _vod_body(61)
    changed = await tm.serve_media_telegram(store, key, exp, "sigAAA", dl=0, p=1, request=req)
    assert gzip_calls == 4
    assert b"seg_00060.ts" in gzip.decompress(changed.body)

    # Expired exp: never cached, never served from cache.
    expired = str(int(time.time()) - 10)
    await tm.serve_media_telegram(store, key, expired, "sigAAA", dl=0, p=1, request=req)
    await tm.serve_media_telegram(store, key, expired, "sigAAA", dl=0, p=1, request=req)
    assert gzip_calls == 6

    # Live manifest (no ENDLIST, session still recording): never cached.
    state["body"] = _vod_body().replace("#EXT-X-ENDLIST\n", "")

    async def still_recording(_key):
        return True

    monkeypatch.setattr(tm, "_session_still_recording", still_recording)
    await tm.serve_media_telegram(store, key, exp, "sigAAA", dl=0, p=1, request=req)
    await tm.serve_media_telegram(store, key, exp, "sigAAA", dl=0, p=1, request=req)
    assert gzip_calls == 8


def test_manifest_cache_bounds(_clear_manifest_cache):
    exp = int(time.time()) + 3600
    for i in range(tm._REWRITTEN_MANIFEST_CACHE_MAX_ENTRIES + 10):
        cache_key = (f"k{i}", str(exp), "sig", "", "", b"fp", True)
        tm._rewritten_manifest_cache_put(cache_key, b"x" * 1024, True, exp)
    assert len(tm._REWRITTEN_MANIFEST_CACHE) <= tm._REWRITTEN_MANIFEST_CACHE_MAX_ENTRIES
    assert tm._REWRITTEN_MANIFEST_CACHE_BYTES <= tm._REWRITTEN_MANIFEST_CACHE_MAX_BYTES
    # Oversized single payloads are refused.
    big_key = ("big", str(exp), "sig", "", "", b"fp", True)
    tm._rewritten_manifest_cache_put(
        big_key, b"x" * (tm._REWRITTEN_MANIFEST_CACHE_MAX_ENTRY_BYTES + 1), True, exp
    )
    assert tm._rewritten_manifest_cache_get(big_key) is None


# --- A-P9 -------------------------------------------------------------------


def _max_age(cache_control: str) -> int:
    match = re.search(r"max-age=(\d+)", cache_control)
    assert match, cache_control
    return int(match.group(1))


def test_mp4_cache_control_headers():
    exp_far = str(int(time.time()) + 7200)
    mp4 = tm._build_media_headers("twitch/perf/movie.mp4", 0, "local-cache", exp_far)
    assert mp4["Cache-Control"].startswith("private,")
    assert _max_age(mp4["Cache-Control"]) == 3600
    assert "immutable" not in mp4["Cache-Control"]

    exp_soon = str(int(time.time()) + 600)
    mp4_soon = tm._build_media_headers("twitch/perf/movie.mp4", 0, "local-cache", exp_soon)
    assert 598 <= _max_age(mp4_soon["Cache-Control"]) <= 600

    # HLS segment / init keep the long immutable lifetime.
    seg = tm._build_media_headers("twitch/perf/seg_00001.ts", 0, "local-cache", exp_far)
    assert "immutable" in seg["Cache-Control"]
    init = tm._build_media_headers("twitch/perf/init.mp4", 0, "local-cache", exp_far)
    assert "immutable" in init["Cache-Control"]


@pytest.mark.asyncio
async def test_mp4_stream_response_cache_control():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            store = TelegramStorage(_settings(tmpdir))
            await store.ensure_bucket()
            key = "twitch/perf/movie.mp4"
            payload = b"M" * 8192
            await _seed_object(
                storage_key=key,
                file_id="tg_perf_movie",
                state="uploaded",
                size_bytes=len(payload),
                content_type="video/mp4",
                file_path_cache="/nonexistent/bot-api/documents/file_movie.mp4",
                file_path_expires_at=datetime.now(timezone.utc) + timedelta(hours=1),
            )

            async def stream(_file_path, chunk_size=256 * 1024):
                yield payload

            store.client.stream_file = stream
            exp = str(int(time.time()) + 7200)
            resp = await tm.serve_media_telegram(
                store, key, exp, "sig", dl=0, p=0, request=_request([])
            )
            cache_control = resp.headers.get("Cache-Control", "")
            assert cache_control.startswith("private,")
            assert _max_age(cache_control) == 3600
            assert "immutable" not in cache_control
            assert "public" not in cache_control
            body = b"".join([chunk async for chunk in resp.body_iterator])
            assert body == payload
    finally:
        await _settle()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_export_download_cache_control_bounded_by_exp(tmp_path, monkeypatch):
    out_file = tmp_path / "recording.mp4"
    out_file.write_bytes(b"mp4-bytes")
    recording_id = uuid4()
    job = SimpleNamespace(
        state="done",
        recording_id=recording_id,
        remote_r2_key=None,
        file_path=str(out_file),
    )
    monkeypatch.setattr(recordings, "_export_verify", lambda *_a: True)
    monkeypatch.setattr(recordings, "export_jobs", SimpleNamespace(get=lambda _id: job))

    exp_soon = str(int(time.time()) + 600)
    resp = await recordings.export_download(
        recording_id, job_id="job-1", exp=exp_soon, sig="sig"
    )
    cache_control = resp.headers.get("Cache-Control", "")
    assert cache_control.startswith("private,")
    assert 598 <= _max_age(cache_control) <= 600
    assert "public" not in cache_control

    exp_far = str(int(time.time()) + 7200)
    resp = await recordings.export_download(
        recording_id, job_id="job-1", exp=exp_far, sig="sig"
    )
    assert _max_age(resp.headers.get("Cache-Control", "")) == 3600


# --- A-P10 ------------------------------------------------------------------


@pytest.mark.asyncio
async def test_warm_unless_r2_mirrored_skips_or_warms(monkeypatch):
    warmed: list[bool] = []

    async def warm():
        warmed.append(True)

    async def mirrored_true(*_args):
        return True

    monkeypatch.setattr(tm, "segment_window_r2_mirrored", mirrored_true)
    await recordings._warm_unless_r2_mirrored(object(), "k/index.m3u8", 0, 6, lambda: warm())
    assert warmed == []

    async def mirrored_false(*_args):
        return False

    monkeypatch.setattr(tm, "segment_window_r2_mirrored", mirrored_false)
    await recordings._warm_unless_r2_mirrored(object(), "k/index.m3u8", 0, 6, lambda: warm())
    assert warmed == [True]


@pytest.mark.asyncio
async def test_warm_unless_r2_mirrored_latest_wins(monkeypatch):
    """A slow wrapper from an earlier seek must not start (and thereby cancel
    the newer target's warm) after a newer wrapper for the same key ran."""
    warmed: list[str] = []
    release_first = asyncio.Event()
    calls = 0

    async def mirrored(*_args):
        nonlocal calls
        calls += 1
        if calls == 1:
            await release_first.wait()
        return False

    monkeypatch.setattr(tm, "segment_window_r2_mirrored", mirrored)

    async def warm_old():
        warmed.append("old")

    async def warm_new():
        warmed.append("new")

    old_task = asyncio.create_task(
        recordings._warm_unless_r2_mirrored(
            object(), "k/latest/index.m3u8", 10, 3, lambda: warm_old()
        )
    )
    await asyncio.sleep(0.02)
    await recordings._warm_unless_r2_mirrored(
        object(), "k/latest/index.m3u8", 50, 3, lambda: warm_new()
    )
    release_first.set()
    await old_task
    assert warmed == ["new"]


@pytest.mark.asyncio
async def test_seek_hint_202_not_gated_on_r2_query(monkeypatch):
    row = SimpleNamespace(format="hls", storage_key="twitch/perf/seek/index.m3u8",
                          start_seg_idx=None, end_seg_idx=None)
    storage = SimpleNamespace(cache_dir="/tmp", settings=SimpleNamespace())

    async def owned(*_args, **_kwargs):
        return row

    monkeypatch.setattr(recordings, "_owned_recording", owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "ensure_not_suspended", lambda *_a: None)

    release = asyncio.Event()
    warmed: list[int] = []

    async def slow_mirrored(*_args):
        await release.wait()
        return False

    async def fake_warm_seek(_storage, _key, _settings, segment, window=3):
        warmed.append(segment)

    monkeypatch.setattr(tm, "segment_window_r2_mirrored", slow_mirrored)
    monkeypatch.setattr(tm, "warm_seek_cache", fake_warm_seek)

    request = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    resp = await asyncio.wait_for(
        recordings.seek_hint(
            uuid4(), request, segment=42, time_seconds=None,
            hover=False, ahead=False, session=None, user=None,
        ),
        timeout=1.0,
    )
    assert resp.status_code == 202
    assert warmed == []  # R2 check still blocked in background; 202 already sent
    release.set()
    await asyncio.sleep(0.05)
    assert warmed == [42]


@pytest.mark.asyncio
async def test_playback_response_not_gated_on_r2_query(monkeypatch):
    row = SimpleNamespace(format="hls", storage_key="twitch/perf/play/index.m3u8",
                          start_seg_idx=None, end_seg_idx=None)

    async def presign_prefix(_key, seg_range=None):
        return "/media/twitch/perf/play/index.m3u8?exp=1&sig=x&p=1"

    storage = SimpleNamespace(
        cache_dir="/tmp",
        settings=SimpleNamespace(),
        presign_prefix=presign_prefix,
        prefix_of=lambda k: k.rsplit("/", 1)[0],
    )

    async def owned(*_args, **_kwargs):
        return row

    monkeypatch.setattr(recordings, "_owned_recording", owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "ensure_not_suspended", lambda *_a: None)

    release = asyncio.Event()
    warmed: list[int] = []

    async def slow_mirrored(*_args):
        await release.wait()
        return True  # mirrored: warm must be skipped entirely

    async def fake_warm_playback(_storage, _key, _settings, max_segments=None):
        warmed.append(max_segments)

    monkeypatch.setattr(tm, "segment_window_r2_mirrored", slow_mirrored)
    monkeypatch.setattr(tm, "warm_playback_cache", fake_warm_playback)

    request = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    result = await asyncio.wait_for(
        recordings.playback_recording(
            uuid4(), request, prefetch=False, start_seconds=None,
            session=None, user=None,
        ),
        timeout=1.0,
    )
    assert result["format"] == "hls"
    assert "index.m3u8" in result["url"]
    release.set()
    await asyncio.sleep(0.05)
    assert warmed == []


# --- A-R2 -------------------------------------------------------------------


@pytest.mark.asyncio
async def test_session_opened_event_wakes_claim_waiter():
    # Drain any stale notification from an earlier test on this loop.
    await worker_queue.wait_session_opened_or_timeout(0)

    waiter = asyncio.create_task(worker_queue.wait_session_opened_or_timeout(8.0))
    await asyncio.sleep(0.02)
    started = time.monotonic()
    worker_queue.notify_session_opened()
    assert await asyncio.wait_for(waiter, timeout=0.5) is True
    assert time.monotonic() - started < 0.5

    # Notification before the wait is not lost, and is consumed exactly once.
    worker_queue.notify_session_opened()
    assert await worker_queue.wait_session_opened_or_timeout(8.0) is True
    assert await worker_queue.wait_session_opened_or_timeout(0.05) is False


# --- A-R5 / A-R7 ------------------------------------------------------------


def test_export_disk_needed_bytes():
    mib = 1024 * 1024
    assert export_engine.export_disk_needed_bytes(None) == 512 * mib
    assert export_engine.export_disk_needed_bytes(0) == 512 * mib
    assert export_engine.export_disk_needed_bytes(1000 * mib) == 2200 * mib + 512 * mib
    # A disk that satisfied the old 1.5x rule but not the real ~2.2x peak.
    free = 2000 * mib + 512 * mib
    assert free >= int(1000 * mib * 1.5) + 512 * mib
    assert export_engine.export_disk_needed_bytes(1000 * mib) > free


async def _seed_export_segments(prefix: str, count: int) -> None:
    for i in range(1, count + 1):
        await _seed_object(
            storage_key=f"{prefix}/seg_{i:05d}.ts",
            file_id=f"tg_export_{prefix}_{i}",
            state="uploaded",
            size_bytes=1024,
            content_type="video/mp2t",
        )


def _export_storage():
    return SimpleNamespace(
        prefix_of=lambda k: k.rsplit("/", 1)[0],
        client=object(),
    )


@pytest.mark.asyncio
async def test_botapi_export_probe_avoids_resolving_all_segments(tmp_path, monkeypatch):
    """Public Bot API: first probe is non-local -> exactly one resolve."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        prefix = "twitch/perf/export-probe"
        await _seed_export_segments(prefix, 5)
        body = "#EXTM3U\n" + "".join(
            f"#EXTINF:8.0,\nseg_{i:05d}.ts\n" for i in range(1, 6)
        ) + "#EXT-X-ENDLIST\n"

        async def fake_load(*_args):
            return body

        monkeypatch.setattr(tm, "_load_clean_manifest_body", fake_load)
        resolve_calls: list[str] = []

        async def fake_resolve(obj, _client, _settings, force_refresh=False):
            resolve_calls.append(obj.storage_key)
            return "documents/file_1.ts"  # remote path, not on local volume

        monkeypatch.setattr(tm, "get_or_refresh_file_path", fake_resolve)
        settings = SimpleNamespace(export_prewarm_concurrency=2)
        result = await export_engine.write_botapi_export_playlist(
            _export_storage(), f"{prefix}/index.m3u8", str(tmp_path), settings
        )
        assert result is None
        assert resolve_calls == [f"{prefix}/seg_00001.ts"]
    finally:
        await _settle()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_botapi_export_cancels_resolves_at_first_non_local(tmp_path, monkeypatch):
    """Probe local, second segment non-local: outstanding resolves cancelled,
    queued segments never resolved."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        prefix = "twitch/perf/export-cancel"
        await _seed_export_segments(prefix, 5)
        local_file = tmp_path / "seg1.ts"
        local_file.write_bytes(b"segment")
        body = "#EXTM3U\n" + "".join(
            f"#EXTINF:8.0,\nseg_{i:05d}.ts\n" for i in range(1, 6)
        ) + "#EXT-X-ENDLIST\n"

        async def fake_load(*_args):
            return body

        monkeypatch.setattr(tm, "_load_clean_manifest_body", fake_load)
        resolve_calls: list[str] = []
        cancelled: list[str] = []

        async def fake_resolve(obj, _client, _settings, force_refresh=False):
            resolve_calls.append(obj.storage_key)
            if obj.storage_key.endswith("seg_00001.ts"):
                return str(local_file)
            if obj.storage_key.endswith("seg_00002.ts"):
                await asyncio.sleep(0.02)
                return "documents/file_2.ts"
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.append(obj.storage_key)
                raise
            return str(local_file)

        monkeypatch.setattr(tm, "get_or_refresh_file_path", fake_resolve)
        settings = SimpleNamespace(export_prewarm_concurrency=2)
        result = await asyncio.wait_for(
            export_engine.write_botapi_export_playlist(
                _export_storage(), f"{prefix}/index.m3u8", str(tmp_path), settings
            ),
            timeout=2.0,
        )
        assert result is None
        assert cancelled, "in-flight resolve should have been cancelled"
        # Bounded by probe + concurrency + at most one slot-release race,
        # never the full 5-segment resolve the old gather paid for.
        assert len(resolve_calls) <= 4
    finally:
        await _settle()
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.drop_all)

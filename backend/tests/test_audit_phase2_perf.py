"""Audit phase 2 (perf/RAM budget) regression tests.

Covers the 2 vCPU / 1 GiB backend budget: compose caps, SQLite pool/cache,
export re-encode threading, SSE subscriber caps, single-pass upload-segment
streaming, tg_cache eviction accounting, HTTP pool sizes, edge claim-poll.
"""
from __future__ import annotations

import os
import time
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[2]


def _read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


# ---------------------------------------------------------------- settings
def test_settings_phase2_defaults():
    from packages.core.settings import Settings

    fields = Settings.model_fields
    assert fields["db_pool_size"].default == 3
    assert fields["db_max_overflow"].default == 2
    assert fields["sqlite_cache_size_kb"].default == 4096
    assert fields["sqlite_mmap_size_mb"].default == 32
    assert fields["export_prewarm_concurrency"].default == 2
    assert fields["recorder_ffmpeg_max_concurrent_sessions"].default == 4
    assert fields["poller_check_live_timeout_seconds"].default == 30
    assert fields["sse_max_subscribers_total"].default == 64
    assert fields["sse_max_subscribers_per_user"].default == 3
    # Idle SSE poll stays 10s: it is what emits went_live notifications.
    assert fields["sse_idle_interval_seconds"].default == 10.0


# ------------------------------------------------------------------- export
def test_export_reencode_single_thread_superfast_and_scale_cap():
    from apps.api.export_engine import (
        EXPORT_REENCODE_SCALE_FILTER,
        export_ffmpeg_args,
        export_reencode_args,
    )

    argv = export_reencode_args("dummy.m3u8", "out.mp4")
    assert argv[argv.index("-preset") + 1] == "superfast"
    # Both decoder (input) and encoder (output) threading are capped at 1.
    thread_values = [argv[i + 1] for i, a in enumerate(argv) if a == "-threads"]
    assert thread_values == ["1", "1"]
    assert argv[argv.index("-vf") + 1] == EXPORT_REENCODE_SCALE_FILTER
    assert "1920" in EXPORT_REENCODE_SCALE_FILTER
    assert "force_divisible_by=2" in EXPORT_REENCODE_SCALE_FILTER

    hw_argv = export_reencode_args("dummy.m3u8", "out.mp4", hw_encoder="h264_nvenc")
    assert hw_argv[hw_argv.index("-vf") + 1] == EXPORT_REENCODE_SCALE_FILTER

    # Stream-copy path is unchanged (no scale filter, already 1 thread).
    copy_argv = export_ffmpeg_args("dummy.m3u8", "out.mp4")
    assert "-vf" not in copy_argv
    assert copy_argv[copy_argv.index("-threads") + 1] == "1"


# ---------------------------------------------------------------------- SSE
async def test_sse_subscriber_caps_per_user_and_total(monkeypatch):
    from apps.api import sse_broadcaster as sb

    monkeypatch.setattr(
        sb,
        "get_settings",
        lambda: SimpleNamespace(
            sse_max_subscribers_total=4, sse_max_subscribers_per_user=2
        ),
    )
    broadcaster = sb.SSEBroadcaster()
    user_a, user_b, user_c = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    queues = []
    try:
        queues.append(broadcaster.subscribe(user_a))
        queues.append(broadcaster.subscribe(user_a))
        with pytest.raises(sb.SSESubscriberLimitError) as per_user:
            broadcaster.subscribe(user_a)
        assert per_user.value.scope == "per_user"

        queues.append(broadcaster.subscribe(user_b))
        queues.append(broadcaster.subscribe(user_b))
        with pytest.raises(sb.SSESubscriberLimitError) as total:
            broadcaster.subscribe(user_c)
        assert total.value.scope == "total"

        # Freeing a slot lets a new stream in; existing streams untouched.
        broadcaster.unsubscribe(queues.pop())
        queues.append(broadcaster.subscribe(user_c))
        assert broadcaster.subscriber_count == 4
    finally:
        await broadcaster.shutdown()


async def test_sse_subscriber_caps_disabled_with_zero(monkeypatch):
    from apps.api import sse_broadcaster as sb

    monkeypatch.setattr(
        sb,
        "get_settings",
        lambda: SimpleNamespace(
            sse_max_subscribers_total=0, sse_max_subscribers_per_user=0
        ),
    )
    broadcaster = sb.SSEBroadcaster()
    user = uuid.uuid4()
    try:
        for _ in range(10):
            broadcaster.subscribe(user)
        assert broadcaster.subscriber_count == 10
    finally:
        await broadcaster.shutdown()


# ------------------------------------------------------------- tg_cache LRU
def test_cache_accounting_total_bytes_is_consistent(tmp_path):
    from packages.storage import cache_accounting

    cache_accounting.reset_for_tests()
    try:
        f1 = tmp_path / "seg_00001.ts"
        f2 = tmp_path / "seg_00002.ts"
        f1.write_bytes(b"x" * 1000)
        f2.write_bytes(b"y" * 2000)
        cache_accounting.register(str(f1))
        cache_accounting.register(str(f2))
        assert cache_accounting.total_bytes() == 3000
        cache_accounting.unregister(str(f1))
        assert cache_accounting.total_bytes() == 2000
        # Re-registering a rewritten file adjusts instead of double-counting.
        f2.write_bytes(b"y" * 500)
        cache_accounting.register(str(f2))
        assert cache_accounting.total_bytes() == 500
    finally:
        cache_accounting.reset_for_tests()


def test_evict_cache_sync_uses_running_total_and_evicts_oldest(tmp_path):
    from apps.api.routers import _telegram_media as tm
    from packages.storage import cache_accounting

    cache_accounting.reset_for_tests()
    tm._ACTIVE_VIEWER_AT.clear()
    try:
        prefix_dir = tmp_path / "rec1"
        prefix_dir.mkdir()
        paths = []
        for idx in range(5):
            path = prefix_dir / f"seg_{idx:05d}.ts"
            path.write_bytes(b"x" * 1000)
            stamp = time.time() - (100 - idx)
            os.utime(path, (stamp, stamp))
            paths.append(path)
        cache_accounting.scan_baseline(str(tmp_path))
        assert cache_accounting.total_bytes() == 5000

        # Limit 2500 bytes -> evict oldest until <= 80% (2000 bytes).
        tm._evict_cache_sync(str(tmp_path), 2500 / (1024**3))
        assert cache_accounting.total_bytes() <= 2000
        assert not paths[0].exists()
        assert paths[-1].exists()
        remaining = sum(p.stat().st_size for p in paths if p.exists())
        assert remaining == cache_accounting.total_bytes()
    finally:
        cache_accounting.reset_for_tests()
        tm._ACTIVE_VIEWER_AT.clear()


def test_active_viewer_prune_expired_and_cap(monkeypatch):
    from apps.api.routers import _telegram_media as tm

    tm._ACTIVE_VIEWER_AT.clear()
    try:
        now = time.monotonic()
        tm._ACTIVE_VIEWER_AT["old"] = now - tm._ACTIVE_VIEWER_TTL_SECONDS - 5
        tm._ACTIVE_VIEWER_AT["fresh"] = now
        tm._prune_active_viewers(now)
        assert "old" not in tm._ACTIVE_VIEWER_AT
        assert "fresh" in tm._ACTIVE_VIEWER_AT

        monkeypatch.setattr(tm, "_ACTIVE_VIEWER_AT_MAX", 3)
        for idx in range(6):
            tm._note_viewer_activity(f"prefix-{idx}")
        assert len(tm._ACTIVE_VIEWER_AT) <= 3
    finally:
        tm._ACTIVE_VIEWER_AT.clear()


# ------------------------------------------------------------ upload ingress
async def test_upload_ingress_semaphore_is_upload_concurrency_plus_one(monkeypatch):
    from apps.api.routers import nodes

    monkeypatch.setattr(
        nodes, "get_settings", lambda: SimpleNamespace(telegram_upload_concurrency=4)
    )
    nodes._UPLOAD_INGRESS_SEMS.clear()
    sem = nodes._get_upload_ingress_semaphore()
    assert sem._value == 5  # was 8; Telegram upload concurrency is 4
    nodes._UPLOAD_INGRESS_SEMS.clear()


class _FakeRequest:
    def __init__(self, body: bytes, content_type: str = "multipart/form-data; boundary=BOUNDARY",
                 chunk: int = 13):
        self.headers = {"content-type": content_type}
        self._body = body
        self._chunk = chunk

    async def stream(self):
        for i in range(0, len(self._body), self._chunk):
            yield self._body[i : i + self._chunk]


def _multipart_body(file_bytes: bytes, *, file_first: bool = False) -> bytes:
    sid = (
        b'--BOUNDARY\r\nContent-Disposition: form-data; name="session_id"\r\n\r\n'
        b"11111111-2222-3333-4444-555555555555\r\n"
    )
    fn = (
        b'--BOUNDARY\r\nContent-Disposition: form-data; name="filename"\r\n\r\n'
        b"seg_00001.ts\r\n"
    )
    file_part = (
        b'--BOUNDARY\r\nContent-Disposition: form-data; name="file"; '
        b'filename="seg_00001.ts"\r\nContent-Type: video/mp2t\r\n\r\n'
        + file_bytes
        + b"\r\n"
    )
    end = b"--BOUNDARY--\r\n"
    return file_part + sid + fn + end if file_first else sid + fn + file_part + end


async def test_stream_multipart_upload_single_tempfile_any_field_order():
    from apps.api.routers.nodes import _stream_multipart_upload

    payload = (b"\x47\x40\x11\x10" + b"\x00" * 184) * 40
    for file_first in (False, True):
        streamed = await _stream_multipart_upload(
            _FakeRequest(_multipart_body(payload, file_first=file_first)),
            max_file_bytes=64 * 1024 * 1024,
        )
        try:
            assert streamed.fields["filename"] == "seg_00001.ts"
            assert streamed.fields["session_id"].startswith("11111111")
            assert streamed.file_content_type == "video/mp2t"
            assert streamed.total_len == len(payload)
            assert streamed.head == payload
            assert streamed.tmp_path is not None
            assert Path(streamed.tmp_path).read_bytes() == payload
        finally:
            if streamed.tmp_path:
                os.unlink(streamed.tmp_path)


async def test_stream_multipart_upload_oversize_and_malformed():
    from apps.api.routers.nodes import _stream_multipart_upload

    with pytest.raises(HTTPException) as oversize:
        await _stream_multipart_upload(
            _FakeRequest(_multipart_body(b"x" * 5000), chunk=1024),
            max_file_bytes=1000,
        )
    assert oversize.value.status_code == 413

    with pytest.raises(HTTPException) as malformed:
        await _stream_multipart_upload(_FakeRequest(b"garbage"), max_file_bytes=1000)
    assert malformed.value.status_code == 400

    with pytest.raises(HTTPException) as truncated:
        await _stream_multipart_upload(
            _FakeRequest(_multipart_body(b"abc")[:-20]), max_file_bytes=1000
        )
    assert truncated.value.status_code == 400

    # Non-multipart yields an empty form; the endpoint then raises its 422.
    streamed = await _stream_multipart_upload(
        _FakeRequest(b"a=b", content_type="application/x-www-form-urlencoded"),
        max_file_bytes=1000,
    )
    assert streamed.fields == {} and streamed.tmp_path is None


# --------------------------------------------------------- compose contract
def test_compose_phase2_ram_budget():
    base = _read("docker/docker-compose.sqlite.yml")
    prod = _read("docker/docker-compose.sqlite.prod.yml")
    litestream = _read("docker/docker-compose.litestream.yml")

    assert "${API_MEM_LIMIT:-256m}" in base
    assert "${TG_BOT_API_MEM_LIMIT:-64m}" in base
    assert "${LITESTREAM_MEM_LIMIT:-64m}" in litestream
    assert "${WORKER_CPUS:-1.5}" in base
    assert "${WORKER_CPUS:-1.5}" in prod
    assert '"--limit-concurrency", "128", "--backlog", "256"' in base
    # cpu_shares priority for api/gateway over worker (512).
    assert base.count("cpu_shares: 1024") == 2
    assert "cpu_shares: 512" in base

    # SQLite: api cache 8 MiB, worker override 4 MiB, mmap 32, pool 3+2.
    assert "${SQLITE_CACHE_SIZE_KB:-8192}" in base
    assert "${WORKER_SQLITE_CACHE_SIZE_KB:-4096}" in base
    assert "${SQLITE_MMAP_SIZE_MB:-32}" in base
    assert "${DB_POOL_SIZE:-3}" in base
    assert "${DB_MAX_OVERFLOW:-2}" in base

    assert "${EXPORT_PREWARM_CONCURRENCY:-2}" in base
    assert "${RECORDER_FFMPEG_MAX_CONCURRENT_SESSIONS:-4}" in base
    assert "${POLLER_CHECK_LIVE_TIMEOUT_SECONDS:-30}" in base
    assert "${SSE_MAX_SUBSCRIBERS_TOTAL:-64}" in base
    assert "${SSE_MAX_SUBSCRIBERS_PER_USER:-3}" in base
    # LOG_LEVEL deliberately stays INFO during the budget rollout.
    assert "${LOG_LEVEL:-INFO}" in base
    # The old "raise to 30-50 streams" advice now carries the ffmpeg warning.
    assert "RECORDER_FFMPEG_MAX_CONCURRENT_SESSIONS" in base


def test_compose_files_parse_as_yaml():
    yaml = pytest.importorskip("yaml")

    class _ComposeLoader(yaml.SafeLoader):
        pass

    # Compose-specific tags such as `!reset` in the prod overlay.
    _ComposeLoader.add_multi_constructor(
        "!", lambda loader, suffix, node: loader.construct_mapping(node)
        if isinstance(node, yaml.MappingNode)
        else None,
    )
    for rel in (
        "docker/docker-compose.sqlite.yml",
        "docker/docker-compose.sqlite.prod.yml",
        "docker/docker-compose.litestream.yml",
    ):
        doc = yaml.load(_read(rel), Loader=_ComposeLoader)
        assert isinstance(doc, dict) and "services" in doc, rel
    base = yaml.load(_read("docker/docker-compose.sqlite.yml"), Loader=_ComposeLoader)
    worker = base["services"]["worker"]
    assert worker["environment"]["SQLITE_CACHE_SIZE_KB"].endswith(":-4096}")
    assert base["services"]["api"]["cpu_shares"] == 1024
    assert base["services"]["caddy"]["cpu_shares"] == 1024


# ---------------------------------------------------------------- HTTP pools
def test_http_pool_sizes_phase2():
    telegram = _read("backend/packages/storage/telegram_client.py")
    assert "max_connections=12" in telegram
    assert "max_keepalive_connections=8" in telegram
    assert "max_connections=8" in telegram
    assert "max_keepalive_connections=4" in telegram
    assert "max_connections=32" not in telegram
    assert "max_connections=24" not in telegram

    r2 = _read("backend/packages/storage/r2_offload.py")
    assert "max_connections=8" in r2
    assert "max_connections=16" not in r2

    tiktok = _read("backend/packages/adapters/tiktok/client.py")
    assert "max_connections=10" in tiktok
    assert "max_keepalive_connections=5" in tiktok
    assert "max_connections=50" not in tiktok

    from packages.adapters.tiktok.client import TikTokClient

    assert TikTokClient._MAX_CACHED_CLIENTS == 8


# ------------------------------------------------------------- edge claim poll
def test_edge_claim_poll_default_is_3s():
    config = _read("edge-worker/src/config.rs")
    assert "parsed_claim_poll.unwrap_or(3.0)" in config
    assert "Duration::from_secs_f64(1.5)" not in config

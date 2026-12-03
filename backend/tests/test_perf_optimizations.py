"""Regression tests for the single-user / 1-CPU performance optimizations."""
from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from apps.api.routers import _telegram_media
from apps.api.routers._telegram_media import get_or_refresh_file_path
from apps.postprocess_worker.deletion import _chunk_ids
from apps.postprocess_worker.storyboard import jpeg_dimensions
from apps.postprocess_worker.thumbnail import source_probe_from_ffmpeg_log
from apps.recorder_worker import main as recorder_main
from packages.core.settings import Settings
from packages.storage import cache_accounting


def test_retention_chunk_ids_stay_below_sqlite_bind_limit():
    """Regression: retention must never build an IN() with >500 bind variables."""
    from uuid import uuid4

    ids = [uuid4() for _ in range(1201)]
    chunks = list(_chunk_ids(ids))
    assert [len(c) for c in chunks] == [500, 500, 201]
    assert [item for c in chunks for item in c] == ids
    assert list(_chunk_ids([])) == []


@pytest.mark.asyncio
async def test_absolute_cached_file_path_ignores_expired_ttl(monkeypatch):
    """Local-volume paths (local Bot API) are permanent: no getFile call when the TTL lapsed."""
    settings = Settings(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only-key",
        telegram_api_base="http://telegram-bot-api:8081",
        telegram_bot_token="test-token",
        telegram_chat_id="-100",
        telegram_bot_api_data_dir="/botapi-data",
    )
    calls = []

    async def forbidden_get_file_path(_file_id):
        calls.append("called")
        raise AssertionError("getFile must not be called for a permanent local path")

    client = SimpleNamespace(get_file_path=forbidden_get_file_path)
    obj = SimpleNamespace(
        file_id="fid-1",
        file_path_cache="/botapi-data/documents/file_1.ts",
        # TTL expired long ago — irrelevant for a local Bot API volume path.
        file_path_expires_at=datetime.now(timezone.utc) - timedelta(hours=5),
    )

    resolved = await get_or_refresh_file_path(obj, client, settings)
    assert resolved == "/botapi-data/documents/file_1.ts"
    assert calls == []


@pytest.mark.asyncio
async def test_cloud_api_expired_cached_file_path_not_on_disk_refreshes():
    """On public Cloud Bot API, an expired non-existent mapped path MUST refresh via getFile
    instead of triggering 404 storms across all bots."""
    settings = Settings(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only-key",
        telegram_api_base="https://api.telegram.org",
        telegram_bot_token="test-token",
        telegram_chat_id="-100",
        telegram_bot_api_data_dir="/var/lib/telegram-bot-api",
    )
    calls = []

    async def fake_get_file_path(file_id):
        calls.append(file_id)
        return "documents/fresh_file.ts"

    client = SimpleNamespace(get_file_path=fake_get_file_path)
    obj = SimpleNamespace(
        file_id="fid-cloud-expired",
        file_path_cache="/var/lib/telegram-bot-api/documents/expired_file.ts",
        file_path_expires_at=datetime.now(timezone.utc) - timedelta(hours=2),
    )

    resolved = await get_or_refresh_file_path(obj, client, settings)
    assert calls == ["fid-cloud-expired"]
    assert resolved.replace("\\", "/") == "/var/lib/telegram-bot-api/documents/fresh_file.ts"


@pytest.mark.asyncio
async def test_recorder_disk_check_is_cached_and_off_event_loop(monkeypatch):
    """The idle claim loop must not issue a statvfs on every 2s pass."""
    calls = []
    monkeypatch.setattr(
        recorder_main.supervisor,
        "free_disk_gb",
        lambda _path: calls.append(1) or 50.0,
    )
    monkeypatch.setattr(recorder_main, "_disk_free_cache", None)

    a = await recorder_main._free_disk_gb_cached("/data/tmp")
    b = await recorder_main._free_disk_gb_cached("/data/tmp")
    assert a == b == 50.0
    assert len(calls) == 1  # second call served from cache

    assert recorder_main._CLAIM_IDLE_SLEEP_SECONDS > 2.0


def test_session_created_at_index_in_metadata():
    """SSE's hot ORDER BY created_at query has an index on fresh installs."""
    from packages.db.models import RecordingSession

    index_names = {idx.name for idx in RecordingSession.__table__.indexes}
    assert "ix_recording_sessions_created_at" in index_names


# --- Cache eviction: running byte counter replaces the periodic full walk ----

@pytest.mark.asyncio
async def test_eviction_budget_check_avoids_full_tree_walk(monkeypatch):
    """Under budget, the eviction check must not scan the filesystem at all."""
    monkeypatch.setattr(_telegram_media, "_evict_counter", 0)
    monkeypatch.setattr(
        _telegram_media, "_last_evict_at", time.monotonic() - 3600.0
    )
    cache_accounting.reset_for_tests()
    with cache_accounting._lock:
        cache_accounting._ready = True
        cache_accounting._baseline_dir = "/cache"
        cache_accounting._total_bytes = 1024

    def forbidden_baseline(_dir):
        raise AssertionError("full-tree baseline must not run under budget")

    monkeypatch.setattr(cache_accounting, "scan_baseline", forbidden_baseline)
    # 1 GiB budget, only 1 KiB cached.
    await _telegram_media._evict_cache_if_needed("/cache", 1.0)


def test_running_cache_counter_add_and_remove(tmp_path):
    """Registering the same file twice must not double count bytes."""
    f = tmp_path / "seg_00000.ts"
    f.write_bytes(b"x" * 500)
    cache_accounting.reset_for_tests()

    cache_accounting.register(str(f))
    assert cache_accounting.snapshot()[1] == 500
    cache_accounting.register(str(f))
    assert cache_accounting.snapshot()[1] == 500  # idempotent on rewrite
    cache_accounting.unregister(str(f))
    assert cache_accounting.snapshot()[1] == 0


def test_cache_counter_is_thread_safe(tmp_path):
    """Concurrent register() calls must not lose increments (to_thread race)."""
    import concurrent.futures

    cache_accounting.reset_for_tests()
    files = []
    for i in range(20):
        f = tmp_path / f"seg_{i:05d}.ts"
        f.write_bytes(b"x" * 100)
        files.append(str(f))

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(cache_accounting.register, files))

    assert cache_accounting.snapshot()[1] == 20 * 100


# --- Storyboard disabled by default + ffmpeg metadata reuse -----------------

def test_storyboard_disabled_by_default():
    settings = Settings(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only-key",
    )
    assert settings.storyboard_enabled is False


def test_source_probe_parses_ffmpeg_banner():
    log = (
        "  Duration: 00:00:42.10, start: 0.000000, bitrate: 1200 kb/s\n"
        "  Stream #0:0: Video: h264 (High), yuv420p, 1920x1080 [SAR 1:1], 30 fps\n"
        "  Stream #0:1: Audio: aac (LC), 44100 Hz, stereo, fltp\n"
    )
    assert source_probe_from_ffmpeg_log(log) == {
        "duration": 42.1,
        "resolution": "1920x1080",
        "video_codec": "h264",
        "audio_codec": "aac",
    }


def test_jpeg_dimensions_parses_sof_marker(tmp_path):
    """The sprite guard reads WxH from the JPEG header, no ffprobe needed."""
    from pathlib import Path

    # Minimal JPEG: SOI, APP0, SOF0 (1600x900), EOI.
    data = (
        b"\xff\xd8"
        b"\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        b"\xff\xc0\x00\x11\x08\x03\x84\x06\x40\x03\x01\x22\x00\x02\x11\x01\x03\x11\x01"
        b"\xff\xd9"
    )
    f: Path = tmp_path / "sprite.jpg"
    f.write_bytes(data)
    assert jpeg_dimensions(str(f)) == (1600, 900)
    assert jpeg_dimensions(str(tmp_path / "missing.jpg")) is None


@pytest.mark.asyncio
async def test_make_thumbnail_with_metadata_skips_ffprobe(monkeypatch, tmp_path):
    """One ffmpeg run supplies both the image and the source metadata."""
    from apps.postprocess_worker import thumbnail as thumb_mod

    async def fake_capture(cmd, *, timeout=None):
        with open(cmd[-1], "wb") as fh:
            fh.write(b"RIFFwebp")
        return (
            "  Duration: 00:01:00.00\n"
            "  Stream #0:0: Video: h264 (High), yuv420p, 1280x720\n"
        )

    monkeypatch.setattr(thumb_mod, "run_capture", fake_capture)

    def forbidden_run(*_a, **_kw):
        raise AssertionError("plain run() must not be used with with_metadata=True")

    monkeypatch.setattr(thumb_mod, "run", forbidden_run)
    settings = SimpleNamespace(
        thumbnail_format="webp",
        thumbnail_webp_quality=80,
        thumbnail_webp_compression_level=4,
    )
    result = await thumb_mod.make_thumbnail(
        str(tmp_path), "base", "source.ts", settings, with_metadata=True
    )
    assert len(result) == 5
    assert result[3] is True
    assert result[4] == {
        "duration": 60.0,
        "resolution": "1280x720",
        "video_codec": "h264",
        "audio_codec": None,
    }

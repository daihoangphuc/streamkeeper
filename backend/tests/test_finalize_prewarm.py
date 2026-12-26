"""Hướng A: post-finalize HLS cache prewarm + cache accounting/eviction wiring."""
from __future__ import annotations

import asyncio
import os
import time
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select

from apps.api.routers import _telegram_media
from apps.postprocess_worker import finalize as finalize_module
from packages.core.settings import Settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, session_scope
from packages.storage import cache_accounting
from packages.storage.telegram import TelegramStorage


@pytest.mark.asyncio
async def test_prewarm_finalized_recording_gating_and_best_effort(monkeypatch) -> None:
    calls: list[tuple[object, str, object]] = []

    async def spy_warm(storage, key, settings):
        calls.append((storage, key, settings))

    monkeypatch.setattr(_telegram_media, "warm_playback_cache", spy_warm)
    storage = object()
    key = "tiktok/user/sess/index.m3u8"

    # Non-Telegram storage never prewarms.
    await finalize_module.prewarm_finalized_recording(
        storage,
        key,
        SimpleNamespace(storage_backend="local", telegram_post_finalize_prewarm=True),
    )
    # Explicit opt-out disables it.
    await finalize_module.prewarm_finalized_recording(
        storage,
        key,
        SimpleNamespace(storage_backend="telegram", telegram_post_finalize_prewarm=False),
    )
    # Only HLS manifests are eligible (mp4/no manifest keys skipped).
    await finalize_module.prewarm_finalized_recording(
        storage,
        "tiktok/user/sess/final.mp4",
        SimpleNamespace(storage_backend="telegram", telegram_post_finalize_prewarm=True),
    )
    assert calls == []

    enabled = SimpleNamespace(storage_backend="telegram", telegram_post_finalize_prewarm=True)
    await finalize_module.prewarm_finalized_recording(storage, key, enabled)
    assert calls == [(storage, key, enabled)]

    async def broken_warm(*_args):
        raise RuntimeError("network boom secret=abc")

    monkeypatch.setattr(_telegram_media, "warm_playback_cache", broken_warm)
    # Best-effort: failures must never propagate and fail finalize.
    await finalize_module.prewarm_finalized_recording(storage, key, enabled)


@pytest.mark.asyncio
async def test_prewarm_runs_warm_budgeted_cache_and_evicts_shared_cache(tmp_path, monkeypatch) -> None:
    """Prewarm fills the opening window through accounting + eviction budget."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    cache_dir = tmp_path / "tg-cache"
    cache_dir.mkdir()
    old_file = cache_dir / "old_recording_seg.ts"
    old_file.write_bytes(b"o" * 200)
    old_ts = time.time() - 3600
    os.utime(old_file, (old_ts, old_ts))

    max_gb = 200 / (1024 ** 3)  # 200 byte cache ceiling (80% target = 160)
    cache_accounting.reset_for_tests()
    monkeypatch.setattr(_telegram_media, "_evict_counter", 0)
    monkeypatch.setattr(_telegram_media, "_evict_busy", False)
    monkeypatch.setattr(_telegram_media, "_last_evict_at", 0.0)
    monkeypatch.setattr(_telegram_media, "_last_baseline_at", 0.0)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001",
        telegram_api_base="http://telegram-bot-api:8081",
        telegram_cache_dir=str(cache_dir),
        telegram_cache_max_gb=max_gb,
        storage_backend="telegram",
        recording_format="hls",
        telegram_min_upload_interval=0.0,
        telegram_min_api_interval=0.0,
    )
    store = TelegramStorage(settings)
    prefix = f"tiktok/prewarm-{uuid.uuid4().hex[:8]}/sess-pw"
    manifest_key = f"{prefix}/index.m3u8"
    # A 40-byte-per-segment recording: 60% budget = 120 bytes => exactly 3 segments selected.
    segs = [f"{prefix}/seg_{i:05d}.ts" for i in range(6)]
    async with session_scope() as session:
        for i, key in enumerate(segs):
            session.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid_{i}",
                    state="uploaded",
                    size_bytes=40,
                    content_type="video/mp2t",
                )
            )

    manifest_path = store.cache_path_for(manifest_key)
    os.makedirs(os.path.dirname(manifest_path), exist_ok=True)
    with open(manifest_path, "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n#EXT-X-ENDLIST\n")

    downloaded: list[str] = []

    async def fake_download(_store, key, _settings, prefetched_obj=None):
        downloaded.append(key)
        target = _store.cache_path_for(key)
        await asyncio.to_thread(os.makedirs, os.path.dirname(target), exist_ok=True)
        partial = f"{target}.{uuid.uuid4().hex}.partial"
        with open(partial, "wb") as fh:
            fh.write(b"s" * 40)
        await _telegram_media._finalize_cache_file(partial, target, _store, _settings)

    monkeypatch.setattr(_telegram_media, "_download_key_to_cache", fake_download)
    try:
        await finalize_module.prewarm_finalized_recording(
            store, manifest_key, settings, session_id=uuid.uuid4()
        )
        task = _telegram_media._PLAYBACK_WARM_TASKS.get(prefix)
        assert task is not None
        await asyncio.wait_for(task, timeout=5.0)

        assert downloaded == segs[:3]
        for key in segs[:3]:
            assert os.path.exists(store.cache_path_for(key))
        for key in segs[3:]:
            assert not os.path.exists(store.cache_path_for(key))
        # Shared cache budget eviction removed the older recording's file.
        assert not old_file.exists()
        assert cache_accounting.snapshot()[1] == 120
    finally:
        _telegram_media._PLAYBACK_WARM_TASKS.pop(prefix, None)
        await store.client.close()
        cache_accounting.reset_for_tests()


@pytest.mark.asyncio
async def test_finalize_session_invokes_post_finalize_prewarm(tmp_path, monkeypatch) -> None:
    """Completed HLS finalize triggers the prewarm helper after DB commit."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with session_scope() as session:
        platform = Platform(
            code=f"pw_{uuid.uuid4().hex[:8]}",
            display_name="Prewarm",
            adapter_class="dummy",
        )
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username=f"pw_{uuid.uuid4().hex[:6]}")
        session.add(target)
        await session.flush()
        rec_session = RecordingSession(target_id=target.id, status="recording")
        session.add(rec_session)
        await session.flush()
        session_id = rec_session.id

    sdir = tmp_path / str(session_id)
    sdir.mkdir()
    with open(sdir / "seg_00001.ts", "wb") as fh:
        fh.write(b"X" * 500)
    with open(sdir / "index.m3u8", "w", encoding="utf-8") as fh:
        fh.write("#EXTM3U\n#EXTINF:6.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n")

    from packages.core.settings import get_settings

    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    mock_storage = AsyncMock()
    mock_storage.ensure_bucket = AsyncMock()
    mock_storage.upload_file = AsyncMock()

    seen: list[tuple[object, str, object, object]] = []

    async def spy_prewarm(storage, video_key, settings_arg, *, session_id=None):
        async with session_scope() as session:
            row = await session.get(RecordingSession, session_id)
            status_at_call = row.status
        seen.append((storage, video_key, settings_arg, status_at_call))

    monkeypatch.setattr(finalize_module, "prewarm_finalized_recording", spy_prewarm)

    with patch("apps.postprocess_worker.finalize.update_progress", AsyncMock()), \
         patch("apps.postprocess_worker.finalize.get_storage", return_value=mock_storage), \
         patch("apps.postprocess_worker.finalize.run", AsyncMock()), \
         patch("apps.postprocess_worker.finalize.make_storyboard", AsyncMock(return_value=("", "", False))), \
         patch("apps.postprocess_worker.finalize.ffprobe", AsyncMock(return_value={"duration": 6.0, "resolution": "640x360", "video_codec": "h264", "audio_codec": "aac"})):
        await finalize_module.finalize_session(str(session_id))

    assert len(seen) == 1
    storage_arg, key_arg, settings_arg, status_at_call = seen[0]
    assert storage_arg is mock_storage
    assert key_arg.endswith("/index.m3u8")
    assert settings_arg is settings
    assert status_at_call == "completed"

    async with session_scope() as session:
        rf = (
            await session.execute(
                select(RecordingFile).where(RecordingFile.session_id == session_id)
            )
        ).scalars().first()
        assert rf is not None

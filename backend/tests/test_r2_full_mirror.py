"""Tests for full-mode R2 segment mirroring, selective backfill, storage hygiene,
playback cache optimizations (streaming local copy, cache-on-repeat, active-viewer
eviction protection, bounded prewarm) and R2 lifecycle/serving behavior."""
from __future__ import annotations

import argparse
import asyncio
import importlib.util
import os
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError
from sqlalchemy import select, update

from apps.api.routers import _telegram_media as tm
from apps.postprocess_worker import finalize as finalize_module
from apps.postprocess_worker import r2_mirror, storage_hygiene
from packages.core.settings import Settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope
from packages.storage import cache_accounting
from packages.storage.r2_offload import (
    get_r2_segments_mode,
    is_r2_configured,
    is_r2_segment_key,
    r2_hot_key,
    r2_segment_content_type,
)
from packages.storage.telegram import TelegramStorage

REPO_ROOT = Path(__file__).resolve().parents[2]


async def _ensure_tables() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


def _settings(tmp_path: Path, **overrides) -> Settings:
    cache_dir = tmp_path / "cache"
    botapi_dir = tmp_path / "botapi"
    scratch_dir = tmp_path / "scratch"
    for d in (cache_dir, botapi_dir, scratch_dir):
        d.mkdir(parents=True, exist_ok=True)
    base = dict(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=str(cache_dir),
        telegram_bot_api_data_dir=str(botapi_dir),
        recorder_local_scratch_dir=str(scratch_dir),
        storage_backend="telegram",
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
        telegram_min_upload_interval=0.0,
        telegram_min_api_interval=0.0,
        telegram_early_cache_segments=0,
        r2_endpoint_url="https://r2.example.test",
        r2_bucket="streamkeeper-assets",
        r2_access_key_id="AK_R2_TEST",
        r2_secret_access_key="SK_R2_TEST",
        r2_offload_segments_mode="full",
        r2_offload_full_max_gb=0.0,
    )
    base.update(overrides)
    return Settings(**base)


def _r2_configured_settings(tmp_path: Path, **overrides) -> Settings:
    return _settings(tmp_path, **overrides)


# ---------------------------------------------------------------------------
# 1. Settings / R2 helpers
# ---------------------------------------------------------------------------


def test_r2_settings_validation_and_mode_resolution(tmp_path: Path) -> None:
    s = _settings(tmp_path, r2_offload_segments_mode=" FULL ")
    assert s.r2_offload_segments_mode == "full"
    assert get_r2_segments_mode(s) == "full"

    off = _settings(tmp_path, r2_offload_enabled=False, r2_offload_segments_mode="full")
    assert get_r2_segments_mode(off) == "off"
    assert is_r2_configured(off) is False

    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_offload_segments_mode="bogus")
    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_offload_full_max_gb=-1)
    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_offload_full_concurrency=0)
    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_offload_full_max_attempts=0)
    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_mirror_interval_seconds=0.5)
    with pytest.raises(ValidationError):
        _settings(tmp_path, r2_mirror_batch_size=0)
    with pytest.raises(ValidationError):
        _settings(tmp_path, telegram_post_finalize_prewarm_max_segments=-1)
    with pytest.raises(ValidationError):
        _settings(tmp_path, telegram_cache_copy_on_repeat_min_hits=0)
    with pytest.raises(ValidationError):
        _settings(tmp_path, telegram_volume_check_interval_seconds=0)


def test_r2_segment_key_helpers_and_content_types() -> None:
    assert is_r2_segment_key("sess/seg_00042.ts") is True
    assert is_r2_segment_key("sess/seg_00042.m4s") is True
    assert is_r2_segment_key("sess/seg_00123_p1.ts") is True
    assert is_r2_segment_key("sess/seg_00123_part2.m4s") is True
    assert is_r2_segment_key("sess/init.mp4") is True
    assert is_r2_segment_key("sess/init_00005.mp4") is True
    assert is_r2_segment_key("sess/final.mp4") is False
    assert is_r2_segment_key("sess/index.m3u8") is False
    assert is_r2_segment_key("../sess/seg_00000.ts") is False

    assert r2_hot_key("sess/seg_00042.m4s") == "hot/sess/seg_00042.m4s"
    assert r2_hot_key("sess/seg_00042.ts") == "hot/sess/seg_00042.ts"
    assert r2_hot_key("sess/init.mp4") == "hot/sess/init.mp4"
    assert r2_hot_key("sess/final.mp4") is None

    assert r2_segment_content_type("seg_00001.ts") == "video/mp2t"
    assert r2_segment_content_type("seg_00001.m4s") == "video/iso.segment"
    assert r2_segment_content_type("init.mp4") == "video/mp4"


# ---------------------------------------------------------------------------
# 2. TelegramStorage upload R2 state by mode
# ---------------------------------------------------------------------------


async def _fake_send_document(path, filename, content_type, **kwargs):
    return {"file_id": f"fid_{filename}", "message_id": 77, "chat_id": "-1001234567890"}


@pytest.mark.asyncio
async def test_upload_single_full_mode_marks_pending_without_awaiting_r2(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    monkeypatch.setenv("TELEGRAM_RESOLVE_ON_UPLOAD", "0")
    settings = _r2_configured_settings(tmp_path)
    storage = TelegramStorage(settings)
    storage.client.send_document = _fake_send_document
    mirror_spy = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "packages.storage.r2_offload.mirror_early_segment_to_r2", mirror_spy
    )

    src = tmp_path / "seg_00010.ts"
    src.write_bytes(b"segment-bytes")
    key = "twitch/user/sess-full/seg_00010.ts"
    try:
        res = await storage._upload_single(
            str(src), key, "video/mp2t", size=len(b"segment-bytes")
        )
        assert res.key == key
        mirror_spy.assert_not_awaited()
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == key)
                )
            ).scalar_one()
            assert obj.state == "uploaded"
            assert obj.r2_state == "pending"
            assert obj.r2_attempts == 0
            assert obj.r2_last_error is None

        # init*.mp4 is also eligible for full-mode mirroring
        init_src = tmp_path / "init.mp4"
        init_src.write_bytes(b"ftyp")
        init_key = "twitch/user/sess-full/init.mp4"
        await storage._upload_single(str(init_src), init_key, "video/mp4", size=4)
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == init_key)
                )
            ).scalar_one()
            assert obj.r2_state == "pending"

        # Non-segment keys are not marked pending
        manifest = tmp_path / "index.m3u8"
        manifest.write_text("#EXTM3U\n", encoding="utf-8")
        mkey = "twitch/user/sess-full/index.m3u8"
        await storage._upload_single(str(manifest), mkey, "application/x-mpegURL")
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == mkey)
                )
            ).scalar_one()
            assert obj.r2_state is None
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_upload_single_early_mode_awaits_mirror_and_records_state(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    monkeypatch.setenv("TELEGRAM_RESOLVE_ON_UPLOAD", "0")
    settings = _r2_configured_settings(tmp_path, r2_offload_segments_mode="early")
    storage = TelegramStorage(settings)
    storage.client.send_document = _fake_send_document

    ok_spy = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "packages.storage.r2_offload.mirror_early_segment_to_r2", ok_spy
    )
    src = tmp_path / "seg_00000.ts"
    src.write_bytes(b"early")
    ok_key = "twitch/user/sess-early/seg_00000.ts"
    try:
        await storage._upload_single(str(src), ok_key, "video/mp2t", size=5)
        assert ok_spy.await_count == 1

        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == ok_key)
                )
            ).scalar_one()
        assert obj.r2_state == "mirrored"
        assert obj.r2_mirrored_at is not None
        assert obj.r2_last_error is None
        assert obj.r2_attempts == 0

        fail_spy = AsyncMock(return_value=False)
        monkeypatch.setattr(
            "packages.storage.r2_offload.mirror_early_segment_to_r2", fail_spy
        )
        fail_key = "twitch/user/sess-early/seg_00001.ts"
        await storage._upload_single(str(src), fail_key, "video/mp2t", size=5)
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == fail_key)
                )
            ).scalar_one()
        assert obj.r2_state == "failed"
        assert obj.r2_attempts == 1
        assert obj.r2_last_error

        # Segment outside early window is not mirrored and has no r2_state
        late_key = "twitch/user/sess-early/seg_00009.ts"
        await storage._upload_single(str(src), late_key, "video/mp2t", size=5)
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == late_key)
                )
            ).scalar_one()
        assert obj.r2_state is None
        assert fail_spy.await_count == 1
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_upload_single_off_mode_never_mirrors(tmp_path: Path, monkeypatch) -> None:
    await _ensure_tables()
    monkeypatch.setenv("TELEGRAM_RESOLVE_ON_UPLOAD", "0")
    settings = _r2_configured_settings(tmp_path, r2_offload_segments_mode="off")
    storage = TelegramStorage(settings)
    storage.client.send_document = _fake_send_document
    spy = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "packages.storage.r2_offload.mirror_early_segment_to_r2", spy
    )
    src = tmp_path / "seg_00000.ts"
    src.write_bytes(b"off")
    key = "twitch/user/sess-off/seg_00000.ts"
    try:
        await storage._upload_single(str(src), key, "video/mp2t", size=3)
        spy.assert_not_awaited()
        async with session_scope() as session:
            obj = (
                await session.execute(
                    select(TelegramObject).where(TelegramObject.storage_key == key)
                )
            ).scalar_one()
        assert obj.r2_state is None
    finally:
        await storage.client.close()


# ---------------------------------------------------------------------------
# 3. r2_mirror worker loop / backfill
# ---------------------------------------------------------------------------


class _FakeStorage:
    def __init__(self, client=None) -> None:
        self.client = client


@pytest.mark.asyncio
async def test_mirror_pending_segments_once_upload_budget_attempts_and_race(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    settings = _r2_configured_settings(tmp_path, r2_offload_full_max_gb=0.0)
    monkeypatch.setattr(r2_mirror, "get_storage", lambda _s: _FakeStorage())

    # The DB is shared across the test session; neutralise pending/failed rows
    # left by earlier tests because mirror_pending_segments_once scans globally.
    async with session_scope() as session:
        await session.execute(
            update(TelegramObject)
            .where(TelegramObject.r2_state.in_(("pending", "failed")))
            .values(r2_state=None)
        )

    # Seed two source files: one in tg_cache, one via file_path_cache on bot api dir.
    prefix = f"twitch/u/race-{uuid.uuid4().hex[:8]}"
    k_cached = f"{prefix}/seg_00001.ts"
    k_botapi = f"{prefix}/seg_00002.ts"
    cached_path = tmp_path.joinpath("cache", *k_cached.split("/"))
    cached_path.parent.mkdir(parents=True, exist_ok=True)
    cached_path.write_bytes(b"a" * 10)
    botapi_rel = "documents/seg_00002.ts"
    botapi_path = tmp_path / "botapi" / "documents" / "seg_00002.ts"
    botapi_path.parent.mkdir(parents=True, exist_ok=True)
    botapi_path.write_bytes(b"b" * 20)

    k_fail = f"{prefix}/seg_00003.ts"
    k_exhausted = f"{prefix}/seg_00005.ts"
    fail_cached_path = tmp_path.joinpath("cache", *k_fail.split("/"))
    fail_cached_path.parent.mkdir(parents=True, exist_ok=True)
    fail_cached_path.write_bytes(b"f" * 20)
    async with session_scope() as session:
        session.add_all(
            [
                TelegramObject(
                    storage_key=k_cached,
                    file_id="fid1",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                    r2_state="pending",
                ),
                TelegramObject(
                    storage_key=k_botapi,
                    file_id="fid2",
                    state="uploaded",
                    size_bytes=20,
                    content_type="video/mp2t",
                    file_path_cache=botapi_rel,
                    r2_state="pending",
                ),
                TelegramObject(
                    storage_key=k_fail,
                    file_id="fid3",
                    state="uploaded",
                    size_bytes=20,
                    content_type="video/mp2t",
                    r2_state="failed",
                    r2_attempts=4,
                ),
                TelegramObject(
                    storage_key=k_exhausted,
                    file_id="fid5",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                    r2_state="failed",
                    r2_attempts=5,
                ),
            ]
        )

    uploaded: list[tuple[str, str]] = []

    async def fake_mirror(_settings, local_path: str, key: str) -> bool:
        uploaded.append((local_path, key))
        if key == k_fail:
            return False
        return True

    monkeypatch.setattr(r2_mirror, "mirror_segment_to_r2", fake_mirror)

    stats = await r2_mirror.mirror_pending_segments_once(settings, max_items=10)
    assert stats["scanned"] == 3  # exhausted row (attempts=5) not scanned
    assert stats["mirrored"] == 2
    assert stats["failed"] == 1
    assert stats["budget_skipped"] == 0
    assert {k for _, k in uploaded} == {k_cached, k_botapi, k_fail}

    async with session_scope() as session:
        rows = (
            await session.execute(
                select(TelegramObject).where(
                    TelegramObject.storage_key.in_([k_cached, k_botapi, k_fail])
                )
            )
        ).scalars().all()
    by_key = {r.storage_key: r for r in rows}
    assert by_key[k_cached].r2_state == "mirrored"
    assert by_key[k_cached].r2_attempts == 1
    assert by_key[k_cached].r2_mirrored_at is not None
    assert by_key[k_botapi].r2_state == "mirrored"
    assert by_key[k_fail].r2_state == "failed"
    assert by_key[k_fail].r2_attempts == 5
    assert by_key[k_fail].r2_last_error

    # Deletion race: upload succeeds but row update returns False -> delete hot/.
    k_race = f"{prefix}/seg_00006.ts"
    race_cached_path = tmp_path.joinpath("cache", *k_race.split("/"))
    race_cached_path.parent.mkdir(parents=True, exist_ok=True)
    race_cached_path.write_bytes(b"r" * 10)
    async with session_scope() as session:
        session.add(
            TelegramObject(
                storage_key=k_race,
                file_id="fid6",
                state="uploaded",
                size_bytes=10,
                content_type="video/mp2t",
                r2_state="pending",
            )
        )
    orig_update = r2_mirror._update_mirror_result
    delete_spy = AsyncMock(return_value=1)
    monkeypatch.setattr(
        r2_mirror, "delete_r2_hot_segments_best_effort", delete_spy
    )
    monkeypatch.setattr(
        r2_mirror, "_update_mirror_result", AsyncMock(return_value=False)
    )
    race_settings = _r2_configured_settings(tmp_path, r2_offload_full_max_gb=0.0)
    race_stats = await r2_mirror.mirror_pending_segments_once(
        race_settings, max_items=10
    )
    assert race_stats["scanned"] == 1
    assert race_stats["mirrored"] == 1
    delete_spy.assert_awaited_once_with(race_settings, k_race)
    async with session_scope() as session:
        await session.execute(
            TelegramObject.__table__.update()
            .where(TelegramObject.storage_key == k_race)
            .values(r2_state="mirrored")
        )

    # Budget skip (restore real state updater)
    monkeypatch.setattr(r2_mirror, "_update_mirror_result", orig_update)
    k_budget = f"{prefix}/seg_00004.ts"
    budget_cached_path = tmp_path.joinpath("cache", *k_budget.split("/"))
    budget_cached_path.parent.mkdir(parents=True, exist_ok=True)
    budget_cached_path.write_bytes(b"c" * 10)
    async with session_scope() as session:
        session.add(
            TelegramObject(
                storage_key=k_budget,
                file_id="fid4",
                state="uploaded",
                size_bytes=10,
                content_type="video/mp2t",
                r2_state="pending",
            )
        )
    budget_settings = _r2_configured_settings(
        tmp_path, r2_offload_full_max_gb=1e-9
    )
    budget_stats = await r2_mirror.mirror_pending_segments_once(
        budget_settings, max_items=10
    )
    assert budget_stats["scanned"] == 1
    assert budget_stats["budget_skipped"] == 1
    assert budget_stats["mirrored"] == 0
    async with session_scope() as session:
        obj = (
            await session.execute(
                select(TelegramObject).where(TelegramObject.storage_key == k_budget)
            )
        ).scalar_one()
    assert obj.r2_state == "pending"
    assert obj.r2_attempts == 0


@pytest.mark.asyncio
async def test_mirror_pending_segments_once_skips_when_off_or_unconfigured(
    tmp_path: Path,
) -> None:
    off_settings = _settings(tmp_path, r2_offload_segments_mode="off")
    stats = await r2_mirror.mirror_pending_segments_once(off_settings)
    assert stats["skipped"] is True
    assert stats["scanned"] == 0

    unconfigured = _settings(tmp_path, r2_bucket="")
    stats2 = await r2_mirror.mirror_pending_segments_once(unconfigured)
    assert stats2["skipped"] is True


@pytest.mark.asyncio
async def test_resolve_mirror_source_order_and_stream_fallback(tmp_path: Path) -> None:
    settings = _r2_configured_settings(tmp_path)
    key = "twitch/u/order/seg_00001.ts"
    cache_path = tmp_path.joinpath("cache", *key.split("/"))
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    cache_path.write_bytes(b"cached")

    cand = r2_mirror._Candidate(
        id=uuid.uuid4(),
        storage_key=key,
        file_id="fid",
        file_path_cache=None,
        size_bytes=4,
        r2_state="pending",
        r2_attempts=0,
    )
    # tg_cache wins over everything
    src, tmp = await r2_mirror._resolve_mirror_source(settings, _FakeStorage(), cand)
    assert src == str(cache_path) and tmp is None

    # Recorded path (relative to telegram_bot_api_data_dir)
    key2 = "twitch/u/order/seg_00002.ts"
    rel = "documents/seg_00002.ts"
    recorded = tmp_path / "botapi" / "documents" / "seg_00002.ts"
    recorded.parent.mkdir(parents=True, exist_ok=True)
    recorded.write_bytes(b"recorded")
    cand2 = r2_mirror._Candidate(
        id=uuid.uuid4(),
        storage_key=key2,
        file_id="fid2",
        file_path_cache=rel,
        size_bytes=8,
        r2_state="pending",
        r2_attempts=0,
    )
    src2, tmp2 = await r2_mirror._resolve_mirror_source(
        settings, _FakeStorage(), cand2
    )
    assert Path(src2) == recorded and tmp2 is None

    # getFile path resolves to local file under data dir
    key3 = "twitch/u/order/seg_00003.ts"
    rel3 = "documents/seg_00003.ts"
    resolved = tmp_path / "botapi" / "documents" / "seg_00003.ts"
    resolved.write_bytes(b"via-getfile")

    class _ClientLocal:
        async def get_file_path(self, file_id: str):
            assert file_id == "fid3"
            return rel3

    cand3 = r2_mirror._Candidate(
        id=uuid.uuid4(),
        storage_key=key3,
        file_id="fid3",
        file_path_cache=None,
        size_bytes=12,
        r2_state="pending",
        r2_attempts=0,
    )
    src3, tmp3 = await r2_mirror._resolve_mirror_source(
        settings, _FakeStorage(_ClientLocal()), cand3
    )
    assert Path(src3) == resolved and tmp3 is None

    # Stream download fallback writes a temp file in scratch dir and returns it for cleanup
    class _ClientStream:
        def __init__(self) -> None:
            self.calls: list[tuple] = []

        async def get_file_path(self, _file_id: str):
            return "far/away/seg_00004.ts"

        async def stream_file(self, file_path: str, **kwargs):
            self.calls.append((file_path, kwargs))
            yield b"hello "
            yield b"world"

    key4 = "twitch/u/order/seg_00004.ts"
    client = _ClientStream()
    cand4 = r2_mirror._Candidate(
        id=uuid.uuid4(),
        storage_key=key4,
        file_id="fid4",
        file_path_cache=None,
        size_bytes=11,
        r2_state="pending",
        r2_attempts=0,
    )
    src4, tmp4 = await r2_mirror._resolve_mirror_source(
        settings, _FakeStorage(client), cand4
    )
    assert src4 and Path(tmp4) == Path(src4)
    assert Path(src4).read_bytes() == b"hello world"
    assert Path(src4).parent == tmp_path / "scratch"
    assert client.calls and client.calls[0][1].get("file_id") == "fid4"
    os.remove(src4)

    # Missing file_id / client -> (None, None)
    cand5 = r2_mirror._Candidate(
        id=uuid.uuid4(),
        storage_key="twitch/u/order/seg_00005.ts",
        file_id=None,
        file_path_cache=None,
        size_bytes=1,
        r2_state="pending",
        r2_attempts=0,
    )
    assert await r2_mirror._resolve_mirror_source(settings, _FakeStorage(), cand5) == (
        None,
        None,
    )


@pytest.mark.asyncio
async def test_mark_recording_for_r2_backfill_range_and_force(tmp_path: Path) -> None:
    await _ensure_tables()
    async with session_scope() as session:
        platform = Platform(
            code=f"r2b_{uuid.uuid4().hex[:8]}",
            display_name="R2 Backfill",
            adapter_class="dummy",
        )
        session.add(platform)
        await session.flush()
        target = Target(
            platform_id=platform.id,
            external_username=f"u_{uuid.uuid4().hex[:6]}",
        )
        session.add(target)
        await session.flush()
        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()
        prefix = f"recordings/r2b-{uuid.uuid4().hex[:8]}"
        rec = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"{prefix}/clip_a.m3u8",
            format="hls",
            state="active",
            start_seg_idx=1,
            end_seg_idx=2,
        )
        session.add(rec)
        await session.flush()
        rec_id = rec.id
        other_prefix = f"recordings/other-{uuid.uuid4().hex[:8]}"
        rows = [
            TelegramObject(
                storage_key=f"{prefix}/init.mp4",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp4",
            ),
            TelegramObject(
                storage_key=f"{prefix}/seg_00000.ts",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp2t",
            ),
            TelegramObject(
                storage_key=f"{prefix}/seg_00001.ts",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp2t",
                r2_state="mirrored",
                r2_attempts=3,
            ),
            TelegramObject(
                storage_key=f"{prefix}/seg_00002.ts",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp2t",
            ),
            TelegramObject(
                storage_key=f"{prefix}/seg_00003.ts",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp2t",
            ),
            TelegramObject(
                storage_key=f"{prefix}/index.m3u8",
                state="uploaded",
                size_bytes=1,
                content_type="application/x-mpegURL",
            ),
            TelegramObject(
                storage_key=f"{other_prefix}/seg_00001.ts",
                state="uploaded",
                size_bytes=1,
                content_type="video/mp2t",
            ),
            TelegramObject(
                storage_key=f"{prefix}/seg_00001.m4s",
                state="deleted",
                size_bytes=1,
                content_type="video/iso.segment",
            ),
        ]
        session.add_all(rows)

    marked = await r2_mirror.mark_recording_for_r2_backfill(rec_id)
    # init + seg_00001 (not yet mirrored? it is mirrored -> skipped) + seg_00002 => 2
    # Rows in range [1,2]: seg_00001 (skipped: already mirrored), seg_00002 => plus init
    assert marked == 2

    async def _states():
        async with session_scope() as session:
            return {
                r.storage_key: (r.r2_state, r.r2_attempts)
                for r in (
                    await session.execute(
                        select(TelegramObject).where(
                            TelegramObject.storage_key.in_(
                                [
                                    f"{prefix}/init.mp4",
                                    f"{prefix}/seg_00000.ts",
                                    f"{prefix}/seg_00001.ts",
                                    f"{prefix}/seg_00002.ts",
                                    f"{prefix}/seg_00003.ts",
                                    f"{prefix}/index.m3u8",
                                    f"{prefix}/seg_00001.m4s",
                                ]
                            )
                        )
                    )
                ).scalars().all()
            }

    states = await _states()
    assert states[f"{prefix}/init.mp4"][0] == "pending"
    assert states[f"{prefix}/seg_00002.ts"][0] == "pending"
    # Out-of-range, manifest, deleted, and already-mirrored rows untouched.
    assert states[f"{prefix}/seg_00000.ts"][0] is None
    assert states[f"{prefix}/seg_00003.ts"][0] is None
    assert states[f"{prefix}/index.m3u8"][0] is None
    assert states[f"{prefix}/seg_00001.ts"] == ("mirrored", 3)
    assert states[f"{prefix}/seg_00001.m4s"][0] is None

    # --force re-marks already-mirrored rows and resets attempts
    forced = await r2_mirror.mark_recording_for_r2_backfill(rec_id, force=True)
    # init + seg_00001 + seg_00002 => 3 (init & seg2 pending again are re-marked too)
    assert forced == 3
    states = await _states()
    assert states[f"{prefix}/seg_00001.ts"] == ("pending", 0)

    # Unknown recording raises LookupError
    with pytest.raises(LookupError):
        await r2_mirror.mark_recording_for_r2_backfill(uuid.uuid4())


@pytest.mark.asyncio
async def test_drain_r2_mirror_and_loops_park_when_disabled(
    tmp_path: Path, monkeypatch
) -> None:
    responses = [
        {"scanned": 2, "mirrored": 1, "failed": 1, "budget_skipped": 0, "skipped": False},
        {"scanned": 0, "mirrored": 0, "failed": 0, "budget_skipped": 0, "skipped": False},
    ]
    calls: list[int] = []

    async def fake_once(_settings):
        calls.append(1)
        return responses[len(calls) - 1]

    monkeypatch.setattr(r2_mirror, "mirror_pending_segments_once", fake_once)
    monkeypatch.setattr(r2_mirror, "get_settings", lambda: _settings(tmp_path))
    totals = await r2_mirror.drain_r2_mirror(max_passes=10)
    assert len(calls) == 2  # stops when a pass scans nothing
    assert totals == {"mirrored": 1, "failed": 1, "budget_skipped": 0, "passes": 2}

    # A pass that makes no progress (all budget-skipped) also stops draining.
    calls.clear()
    responses = [
        {"scanned": 1, "mirrored": 0, "failed": 0, "budget_skipped": 1, "skipped": False}
    ]
    totals2 = await r2_mirror.drain_r2_mirror(max_passes=10)
    assert len(calls) == 1
    assert totals2 == {"mirrored": 0, "failed": 0, "budget_skipped": 1, "passes": 1}

    # Disabled loops must park (not return, so supervisor doesn't spin-restart them).
    off_settings = SimpleNamespace(
        r2_offload_enabled=False,
        storage_backend="local",
    )
    monkeypatch.setattr(r2_mirror, "get_settings", lambda: off_settings)
    monkeypatch.setattr(storage_hygiene, "get_settings", lambda: off_settings)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(r2_mirror.r2_mirror_loop(), timeout=0.05)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(storage_hygiene.storage_hygiene_loop(), timeout=0.05)


@pytest.mark.asyncio
async def test_r2_backfill_cli_run_modes(tmp_path: Path, monkeypatch, capsys) -> None:
    from apps import r2_backfill

    off_settings = _settings(tmp_path, r2_offload_segments_mode="off")
    monkeypatch.setattr(r2_backfill, "get_settings", lambda: off_settings)
    args = argparse.Namespace(
        recording_id=str(uuid.uuid4()), force=False, drain=False, max_passes=5
    )
    assert await r2_backfill._run(args) == 2
    assert "disabled" in capsys.readouterr().err

    full_settings = _settings(tmp_path)
    monkeypatch.setattr(r2_backfill, "get_settings", lambda: full_settings)
    mark_mock = AsyncMock(return_value=7)
    drain_mock = AsyncMock(
        return_value={"mirrored": 7, "failed": 0, "budget_skipped": 0, "passes": 1}
    )
    monkeypatch.setattr(r2_backfill, "mark_recording_for_r2_backfill", mark_mock)
    monkeypatch.setattr(r2_backfill, "drain_r2_mirror", drain_mock)
    monkeypatch.setattr(
        "packages.db.session.ensure_schema_compatibility", AsyncMock(return_value=None)
    )

    args2 = argparse.Namespace(recording_id="11111111-1111-1111-1111-111111111111", force=True, drain=True, max_passes=3)
    assert await r2_backfill._run(args2) == 0
    out = capsys.readouterr().out
    assert "Marked 7" in out
    assert "mirrored=7" in out
    mark_mock.assert_awaited_once_with(
        "11111111-1111-1111-1111-111111111111", force=True
    )
    drain_mock.assert_awaited_once_with(max_passes=3)

    mark_mock.side_effect = LookupError("recording not found")
    args3 = argparse.Namespace(
        recording_id="22222222-2222-2222-2222-222222222222",
        force=False,
        drain=False,
        max_passes=5,
    )
    assert await r2_backfill._run(args3) == 1
    assert "Backfill failed" in capsys.readouterr().err


# ---------------------------------------------------------------------------
# 4. storage_hygiene
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_volume_usage_warns_on_thresholds_without_deleting(
    tmp_path: Path, monkeypatch
) -> None:
    botapi = tmp_path / "botapi"
    cache = tmp_path / "cache"
    botapi.mkdir()
    cache.mkdir()
    # ~1 MiB each -> rounds to 0.001 GB, above the 0.0005 GB thresholds.
    (botapi / "big.bin").write_bytes(b"x" * (1024 * 1024))
    (cache / "seg.bin").write_bytes(b"y" * (1024 * 1024))

    warnings: list[tuple[str, dict]] = []
    infos: list[tuple[str, dict]] = []

    class _LogSpy:
        def warning(self, event, **kw):
            warnings.append((event, kw))

        def info(self, event, **kw):
            infos.append((event, kw))

        def debug(self, *_a, **_kw):
            pass

    monkeypatch.setattr(storage_hygiene, "log", _LogSpy())
    settings = SimpleNamespace(
        telegram_bot_api_data_dir=str(botapi),
        telegram_cache_dir=str(cache),
        telegram_bot_api_volume_warn_gb=0.0005,
        telegram_cache_warn_gb=0.0005,
    )
    res = await storage_hygiene.volume_usage_once(settings)
    assert res["botapi_gb"] == round((1024 * 1024) / 1024**3, 3) == 0.001
    assert res["cache_gb"] == round((1024 * 1024) / 1024**3, 3) == 0.001
    assert [w[0] for w in warnings] == [
        "storage.botapi_volume_high",
        "storage.tg_cache_volume_high",
    ]
    assert any(ev == "storage.volume_usage" for ev, _ in infos)
    assert (botapi / "big.bin").exists()
    assert (cache / "seg.bin").exists()

    # Thresholds disabled -> no warning
    warnings.clear()
    settings.telegram_bot_api_volume_warn_gb = 0.0
    settings.telegram_cache_warn_gb = 0.0
    await storage_hygiene.volume_usage_once(settings)
    assert warnings == []


@pytest.mark.asyncio
async def test_backfill_file_path_cache_updates_missing_rows(tmp_path: Path, monkeypatch) -> None:
    await _ensure_tables()
    settings = _r2_configured_settings(tmp_path)
    # The backfill scans globally; hide rows left by earlier tests.
    async with session_scope() as session:
        await session.execute(
            update(TelegramObject)
            .where(
                TelegramObject.state == "uploaded",
                TelegramObject.file_id.isnot(None),
                TelegramObject.file_path_cache.is_(None),
            )
            .values(file_path_cache="preexisting/path.ts")
        )
    prefix = f"twitch/u/fpc-{uuid.uuid4().hex[:8]}"
    k_missing = f"{prefix}/seg_00001.ts"
    k_present = f"{prefix}/seg_00002.ts"
    k_no_file_id = f"{prefix}/seg_00003.ts"
    async with session_scope() as session:
        session.add_all(
            [
                TelegramObject(
                    storage_key=k_missing,
                    file_id="fid_missing",
                    state="uploaded",
                    size_bytes=1,
                    content_type="video/mp2t",
                ),
                TelegramObject(
                    storage_key=k_present,
                    file_id="fid_present",
                    state="uploaded",
                    size_bytes=1,
                    content_type="video/mp2t",
                    file_path_cache="documents/existing.ts",
                ),
                TelegramObject(
                    storage_key=k_no_file_id,
                    file_id=None,
                    state="uploaded",
                    size_bytes=1,
                    content_type="video/mp2t",
                ),
            ]
        )

    class _Client:
        def __init__(self) -> None:
            self.calls: list[str] = []

        async def get_file_path(self, file_id: str):
            self.calls.append(file_id)
            return "documents/resolved_00001.ts"

    client = _Client()
    monkeypatch.setattr(
        storage_hygiene, "get_storage", lambda _s: SimpleNamespace(client=client)
    )
    updated = await storage_hygiene.backfill_file_path_cache_once(settings)
    assert updated >= 1
    assert client.calls == ["fid_missing"]
    async with session_scope() as session:
        obj = (
            await session.execute(
                select(TelegramObject).where(TelegramObject.storage_key == k_missing)
            )
        ).scalar_one()
        other = (
            await session.execute(
                select(TelegramObject).where(TelegramObject.storage_key == k_present)
            )
        ).scalar_one()
    assert obj.file_path_cache == "documents/resolved_00001.ts"
    assert obj.file_path_expires_at is not None
    assert other.file_path_cache == "documents/existing.ts"

    # Non-telegram backend is a no-op
    local_settings = _settings(tmp_path, storage_backend="local")
    assert await storage_hygiene.backfill_file_path_cache_once(local_settings) == 0


# ---------------------------------------------------------------------------
# 5. Playback cache optimizations (_telegram_media)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_write_source_to_partial_local_streaming_cut_through_and_abort(
    tmp_path: Path, monkeypatch
) -> None:
    settings = _r2_configured_settings(tmp_path)
    store = TelegramStorage(settings)
    src = tmp_path / "source_seg.ts"
    src.write_bytes(b"0123456789abcdef")
    partial = tmp_path / "out" / "seg.partial"
    try:
        # Plain copy (no inflight)
        label = await tm._write_source_to_partial(
            store, str(src), str(partial), storage_key="s/seg_00000.ts"
        )
        assert label == "local_bot_api"
        assert partial.read_bytes() == b"0123456789abcdef"

        # With inflight: expected_size set immediately, first_chunk_ready set after
        # the FIRST flushed chunk (before the rest of the copy finishes).
        monkeypatch.setattr(tm, "_hls_chunk_size_for_key", lambda _k: 4)
        gate = asyncio.Event()
        flushed: list[int] = []
        real_write = tm._write_and_flush_sync

        def blocking_write(fh, payload):
            real_write(fh, payload)
            flushed.append(len(payload))
            if len(flushed) == 2:
                # Block on the SECOND chunk (after first_chunk_ready was set)
                # until the test observes cut-through readiness mid-copy.
                import time as _t

                deadline = _t.monotonic() + 2.0
                while not gate.is_set() and _t.monotonic() < deadline:
                    _t.sleep(0.005)

        monkeypatch.setattr(tm, "_write_and_flush_sync", blocking_write)
        partial2 = tmp_path / "out" / "seg2.partial"
        inflight = tm._InFlightSegment(
            key="s/seg_00001.ts",
            partial_path=str(partial2),
            cache_path=str(tmp_path / "cache" / "s" / "seg_00001.ts"),
            store=store,
            settings=settings,
            expected_size=0,
        )
        task = asyncio.create_task(
            tm._write_source_to_partial(
                store,
                str(src),
                str(partial2),
                storage_key="s/seg_00001.ts",
                inflight=inflight,
            )
        )
        try:
            await asyncio.wait_for(inflight.first_chunk_ready.wait(), timeout=2.0)
            assert inflight.expected_size == 16
            assert inflight.bytes_written == 4
            assert not task.done()
        finally:
            gate.set()
        assert await asyncio.wait_for(task, timeout=2.0) == "local_bot_api"
        assert inflight.bytes_written == 16
        assert partial2.read_bytes() == b"0123456789abcdef"
        monkeypatch.setattr(tm, "_write_and_flush_sync", real_write)

        # Abort path: should_abort true and no reader -> _ClientDisconnectedError
        monkeypatch.setattr(tm, "_hls_chunk_size_for_key", lambda _k: 4)

        async def should_abort() -> bool:
            return True

        with pytest.raises(tm._ClientDisconnectedError):
            await tm._write_source_to_partial(
                store,
                str(src),
                str(tmp_path / "out" / "seg_abort.partial"),
                storage_key="s/seg_00002.ts",
                should_abort=should_abort,
            )

        # With an attached reader (inflight.readers > 0), abort is not enforced.
        partial3 = tmp_path / "out" / "seg3.partial"
        inflight3 = tm._InFlightSegment(
            key="s/seg_00003.ts",
            partial_path=str(partial3),
            cache_path=str(tmp_path / "cache" / "s" / "seg_00003.ts"),
            store=store,
            settings=settings,
        )
        inflight3.readers = 1
        label3 = await tm._write_source_to_partial(
            store,
            str(src),
            str(partial3),
            storage_key="s/seg_00003.ts",
            should_abort=should_abort,
            inflight=inflight3,
        )
        assert label3 == "local_bot_api"
        assert partial3.read_bytes() == b"0123456789abcdef"
    finally:
        await store.client.close()


@pytest.mark.asyncio
async def test_cache_copy_on_repeat_threshold_and_bounded_map(tmp_path: Path) -> None:
    settings = _r2_configured_settings(
        tmp_path, telegram_cache_copy_on_repeat_min_hits=2
    )
    store = TelegramStorage(settings)
    tm._CACHE_COPY_HITS.clear()
    scheduled: list[asyncio.Task] = []

    def fake_track(prefix, task):
        scheduled.append(task)
        task.cancel()

    orig_track = tm._track_prefetch_task
    tm._track_prefetch_task = fake_track
    try:
        key = "twitch/u/sess/thumb.webp"
        src = str(tmp_path / "thumb.webp")
        tm._schedule_cache_copy(key, src, store)
        assert scheduled == []  # first cold hit does not copy
        assert tm._CACHE_COPY_HITS[(str(store.cache_dir), key)] == 1

        tm._schedule_cache_copy(key, src, store)
        assert len(scheduled) == 1  # second hit promotes to cache
        assert (str(store.cache_dir), key) not in tm._CACHE_COPY_HITS

        # Counter resets after scheduling: next call starts over at 1
        tm._schedule_cache_copy(key, src, store)
        assert len(scheduled) == 1
        assert tm._CACHE_COPY_HITS[(str(store.cache_dir), key)] == 1

        # min_hits=1 schedules every time
        settings_one = _r2_configured_settings(
            tmp_path, telegram_cache_copy_on_repeat_min_hits=1
        )
        store_one = TelegramStorage(settings_one)
        try:
            tm._schedule_cache_copy("a/b/c.ts", src, store_one)
            assert len(scheduled) == 2
        finally:
            await store_one.client.close()

        # Map stays bounded at _CACHE_COPY_HITS_MAX
        tm._CACHE_COPY_HITS.clear()
        for i in range(tm._CACHE_COPY_HITS_MAX + 5):
            tm._CACHE_COPY_HITS[(str(store.cache_dir), f"k{i}")] = 0
        tm._schedule_cache_copy("new/key.ts", src, store)
        assert len(tm._CACHE_COPY_HITS) <= tm._CACHE_COPY_HITS_MAX
        assert (str(store.cache_dir), "k0") not in tm._CACHE_COPY_HITS
    finally:
        tm._track_prefetch_task = orig_track
        for task in scheduled:
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        tm._CACHE_COPY_HITS.clear()
        await store.client.close()
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_evict_cache_protects_active_viewer_prefix(tmp_path: Path) -> None:
    cache_dir = tmp_path / "cache"
    active_dir = cache_dir / "twitch" / "u" / "active"
    idle_dir = cache_dir / "twitch" / "u" / "idle"
    active_dir.mkdir(parents=True)
    idle_dir.mkdir(parents=True)
    active_file = active_dir / "seg_00000.ts"
    idle_file = idle_dir / "seg_00001.ts"
    active_file.write_bytes(b"a" * 100)
    idle_file.write_bytes(b"b" * 100)
    # Active file is OLDER so LRU would pick it first if not protected.
    old = time.time() - 1000
    os.utime(active_file, (old, old))
    now = time.time()
    os.utime(idle_file, (now, now))

    cache_accounting.reset_for_tests()
    tm._ACTIVE_VIEWER_AT.clear()
    tm._note_viewer_activity("twitch/u/active")
    try:
        tm._evict_cache_sync(str(cache_dir), max_gb=150 / 1024**3)
        assert active_file.exists(), "active viewer prefix must not be evicted"
        assert not idle_file.exists()

        # Once viewer is stale, the same file is evictable again.
        tm._ACTIVE_VIEWER_AT["twitch/u/active"] = (
            time.monotonic() - tm._ACTIVE_VIEWER_TTL_SECONDS - 5
        )
        idle_file.write_bytes(b"b" * 100)
        os.utime(idle_file, (now, now))
        cache_accounting.register(str(idle_file))
        tm._evict_cache_sync(str(cache_dir), max_gb=150 / 1024**3)
        assert not active_file.exists()
    finally:
        tm._ACTIVE_VIEWER_AT.clear()
        cache_accounting.reset_for_tests()


@pytest.mark.asyncio
async def test_warm_playback_cache_caps_default_prewarm_and_skips_r2_mirrored(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    settings = _r2_configured_settings(tmp_path, telegram_post_finalize_prewarm_max_segments=8)
    storage = TelegramStorage(settings)
    prefix = f"twitch/u/warm-{uuid.uuid4().hex[:8]}/sess"
    manifest_key = f"{prefix}/index.m3u8"
    segs = [f"{prefix}/seg_{i:05d}.ts" for i in range(12)]
    async with session_scope() as session:
        for i, key in enumerate(segs):
            session.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid_w{i}",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                )
            )

    def _seed_manifest(store: TelegramStorage, mkey: str) -> None:
        mpath = store.cache_path_for(mkey)
        os.makedirs(os.path.dirname(mpath), exist_ok=True)
        with open(mpath, "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXT-X-ENDLIST\n")

    _seed_manifest(storage, manifest_key)

    downloaded: list[str] = []

    async def fake_download(_store, key, _settings, prefetched_obj=None):
        downloaded.append(key)

    monkeypatch.setattr(tm, "_download_key_to_cache", fake_download)
    cache_accounting.reset_for_tests()
    try:
        await tm.warm_playback_cache(storage, manifest_key, settings, max_segments=None)
        task = tm._PLAYBACK_WARM_TASKS.get(prefix)
        assert task is not None
        await asyncio.wait_for(task, timeout=5.0)
        # Default prewarm cap is 8 (settings), not the legacy 60.
        assert downloaded == segs[:8]
    finally:
        tm._PLAYBACK_WARM_TASKS.pop(prefix, None)
        cache_accounting.reset_for_tests()

    # Full R2 + configured: mirrored rows are skipped from warm, others still warmed.
    downloaded.clear()
    settings_full = _r2_configured_settings(tmp_path)
    prefix2 = f"twitch/u/warm-{uuid.uuid4().hex[:8]}/sess"
    manifest2 = f"{prefix2}/index.m3u8"
    segs2 = [f"{prefix2}/seg_{i:05d}.ts" for i in range(4)]
    async with session_scope() as session:
        for i, key in enumerate(segs2):
            session.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid_m2_{i}",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                    r2_state="mirrored" if i in (0, 2) else "pending",
                )
            )
    _seed_manifest(storage, manifest2)
    try:
        await tm.warm_playback_cache(storage, manifest2, settings_full, max_segments=6)
        task = tm._PLAYBACK_WARM_TASKS.get(prefix2)
        assert task is not None
        await asyncio.wait_for(task, timeout=5.0)
        assert downloaded == [segs2[1], segs2[3]]
    finally:
        tm._PLAYBACK_WARM_TASKS.pop(prefix2, None)
        await storage.client.close()

    # Early mode skips nothing even if DB rows are mirrored (edge early limit differs).
    downloaded.clear()
    settings_early = _r2_configured_settings(tmp_path, r2_offload_segments_mode="early")
    prefix3 = f"twitch/u/warm-{uuid.uuid4().hex[:8]}/sess"
    manifest3 = f"{prefix3}/index.m3u8"
    segs3 = [f"{prefix3}/seg_{i:05d}.ts" for i in range(2)]
    async with session_scope() as session:
        for i, key in enumerate(segs3):
            session.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid_m3_{i}",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                    r2_state="mirrored",
                )
            )
    storage3 = TelegramStorage(settings_early)
    _seed_manifest(storage3, manifest3)
    try:
        await tm.warm_playback_cache(storage3, manifest3, settings_early, max_segments=2)
        task = tm._PLAYBACK_WARM_TASKS.get(prefix3)
        assert task is not None
        await asyncio.wait_for(task, timeout=5.0)
        assert downloaded == segs3
    finally:
        tm._PLAYBACK_WARM_TASKS.pop(prefix3, None)
        await storage3.client.close()


@pytest.mark.asyncio
async def test_segment_window_r2_mirrored_and_seek_warm_skip(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    settings = _r2_configured_settings(tmp_path)
    storage = TelegramStorage(settings)
    prefix = f"twitch/u/win-{uuid.uuid4().hex[:8]}"
    manifest_key = f"{prefix}/index.m3u8"
    async with session_scope() as session:
        for idx, state in ((10, "mirrored"), (11, "mirrored"), (12, "mirrored"), (13, "pending")):
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_{idx:05d}.ts",
                    file_id=f"fid_win_{idx}",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                    r2_state=state,
                )
            )
    try:
        assert tm._r2_full_serve_enabled(settings) is True
        assert (
            await tm.segment_window_r2_mirrored(storage, manifest_key, 10, 2)
        ) is True
        assert (
            await tm.segment_window_r2_mirrored(storage, manifest_key, 10, 3)
        ) is False  # includes pending seg 13
        assert (
            await tm.segment_window_r2_mirrored(storage, manifest_key, 20, 2)
        ) is False  # no rows

        # Not full mode -> always False
        early = _r2_configured_settings(tmp_path, r2_offload_segments_mode="early")
        storage_early = TelegramStorage(early)
        try:
            assert tm._r2_full_serve_enabled(early) is False
            assert (
                await tm.segment_window_r2_mirrored(
                    storage_early, manifest_key, 10, 2
                )
            ) is False
            assert (
                await tm._mirrored_storage_keys(
                    storage_early, [f"{prefix}/seg_00010.ts"]
                )
            ) == set()
        finally:
            await storage_early.client.close()

        # Full mode: _mirrored_storage_keys returns only mirrored rows
        mirrored = await tm._mirrored_storage_keys(
            storage,
            [f"{prefix}/seg_00010.ts", f"{prefix}/seg_00013.ts"],
        )
        assert mirrored == {f"{prefix}/seg_00010.ts"}

        # warm_seek_cache filters out mirrored segments
        downloaded: list[str] = []

        async def fake_download(_store, key, _settings, prefetched_obj=None):
            downloaded.append(key)

        monkeypatch.setattr(tm, "_download_key_to_cache", fake_download)
        await tm.warm_seek_cache(storage, manifest_key, settings, target_segment=10, window=3)
        task = tm._SEEK_WARM_TASKS.pop(f"{prefix}:seek:10", None)
        if task is not None:
            await asyncio.wait_for(task, timeout=5.0)
        assert downloaded == [f"{prefix}/seg_00013.ts"]

        # warm_ahead_cache filters out mirrored segments too
        downloaded.clear()
        await tm.warm_ahead_cache(storage, manifest_key, settings, target_segment=10, window=3)
        entry = tm._AHEAD_WARM_TASKS.pop(prefix, None)
        if entry is not None:
            await asyncio.wait_for(entry[1], timeout=5.0)
        assert downloaded == [f"{prefix}/seg_00013.ts"]
    finally:
        await storage.client.close()


@pytest.mark.asyncio
async def test_playback_and_seek_hint_skip_warm_when_r2_window_mirrored(
    tmp_path: Path, monkeypatch
) -> None:
    from apps.api.routers import recordings

    settings = _r2_configured_settings(tmp_path)
    storage = TelegramStorage(settings)
    rec_id = uuid.uuid4()
    row = SimpleNamespace(
        storage_key=f"tiktok/nhan0.4/{rec_id}/index.m3u8",
        format="hls",
        start_seg_idx=None,
        end_seg_idx=None,
    )

    async def fake_owned(*_args, **_kwargs):
        return row

    warm_calls: list[str] = []

    async def spy_warm_playback(_store, _key, _settings, max_segments=None):
        warm_calls.append(f"playback:{max_segments}")

    async def spy_warm_seek(_store, _key, _settings, target_segment, window=3):
        warm_calls.append(f"seek:{target_segment}:{window}")

    async def spy_warm_ahead(_store, _key, _settings, target_segment, window=3):
        warm_calls.append(f"ahead:{target_segment}:{window}")

    async def r2_mirrored_true(*_args, **_kwargs):
        return True

    spawned: list[asyncio.Task] = []

    def fake_spawn(coro):
        task = asyncio.create_task(coro)
        spawned.append(task)
        return task

    monkeypatch.setattr(recordings, "_owned_recording", fake_owned)
    monkeypatch.setattr(recordings, "get_storage", lambda: storage)
    monkeypatch.setattr(recordings, "_spawn_background_task", fake_spawn)
    monkeypatch.setattr(tm, "warm_playback_cache", spy_warm_playback)
    monkeypatch.setattr(tm, "warm_seek_cache", spy_warm_seek)
    monkeypatch.setattr(tm, "warm_ahead_cache", spy_warm_ahead)
    monkeypatch.setattr(recordings, "ensure_not_suspended", lambda *_a, **_kw: None)
    monkeypatch.setattr(tm, "segment_window_r2_mirrored", r2_mirrored_true)

    async def fake_segment_index_for_time(*_args, **_kwargs):
        return 10

    monkeypatch.setattr(tm, "segment_index_for_time", fake_segment_index_for_time)

    fake_req = SimpleNamespace(state=SimpleNamespace(lang="vi"))
    fake_user = SimpleNamespace(id=uuid.uuid4())
    try:
        await recordings.playback_recording(
            rec_id, fake_req, prefetch=False, session=None, user=fake_user
        )
        # Resume path spawns _warm_from_resume, which must also skip warm when mirrored.
        await recordings.playback_recording(
            rec_id,
            fake_req,
            prefetch=False,
            start_seconds=120.0,
            session=None,
            user=fake_user,
        )
        if spawned:
            await asyncio.gather(*spawned)
        resp = await recordings.seek_hint(
            rec_id, fake_req, segment=12, time_seconds=None, hover=False, session=None, user=fake_user
        )
        assert resp.status_code == 202
        resp_ahead = await recordings.seek_hint(
            rec_id,
            fake_req,
            segment=12,
            time_seconds=None,
            ahead=True,
            session=None,
            user=fake_user,
        )
        assert resp_ahead.status_code == 202
        if spawned:
            await asyncio.gather(*spawned)
        assert warm_calls == []
    finally:
        await storage.client.close()


# ---------------------------------------------------------------------------
# 6. Finalize prewarm skip in full R2 mode + deletion R2 hook
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_finalize_prewarm_skips_when_full_r2_enabled(
    tmp_path: Path, monkeypatch
) -> None:
    calls: list[tuple] = []

    async def spy_warm(storage, key, settings):
        calls.append((storage, key, settings))

    monkeypatch.setattr(tm, "warm_playback_cache", spy_warm)
    storage = object()
    key = "tiktok/user/sess/index.m3u8"
    full = _r2_configured_settings(tmp_path, r2_offload_segments_mode="full")
    await finalize_module.prewarm_finalized_recording(storage, key, full)
    assert calls == []

    early = _r2_configured_settings(tmp_path, r2_offload_segments_mode="early")
    await finalize_module.prewarm_finalized_recording(storage, key, early)
    assert calls == [(storage, key, early)]

    full_unconfigured = _r2_configured_settings(
        tmp_path, r2_offload_segments_mode="full", r2_bucket=""
    )
    await finalize_module.prewarm_finalized_recording(storage, key, full_unconfigured)
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_telegram_delete_hooks_clean_r2_hot_objects(
    tmp_path: Path, monkeypatch
) -> None:
    await _ensure_tables()
    settings = _r2_configured_settings(tmp_path)
    storage = TelegramStorage(settings)
    prefix = f"twitch/u/del-{uuid.uuid4().hex[:8]}"
    key_seg = f"{prefix}/seg_00001.ts"
    key_init = f"{prefix}/init.mp4"
    key_manifest = f"{prefix}/index.m3u8"
    async with session_scope() as session:
        session.add_all(
            [
                TelegramObject(
                    storage_key=key_seg,
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                ),
                TelegramObject(
                    storage_key=key_init,
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp4",
                ),
                TelegramObject(
                    storage_key=key_manifest,
                    state="uploaded",
                    size_bytes=10,
                    content_type="application/x-mpegURL",
                ),
            ]
        )

    r2_calls: list[tuple[str, ...]] = []

    async def fake_delete(_settings, *keys):
        r2_calls.append(tuple(keys))
        return len(keys)

    monkeypatch.setattr(
        "packages.storage.r2_offload.delete_r2_hot_segments_best_effort",
        fake_delete,
    )
    try:
        # Manifest delete traverses every row under the prefix.
        await storage.delete(key_manifest)
        flat = [k for call in r2_calls for k in call]
        assert key_seg in flat
        assert key_init in flat

        # Non-manifest delete path cleans hot/<key> for that single key.
        r2_calls.clear()
        async with session_scope() as session:
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_00002.ts",
                    state="uploaded",
                    size_bytes=10,
                    content_type="video/mp2t",
                )
            )
        await storage.delete(f"{prefix}/seg_00002.ts")
        flat2 = [k for call in r2_calls for k in call]
        assert flat2 == [f"{prefix}/seg_00002.ts"]
    finally:
        await storage.client.close()


# ---------------------------------------------------------------------------
# 7. Lifecycle rules + schema migration
# ---------------------------------------------------------------------------


def test_r2_lifecycle_rules_keep_hot_follow_recording_lifecycle() -> None:
    script_path = REPO_ROOT / "scripts" / "cloudflare_setup.py"
    spec = importlib.util.spec_from_file_location("cloudflare_setup_r2", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    rules = mod.build_r2_lifecycle_rules()
    ids = {r["id"] for r in rules}
    assert "streamkeeper-expire-hot-segments-5d" not in ids
    assert "streamkeeper-expire-old-backups-3d" in ids
    assert "streamkeeper-expire-old-backups-14d" not in ids
    assert all(r["conditions"].get("prefix") != "hot/" for r in rules)
    by_prefix = {r["conditions"]["prefix"]: r for r in rules}
    assert by_prefix["exports/"]["deleteObjectsTransition"]["condition"]["maxAge"] == 86_400
    assert (
        by_prefix["backups/"]["deleteObjectsTransition"]["condition"]["maxAge"]
        == 3 * 86_400
    )


@pytest.mark.asyncio
async def test_schema_has_r2_mirror_columns_and_index() -> None:
    await _ensure_tables()
    await ensure_schema_compatibility()
    from sqlalchemy import text

    async with engine.begin() as conn:
        cols = {
            row[1]
            for row in (
                await conn.execute(text("PRAGMA table_info(telegram_objects)"))
            ).all()
        }
        idx = {
            row[1]
            for row in (
                await conn.execute(text("PRAGMA index_list(telegram_objects)"))
            ).all()
        }
    assert {"r2_state", "r2_mirrored_at", "r2_last_error", "r2_attempts"} <= cols
    assert "ix_telegram_objects_r2_state" in idx

import asyncio

import pytest

from apps.api.routers._telegram_media import _prefetch_next
from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


async def _settle_prefetch_tasks() -> None:
    """Stop the background prefetch tasks _prefetch_next spawned.

    _prefetch_next fires do_prefetch through asyncio.create_task, so those tasks
    keep calling store._get_cache_path after the awaited call already returned.
    Left alive they append into prefetch_keys *after* prefetch_keys.clear(), so
    one phase's keys leak into the next phase's assertion and the test fails at
    random. Cancelling keeps each phase's recorded keys to itself; the download
    itself is not what this test checks -- only which keys were selected.
    """
    pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)


def test_ascii_sorting_order():
    # Bắt buộc: "seg_00042.ts" < "seg_00042_p00.ts" < "seg_00043.ts"
    a = "seg_00042.ts"
    b = "seg_00042_p00.ts"
    c = "seg_00043.ts"
    assert a < b
    assert b < c


@pytest.mark.asyncio
async def test_prefetch_next_segments(tmp_path):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=str(tmp_path),
        telegram_prefetch_segments=3,
    )
    storage = TelegramStorage(settings)

    # 1. Tạo 200 segment cho session_1 và 5 segment cho session_2
    async with session_scope() as session:
        # Session 1
        for i in range(1, 201):
            # seg_00042 split thành p00 và p01
            if i == 42:
                obj_p00 = TelegramObject(
                    storage_key="session_1/seg_00042_p00.ts",
                    file_id="file_p00",
                    size_bytes=100,
                    content_type="video/mp2t",
                    state="uploaded",
                )
                obj_p01 = TelegramObject(
                    storage_key="session_1/seg_00042_p01.ts",
                    file_id="file_p01",
                    size_bytes=100,
                    content_type="video/mp2t",
                    state="uploaded",
                )
                session.add(obj_p00)
                session.add(obj_p01)
            else:
                # Trộn trạng thái không uploaded vào seg_00050.ts
                state = "pending" if i == 50 else "uploaded"
                obj = TelegramObject(
                    storage_key=f"session_1/seg_{i:05d}.ts",
                    file_id=f"file_{i}",
                    size_bytes=100,
                    content_type="video/mp2t",
                    state=state,
                )
                session.add(obj)

        # Session 2
        for i in range(1, 6):
            obj = TelegramObject(
                storage_key=f"session_2/seg_{i:05d}.ts",
                file_id=f"file_s2_{i}",
                size_bytes=100,
                content_type="video/mp2t",
                state="uploaded",
            )
            session.add(obj)

    # Mock logic do_prefetch để ta chỉ kiểm tra xem key nào được chọn prefetch
    prefetch_keys = []

    # Ở _telegram_media.py, do_prefetch là inner function nên ta không mock trực tiếp được.
    # Nhưng ta có thể mock store.client.stream_file và get_or_refresh_file_path.
    # Tuy nhiên cách dễ nhất là mock store._get_cache_path hoặc os.path.exists để ghi lại các key.
    original_get_cache_path = storage._get_cache_path
    def mock_get_cache_path(key):
        prefetch_keys.append(key)
        return original_get_cache_path(key)

    storage._get_cache_path = mock_get_cache_path

    # Test 1: prefetch từ seg_00048.ts. Mong đợi: seg_00049.ts, seg_00051.ts (do 50 ở state pending), seg_00052.ts
    # Đợi đã, store._get_cache_path được gọi 2 lần (một lần kiểm tra exists ở ngoài, một lần ở do_prefetch).
    # Ta chỉ cần check xem danh sách các key độc bản được tìm kiếm prefetch là gì.
    await _prefetch_next("session_1/seg_00048.ts", 3, storage, settings)
    await _settle_prefetch_tasks()

    unique_prefetched = sorted(list(set(prefetch_keys)))
    assert "session_1/seg_00049.ts" in unique_prefetched
    assert "session_1/seg_00051.ts" in unique_prefetched
    assert "session_1/seg_00052.ts" in unique_prefetched
    assert "session_1/seg_00050.ts" not in unique_prefetched  # state == pending
    assert len(unique_prefetched) <= 3

    # Test 2: prefetch từ seg_00041.ts (trước khi có split). Mong đợi: seg_00042_p00.ts, seg_00042_p01.ts, seg_00043.ts
    prefetch_keys.clear()
    await _prefetch_next("session_1/seg_00041.ts", 3, storage, settings)
    await _settle_prefetch_tasks()
    unique_prefetched_split = sorted(list(set(prefetch_keys)))
    assert unique_prefetched_split == [
        "session_1/seg_00042_p00.ts",
        "session_1/seg_00042_p01.ts",
        "session_1/seg_00043.ts"
    ]

    # Test 3: prefetch segment cuối cùng seg_00200.ts -> trả về rỗng, không lỗi
    prefetch_keys.clear()
    await _prefetch_next("session_1/seg_00200.ts", 3, storage, settings)
    await _settle_prefetch_tasks()
    assert len(prefetch_keys) == 0

    # Test 4: warm_seek_cache (YouTube-style seek-ahead)
    from unittest.mock import patch

    from apps.api.routers._telegram_media import (
        _PLAYBACK_WARM_TASKS,
        _SEEK_WARM_TASKS,
        warm_playback_cache,
        warm_seek_cache,
    )
    downloaded_keys = []
    async def mock_download(st, k, sett, prefetched_obj=None):
        downloaded_keys.append(k)

    with patch("apps.api.routers._telegram_media._download_key_to_cache", side_effect=mock_download):
        # Seek tới segment 100
        await warm_seek_cache(storage, "session_1/index.m3u8", settings, target_segment=100, window=5)
        task = _SEEK_WARM_TASKS.get("session_1:seek:100")
        if task:
            await task

    # Tải segment seek đích và vùng nhỏ phía trước; không tải ngược xa.
    assert any("seg_00100.ts" in k for k in downloaded_keys)
    assert any("seg_00105.ts" in k for k in downloaded_keys)
    assert not any("seg_00098.ts" in k for k in downloaded_keys)
    assert downloaded_keys[0] == "session_1/seg_00100.ts"
    assert len(downloaded_keys) > 0

    # Playback warming must fetch the first segment before its look-ahead
    # window, so prewarming does not consume bandwidth ahead of first frame.
    playback_keys = []

    async def mock_playback_download(_store, key, _settings, prefetched_obj=None):
        playback_keys.append(key)

    with patch("apps.api.routers._telegram_media._download_key_to_cache", side_effect=mock_playback_download):
        await warm_playback_cache(storage, "session_2/index.m3u8", settings, max_segments=3)
        task = _PLAYBACK_WARM_TASKS.get("session_2")
        if task:
            await task

    assert playback_keys[0] == "session_2/seg_00001.ts"
    assert playback_keys == [
        "session_2/seg_00001.ts",
        "session_2/seg_00002.ts",
        "session_2/seg_00003.ts",
    ]


@pytest.mark.asyncio
async def test_key_lock_exclusion() -> None:
    from apps.api.routers._telegram_media import _KeyLock

    order: list[str] = []

    async def worker(worker_id: int, key: str, delay: float):
        async with _KeyLock(key):
            order.append(f"enter_{worker_id}")
            await asyncio.sleep(delay)
            order.append(f"exit_{worker_id}")

    await asyncio.gather(worker(1, "same_key", 0.05), worker(2, "same_key", 0.05))
    assert order in (
        ["enter_1", "exit_1", "enter_2", "exit_2"],
        ["enter_2", "exit_2", "enter_1", "exit_1"],
    )


@pytest.mark.asyncio
async def test_key_lock_concurrency() -> None:
    from apps.api.routers._telegram_media import _KeyLock

    order: list[str] = []

    async def worker(worker_id: int, key: str, delay: float):
        async with _KeyLock(key):
            order.append(f"enter_{worker_id}")
            await asyncio.sleep(delay)
            order.append(f"exit_{worker_id}")

    await asyncio.gather(worker(1, "key1", 0.1), worker(2, "key2", 0.1))
    assert "enter_1" in order[:2]
    assert "enter_2" in order[:2]


@pytest.mark.asyncio
async def test_key_lock_no_leak() -> None:
    from apps.api.routers._telegram_media import _KeyLock, _prefetch_key_locks

    key = "leak_test_key"
    assert key not in _prefetch_key_locks
    entered_1 = asyncio.Event()
    release_1 = asyncio.Event()

    async def worker1():
        async with _KeyLock(key):
            entered_1.set()
            await release_1.wait()

    async def worker2():
        async with _KeyLock(key):
            pass

    t1 = asyncio.create_task(worker1())
    await entered_1.wait()
    assert key in _prefetch_key_locks
    assert _prefetch_key_locks[key][1] == 1

    t2 = asyncio.create_task(worker2())
    await asyncio.sleep(0.01)
    assert _prefetch_key_locks[key][1] == 2

    release_1.set()
    await asyncio.gather(t1, t2)
    assert key not in _prefetch_key_locks


@pytest.mark.asyncio
async def test_finalize_cache_file_guard(tmp_path, monkeypatch) -> None:
    import os
    from unittest.mock import MagicMock

    from apps.api.routers._telegram_media import _finalize_cache_file

    partial_file = tmp_path / "test.ts.partial"
    target_file = tmp_path / "test.ts"
    partial_file.write_text("partial content")

    mock_settings = MagicMock()
    mock_settings.telegram_cache_max_gb = 1.0
    mock_store = MagicMock()
    mock_store.cache_dir = str(tmp_path)

    target_file.write_text("completed content")
    monkeypatch.setattr(os, "replace", lambda _src, _dst: (_ for _ in ()).throw(FileNotFoundError("Mock")))
    await _finalize_cache_file(str(partial_file), str(target_file), mock_store, mock_settings)

    target_file.unlink()
    with pytest.raises(FileNotFoundError):
        await _finalize_cache_file(str(partial_file), str(target_file), mock_store, mock_settings)

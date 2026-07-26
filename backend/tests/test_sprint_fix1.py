import asyncio
import inspect
import os
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import select

import apps.worker.main as worker_main
from apps.api.routers.recordings import delete_recording
from apps.postprocess_worker.jobs import delete_sweep_once, delete_sweeper_loop
from apps.worker.queue import finalize_queue
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope


async def _setup_db():
    while not finalize_queue.empty():
        try:
            finalize_queue.get_nowait()
            finalize_queue.task_done()
        except Exception:
            break
    finalize_queue._queued.clear()

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.mark.asyncio
async def test_delete_sweep_once_enqueues_deleting_no_error() -> None:
    await _setup_db()

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_sweep/index.m3u8",
            format="hls",
            state="deleting",
            delete_error=None,
        )
        session.add(rec_file)
        await session.commit()
        rec_id = rec_file.id

    queued = await delete_sweep_once()
    assert queued == 1

    job = finalize_queue.get_nowait()
    assert job == ("delete_recording", str(rec_id))
    finalize_queue.task_done()


@pytest.mark.asyncio
async def test_delete_sweep_once_skips_active_deleted_or_error() -> None:
    await _setup_db()

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session1 = RecordingSession(target_id=target.id, status="completed")
        rec_session2 = RecordingSession(target_id=target.id, status="completed")
        rec_session3 = RecordingSession(target_id=target.id, status="completed")
        session.add_all([rec_session1, rec_session2, rec_session3])
        await session.flush()

        rec_active = RecordingFile(
            session_id=rec_session1.id,
            storage_key="recordings/test_active/index.m3u8",
            format="hls",
            state="active",
        )
        rec_deleted = RecordingFile(
            session_id=rec_session2.id,
            storage_key="recordings/test_deleted/index.m3u8",
            format="hls",
            state="deleted",
        )
        rec_error = RecordingFile(
            session_id=rec_session3.id,
            storage_key="recordings/test_error/index.m3u8",
            format="hls",
            state="deleting",
            delete_error="Some error",
        )
        session.add_all([rec_active, rec_deleted, rec_error])
        await session.commit()

    queued = await delete_sweep_once()
    assert queued == 0
    assert finalize_queue.empty()


@pytest.mark.asyncio
async def test_delete_sweep_once_deduplicates() -> None:
    await _setup_db()

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_dedup/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.commit()

    queued_first = await delete_sweep_once()
    assert queued_first == 1

    queued_second = await delete_sweep_once()
    assert queued_second == 0


@pytest.mark.asyncio
async def test_delete_endpoint_202_even_if_queue_full(monkeypatch) -> None:
    await _setup_db()

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash="hash_key_fix1")
        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add_all([user, target])
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_endpoint/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(rec_file)
        await session.flush()

        user_target = UserTarget(user_id=user.id, target_id=target.id)
        session.add(user_target)
        await session.commit()

        rec_id = rec_file.id
        user_obj = user

    async def mock_put_unique(*args, **kwargs):
        return False

    monkeypatch.setattr(finalize_queue, "put_unique", mock_put_unique)

    request = DummyRequest()
    async with session_scope() as session:
        db_user = (await session.execute(select(User).where(User.id == user_obj.id))).scalar_one()
        res = await delete_recording(rec_id, request, session, db_user)
        assert res == {"detail": "deletion_accepted", "recording_id": str(rec_id)}

    async with session_scope() as session2:
        row = (await session2.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleting"


def test_main_registers_delete_sweeper() -> None:
    """The sweeper is useless unless the worker entrypoint actually runs it."""
    source = inspect.getsource(worker_main.main)
    assert '_supervised_loop("delete_sweeper", delete_sweeper_loop)' in source
    assert worker_main.delete_sweeper_loop is delete_sweeper_loop


@pytest.mark.asyncio
async def test_key_lock_exclusion() -> None:
    from apps.api.routers._telegram_media import _KeyLock
    order = []

    async def worker(worker_id: int, key: str, delay: float):
        async with _KeyLock(key):
            order.append(f"enter_{worker_id}")
            await asyncio.sleep(delay)
            order.append(f"exit_{worker_id}")

    # Run concurrently for the same key
    await asyncio.gather(
        worker(1, "same_key", 0.05),
        worker(2, "same_key", 0.05)
    )

    if order[0] == "enter_1":
        assert order == ["enter_1", "exit_1", "enter_2", "exit_2"]
    else:
        assert order == ["enter_2", "exit_2", "enter_1", "exit_1"]


@pytest.mark.asyncio
async def test_key_lock_concurrency() -> None:
    from apps.api.routers._telegram_media import _KeyLock
    order = []

    async def worker(worker_id: int, key: str, delay: float):
        async with _KeyLock(key):
            order.append(f"enter_{worker_id}")
            await asyncio.sleep(delay)
            order.append(f"exit_{worker_id}")

    # Run concurrently for different keys
    await asyncio.gather(
        worker(1, "key1", 0.1),
        worker(2, "key2", 0.1)
    )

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

    # Lúc này worker1 đang giữ lock
    assert key in _prefetch_key_locks
    assert _prefetch_key_locks[key][1] == 1

    t2 = asyncio.create_task(worker2())
    # Chờ một khoảng rất ngắn để worker2 thực thi __aenter__ và tăng ref count
    await asyncio.sleep(0.01)

    assert _prefetch_key_locks[key][1] == 2

    # Giải phóng worker1 để nó nhả lock
    release_1.set()
    await asyncio.gather(t1, t2)

    assert key not in _prefetch_key_locks


@pytest.mark.asyncio
async def test_finalize_cache_file_guard(tmp_path, monkeypatch) -> None:
    from apps.api.routers._telegram_media import _finalize_cache_file

    partial_file = tmp_path / "test.ts.partial"
    target_file = tmp_path / "test.ts"

    partial_file.write_text("partial content")

    mock_settings = MagicMock()
    mock_settings.telegram_cache_max_gb = 1.0
    mock_store = MagicMock()
    mock_store.cache_dir = str(tmp_path)

    # 1. When target_file exists, os.replace FileNotFoundError is guarded (ignored)
    target_file.write_text("completed content")

    def mock_replace_fnf(src, dst):
        raise FileNotFoundError("Mock FileNotFoundError")

    monkeypatch.setattr(os, "replace", mock_replace_fnf)

    # Should not raise exception
    await _finalize_cache_file(str(partial_file), str(target_file), mock_store, mock_settings)

    # 2. When target_file does not exist, FileNotFoundError must be raised
    target_file.unlink()
    with pytest.raises(FileNotFoundError):
        await _finalize_cache_file(str(partial_file), str(target_file), mock_store, mock_settings)


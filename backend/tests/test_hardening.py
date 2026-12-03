"""Regression coverage for concurrency, storage atomicity, SSE queue policies, and DB invariants."""
from __future__ import annotations

import asyncio
import errno
import os
import shutil
import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy import event, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from apps.api.routers import events as events_module
from apps.api.routers.events import SSEBroadcaster, _sse
from apps.poller import main as poller
from apps.recorder_worker import main as recorder_main
from apps.worker.queue import FinalizeQueue
from packages.core.settings import Settings
from packages.db.models import Base, Platform, RecordingFile, RecordingSession, Target
from packages.db.session import _database_url_or_error
from packages.storage.local import LocalStorage


def test_database_url_must_exist_before_engine_creation() -> None:
    settings = Settings(env="development", secret_key="test-secret", database_url=None)
    with pytest.raises(ValueError, match="DATABASE_URL must be set"):
        _database_url_or_error(settings.database_url)
    assert _database_url_or_error("postgresql+asyncpg://u:p@db/app").startswith("postgresql+")
    assert _database_url_or_error("sqlite+aiosqlite:////tmp/app.db").startswith("sqlite+")


# đặc tả đổi từ blocking sang non-blocking ở Sprint 3B.5.
@pytest.mark.asyncio
async def test_finalize_queue_reserves_atomically_and_rolls_back_cancelled_put() -> None:
    queue = FinalizeQueue(maxsize=1)
    first, second = await asyncio.gather(queue.put_unique("same"), queue.put_unique("same"))
    assert sorted((first, second)) == [False, True]
    assert await queue.get() == "same"
    queue.ack("same")
    queue.task_done()

    # queue maxsize=1, đã đầy
    await queue.put_unique("occupied")
    res = await asyncio.wait_for(queue.put_unique("rejected"), timeout=0.05)
    assert res is False
    assert ("finalize", "rejected") not in queue._queued
    assert queue.qsize() == 1



# --- LOCAL STORAGE TESTS ---

def _storage(tmp_path: Path) -> LocalStorage:
    return LocalStorage(Settings(env="development", secret_key="test-secret", local_media_root=str(tmp_path)))


def test_local_storage_same_filesystem_and_existing_dest(tmp_path: Path) -> None:
    storage = _storage(tmp_path / "media")
    source = tmp_path / "source"
    source.write_bytes(b"content-12345")
    destination = storage._abs("recording.mp4")

    # Same filesystem atomic move
    storage._copy(str(source), destination)
    assert Path(destination).read_bytes() == b"content-12345"
    assert not source.exists()

    # Existing same-size destination (idempotent return)
    source.write_bytes(b"content-12345")
    storage._copy(str(source), destination)
    assert source.exists()

    # Existing wrong-size destination (replaces)
    Path(destination).write_bytes(b"wrong")
    storage._copy(str(source), destination)
    assert Path(destination).read_bytes() == b"content-12345"
    assert not source.exists()


def test_local_storage_exdev_and_failures_never_lose_last_copy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    storage = _storage(tmp_path / "media")
    source = tmp_path / "source"
    source.write_bytes(b"payload-data")
    destination = storage._abs("recording.mp4")
    real_replace = os.replace
    real_copyfileobj = shutil.copyfileobj

    # 1. EXDEV success
    def exdev_once(src: str, dst: str) -> None:
        if src == str(source):
            raise OSError(errno.EXDEV, "cross-device link")
        real_replace(src, dst)

    monkeypatch.setattr("packages.storage.local.os.replace", exdev_once)
    storage._copy(str(source), destination)
    assert Path(destination).read_bytes() == b"payload-data"
    assert not source.exists()

    # 2. Copy failure during EXDEV
    failed_source = tmp_path / "failed_src"
    failed_source.write_bytes(b"payload-data")

    def exdev_failed_copy(src: str, dst: str) -> None:
        if src == str(failed_source):
            raise OSError(errno.EXDEV, "cross-device link")
        real_replace(src, dst)

    monkeypatch.setattr("packages.storage.local.os.replace", exdev_failed_copy)
    monkeypatch.setattr("packages.storage.local.shutil.copyfileobj", lambda *_: (_ for _ in ()).throw(OSError("copy error")))

    with pytest.raises(OSError, match="copy error"):
        storage._copy(str(failed_source), storage._abs("failed.mp4"))
    assert failed_source.exists()
    assert not Path(storage._abs("failed.mp4.partial")).exists()

    # 3. Rename destination failure during EXDEV
    failed_dest_source = tmp_path / "failed_dest_src"
    failed_dest_source.write_bytes(b"payload-data")
    target_dest = storage._abs("failed_dest.mp4")
    partial_path = target_dest + ".partial"

    def exdev_failed_rename(src: str, dst: str) -> None:
        if src == str(failed_dest_source):
            raise OSError(errno.EXDEV, "cross-device link")
        if src == partial_path:
            raise OSError(errno.EACCES, "permission denied on rename")
        real_replace(src, dst)

    monkeypatch.setattr("packages.storage.local.os.replace", exdev_failed_rename)
    monkeypatch.setattr("packages.storage.local.shutil.copyfileobj", real_copyfileobj)

    with pytest.raises(OSError, match="permission denied"):
        storage._copy(str(failed_dest_source), target_dest)
    assert failed_dest_source.exists()
    assert not Path(partial_path).exists()


# --- SSE BROADCASTER TESTS ---

def test_no_private_asyncio_queue_fields_in_events_py() -> None:
    import inspect
    source = inspect.getsource(events_module)
    for private_attr in ("_queue", "_unfinished_tasks", "_finished", "_putters"):
        assert private_attr not in source, f"Forbidden private attribute {private_attr} found in events.py"


@pytest.mark.asyncio
async def test_sse_progress_dropped_when_full() -> None:
    broadcaster = SSEBroadcaster()
    user_id = uuid.uuid4()
    queue = broadcaster.subscribe(user_id)
    for i in range(queue.maxsize):
        queue.put_nowait(_sse({"type": "session.progress", "n": i}))

    # Extra progress event should be dropped silently
    extra_progress = _sse({"type": "session.progress", "n": 999})
    broadcaster._enqueue(queue, extra_progress, "session.progress", user_id)
    assert not broadcaster.close_event(queue).is_set()
    assert queue.full()
    broadcaster.unsubscribe(queue)
    if broadcaster._task:
        broadcaster._task.cancel()


@pytest.mark.asyncio
async def test_sse_lifecycle_event_closes_slow_subscriber() -> None:
    broadcaster = SSEBroadcaster()
    user_id = uuid.uuid4()
    slow_q = broadcaster.subscribe(user_id)
    healthy_q = broadcaster.subscribe(user_id)

    for i in range(slow_q.maxsize):
        slow_q.put_nowait(_sse({"type": "session.progress", "n": i}))

    lifecycle = _sse({"type": "session.completed", "session_id": "s1"})
    broadcaster._enqueue(slow_q, lifecycle, "session.completed", user_id)
    broadcaster._enqueue(healthy_q, lifecycle, "session.completed", user_id)

    assert broadcaster.close_event(slow_q).is_set()
    assert not broadcaster.close_event(healthy_q).is_set()
    assert await healthy_q.get() == lifecycle
    assert slow_q not in broadcaster._subscribers

    broadcaster.unsubscribe(slow_q)
    broadcaster.unsubscribe(healthy_q)
    if broadcaster._task:
        broadcaster._task.cancel()


# --- DB INVARIANT & POLLER TESTS ---

@pytest.mark.asyncio
async def test_sqlite_db_invariants_and_session_lifecycle(tmp_path: Path) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'db.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    async with factory() as session:
        platform = Platform(code="test", display_name="Test", adapter_class="test.Adapter")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="person")
        session.add(target)
        await session.flush()

        # 1. Multiple per-user RecordingFile clips per session succeed, while
        # duplicate (session_id, storage_key) is rejected.
        rec1 = RecordingSession(target_id=target.id, status="completed")
        session.add(rec1)
        await session.commit()

    async with factory() as session:
        session.add_all([
            RecordingFile(session_id=rec1.id, storage_key="a.m3u8"),
            RecordingFile(session_id=rec1.id, storage_key="b.m3u8"),
        ])
        await session.commit()

    async with factory() as session:
        session.add(RecordingFile(session_id=rec1.id, storage_key="a.m3u8"))
        with pytest.raises(IntegrityError):
            await session.commit()
        await session.rollback()

    # 2. Unique active session per target
    async def create_active() -> bool:
        try:
            async with factory() as session:
                session.add(RecordingSession(target_id=target.id, status="pending"))
                await session.commit()
            return True
        except IntegrityError:
            return False

    assert sorted(await asyncio.gather(create_active(), create_active())) == [False, True]

    # 3. After active session completes, a new active session CAN be created
    async with factory() as session:
        active_rec = (await session.execute(
            select(RecordingSession).where(RecordingSession.target_id == target.id, RecordingSession.status == "pending")
        )).scalar_one()
        active_rec.status = "completed"
        await session.commit()

    assert await create_active() is True

    await engine.dispose()


def test_poller_datetime_normalizes_naive_sqlite_and_aware_postgres() -> None:
    now = datetime(2026, 1, 1, 0, 2, tzinfo=UTC)
    naive = datetime(2026, 1, 1, 0, 0, 0)  # noqa: DTZ001
    aware = datetime(2026, 1, 1, 7, 0, 0, tzinfo=timezone(timedelta(hours=7)))
    assert poller._as_utc(naive).tzinfo is UTC
    assert poller._as_utc(aware) == datetime(2026, 1, 1, 0, 0, tzinfo=UTC)
    assert not poller._is_due(SimpleNamespace(last_checked_at=aware, check_interval_seconds=180), now)
    assert poller._is_due(SimpleNamespace(last_checked_at=naive, check_interval_seconds=60), now)


@pytest.mark.asyncio
async def test_poller_open_session_integrity_error_handling(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'poller.sqlite'}")

    @event.listens_for(engine.sync_engine, "connect")
    def _enable_fk(dbapi_connection, _):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()

    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr("apps.poller.main.session_scope", mock_session_scope)

    async with factory() as session:
        platform = Platform(code="test", display_name="Test", adapter_class="test.Adapter")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="poller_target")
        session.add(target)
        await session.commit()
        target_id = target.id

    # Open session 1: succeeds
    assert await poller._open_session(target_id, "room1") is True

    # Open session 2 while session 1 is active: returns False and logs session.already_active
    assert await poller._open_session(target_id, "room2") is False

    # Foreign key violation or non-active IntegrityError: must be re-raised
    bad_target_id = uuid.uuid4()
    with pytest.raises(IntegrityError):
        await poller._open_session(bad_target_id, "room3")

    await engine.dispose()


# --- RECORDER WORKER SHUTDOWN TEST ---

@pytest.mark.asyncio
async def test_recorder_worker_graceful_shutdown_order(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    close_calls = []

    mock_registry = AsyncMock()
    mock_registry.codes = MagicMock(return_value=["test"])
    mock_registry.close.side_effect = lambda: close_calls.append("registry.close")

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'shutdown.sqlite'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            yield session

    monkeypatch.setattr("apps.recorder_worker.main.session_scope", mock_session_scope)
    monkeypatch.setattr("apps.recorder_worker.main.build_registry", AsyncMock(return_value=mock_registry))
    monkeypatch.setattr("apps.recorder_worker.main.recover_orphans", AsyncMock())
    monkeypatch.setattr("apps.recorder_worker.main.configure_logging", lambda: None)
    monkeypatch.setattr("apps.recorder_worker.main.supervisor.free_disk_gb", lambda _path: 100.0)

    task = asyncio.create_task(recorder_main.run())
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task

    assert "registry.close" in close_calls
    await engine.dispose()


@pytest.mark.asyncio
async def test_recorder_session_cancellation_before_ffmpeg(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'recorder_cancel.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr("apps.recorder_worker.main.session_scope", mock_session_scope)

    async with factory() as session:
        platform = Platform(code="test", display_name="Test", adapter_class="test.Adapter")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="cancel_target")
        session.add(target)
        await session.flush()
        recording = RecordingSession(target_id=target.id, status="claimed")
        session.add(recording)
        await session.commit()
        session_id = recording.id

    async def _hang(*_):
        await asyncio.sleep(100)

    mock_adapter = AsyncMock()
    mock_adapter.get_stream_renditions.side_effect = _hang

    mock_registry = MagicMock()
    mock_registry.get.return_value = mock_adapter

    settings = Settings(env="development", secret_key="test-secret", recorder_local_scratch_dir=str(tmp_path / "tmp"))

    task = asyncio.create_task(recorder_main.run_session(mock_registry, settings, session_id))
    await asyncio.sleep(0.05)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    async with factory() as session:
        rec = await session.get(RecordingSession, session_id)
        assert rec.status in ("claimed", "recording")
        assert rec.status != "completed"
    await engine.dispose()


@pytest.mark.asyncio
async def test_recorder_shutdown_full_queue_orphan_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'full_queue.sqlite'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def mock_session_scope():
        async with factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr("apps.recorder_worker.main.session_scope", mock_session_scope)

    async with factory() as session:
        platform = Platform(code="test", display_name="Test", adapter_class="test.Adapter")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="full_q_target")
        session.add(target)
        await session.flush()
        recording = RecordingSession(target_id=target.id, status="recording")
        session.add(recording)
        await session.commit()
        session_id = recording.id

    sdir = tmp_path / "tmp" / str(session_id)
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "part_000.mkv").write_bytes(b"video-data")

    async def _hang_queue(*_):
        await asyncio.sleep(100)

    # Simulate full finalize queue where enqueue times out during cancellation
    mock_queue = AsyncMock()
    mock_queue.put_unique.side_effect = _hang_queue
    monkeypatch.setattr("apps.worker.queue.finalize_queue", mock_queue)

    settings = Settings(env="development", secret_key="test-secret", recorder_local_scratch_dir=str(tmp_path / "tmp"))

    try:
        await asyncio.shield(recorder_main._set_status(session_id, "finalizing", ended=True))
        await asyncio.wait_for(recorder_main._enqueue_finalize(settings, session_id), timeout=0.1)
    except (TimeoutError, asyncio.TimeoutError, asyncio.CancelledError, Exception):
        pass

    async with factory() as session:
        rec = await session.get(RecordingSession, session_id)
        assert rec.status == "finalizing"
        rec.heartbeat_at = datetime.now(UTC) - timedelta(seconds=200)
        await session.commit()

    enqueue_calls = []
    real_mock_queue = AsyncMock()
    async def _mock_put(*args):
        enqueue_calls.append(args[-1])
        return True
    real_mock_queue.put_unique.side_effect = _mock_put
    monkeypatch.setattr("apps.worker.queue.finalize_queue", real_mock_queue)

    await recorder_main.recover_orphans(settings)
    assert str(session_id) in enqueue_calls

    await engine.dispose()

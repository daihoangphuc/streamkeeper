import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import event, select

from apps.api.routers.health import healthz
from apps.postprocess_worker.jobs import retention_cleanup, telegram_reconcile_loop
from apps.worker.queue import finalize_queue
from packages.core.settings import get_settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


async def _setup_db():
    while not finalize_queue.empty():
        try:
            finalize_queue.get_nowait()
            finalize_queue.task_done()
        except Exception:
            break
    finalize_queue._queued.clear()

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


# --- Task 3.1 Tests ---

@pytest.mark.asyncio
async def test_reconcile_requeues_finalize_when_upload_complete(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id

        obj = TelegramObject(
            storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
            size_bytes=100,
            sha256="some_sha",
            content_type="application/x-mpegURL",
            state="uploaded",
            file_id="file_123",
            message_id=456,
            chat_id="-1001234567890"
        )
        session.add(obj)
        await session.commit()

    # Mock loop của telegram_reconcile_loop để nó chỉ chạy đúng 1 lần
    original_sleep = asyncio.sleep
    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)
    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_does_not_requeue_when_recording_file_exists(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id

        # Có RecordingFile tương ứng
        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"recordings/{rec_session.id}/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(rec_file)

        # Tạo TelegramObject thật
        obj = TelegramObject(
            storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
            size_bytes=100,
            sha256="some_sha",
            content_type="application/x-mpegURL",
            state="uploaded",
            file_id="file_123",
            message_id=456,
            chat_id="-1001234567890"
        )
        session.add(obj)
        await session.commit()

    original_sleep = asyncio.sleep
    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)
    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_skips_live_recording_session(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        # status="recording", heartbeat MỚI (chưa quá 90s)
        rec_session = RecordingSession(
            target_id=target.id,
            status="recording",
            heartbeat_at=datetime.now(UTC) - timedelta(seconds=10)
        )
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id

        # Tạo TelegramObject thật
        obj = TelegramObject(
            storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
            size_bytes=100,
            sha256="some_sha",
            content_type="application/x-mpegURL",
            state="uploaded",
            file_id="file_123",
            message_id=456,
            chat_id="-1001234567890"
        )
        session.add(obj)
        await session.commit()

    original_sleep = asyncio.sleep
    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)
    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_skips_session_with_no_objects(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        # status="finalizing", nhưng không có object nào thuộc prefix này trong TelegramObject
        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.commit()

        session_id = rec_session.id

    original_sleep = asyncio.sleep
    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)
    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_does_not_repeat_warning_for_permanently_lost_scratch(monkeypatch, tmp_path) -> None:
    from apps.postprocess_worker import reconcile

    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    obj_id = uuid4()
    async with session_scope() as session:
        from sqlalchemy import delete

        await session.execute(delete(TelegramObject))
        session.add(
            TelegramObject(
                id=obj_id,
                storage_key=f"{uuid4()}/seg_00001.ts",
                size_bytes=188,
                content_type="video/mp2t",
                state="failed",
                attempts=0,
                last_error="Scratch file lost",
            )
        )

    warning_events: list[str] = []
    monkeypatch.setattr(reconcile.log, "warning", lambda event, **_kwargs: warning_events.append(event))

    original_sleep = asyncio.sleep

    async def cancel_after_one_pass(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", cancel_after_one_pass)
    with pytest.raises(asyncio.CancelledError):
        await reconcile.telegram_reconcile_loop()

    assert "telegram.reconcile.scratch_lost" not in warning_events


# --- Task 3.2 Tests ---

@pytest.mark.asyncio
async def test_healthz_ok_with_zero_users_returns_200() -> None:
    await _setup_db()
    async with session_scope() as session:
        from sqlalchemy import delete

        from packages.db.models import AuditLog, OrganizationMember, User, UserRecording, UserTarget
        await session.execute(delete(UserTarget))
        await session.execute(delete(UserRecording))
        await session.execute(delete(OrganizationMember))
        await session.execute(delete(AuditLog))
        await session.execute(delete(User))
        await session.commit()

    resp = await healthz()
    if isinstance(resp, dict):
        assert resp["status"] == "ok"
        assert resp["users"] == 0
        assert resp["warning"] == "no users provisioned"
    else:
        assert resp.status_code == 200
        import json
        data = json.loads(resp.body.decode())
        assert data["status"] == "ok"
        assert data["users"] == 0
        assert data["warning"] == "no users provisioned"


@pytest.mark.asyncio
async def test_healthz_returns_503_when_table_missing(monkeypatch) -> None:
    await _setup_db()
    # Mock engine.connect to raise exception
    class FakeConn:
        async def execute(self, *args, **kwargs):
            raise Exception("no such table: users")
        async def __aenter__(self):
            return self
        async def __aexit__(self, exc_type, exc_val, exc_tb):
            pass

    monkeypatch.setattr("sqlalchemy.ext.asyncio.AsyncEngine.connect", lambda self: FakeConn())

    resp = await healthz()
    assert resp.status_code == 503
    import json
    data = json.loads(resp.body.decode())
    assert data["status"] == "degraded"
    assert "no such table: users" in data["reason"]


@pytest.mark.asyncio
async def test_healthz_ok_with_user() -> None:
    await _setup_db()
    async with session_scope() as session:
        from sqlalchemy import delete

        from packages.db.models import AuditLog, OrganizationMember, User, UserRecording, UserTarget
        await session.execute(delete(UserTarget))
        await session.execute(delete(UserRecording))
        await session.execute(delete(OrganizationMember))
        await session.execute(delete(AuditLog))
        await session.execute(delete(User))
        user = User(email="test_healthz@example.com", api_key_hash="hash123", role="owner")
        session.add(user)
        await session.commit()

    resp = await healthz()
    if isinstance(resp, dict):
        assert resp["status"] == "ok"
        assert resp["users"] == 1
    else:
        assert resp.status_code == 200
        import json
        data = json.loads(resp.body.decode())
        assert data["status"] == "ok"
        assert data["users"] == 1


# --- Task 3.4 Tests ---

@pytest.mark.asyncio
async def test_ts_segment_skips_sha256(monkeypatch, tmp_path) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    storage = TelegramStorage(settings)

    async def mock_send_document(path, filename, content_type):
        return {"file_id": "file_123", "message_id": 456, "chat_id": "chat_789"}
    monkeypatch.setattr(storage.client, "send_document", mock_send_document)

    m3u8_file = tmp_path / "index.m3u8"
    m3u8_file.write_text("playlist content")

    ts_file = tmp_path / "seg.ts"
    ts_file.write_text("ts segment data")

    await storage.upload_file(str(m3u8_file), "recordings/test_sha/index.m3u8", "application/x-mpegURL")

    async with session_scope() as session:
        obj_m3u8 = (await session.execute(
            select(TelegramObject).where(TelegramObject.storage_key == "recordings/test_sha/index.m3u8")
        )).scalar_one()
        assert obj_m3u8.sha256 is not None
        assert len(obj_m3u8.sha256) == 64

    await storage.upload_file(str(ts_file), "recordings/test_sha/seg.ts", "video/MP2T")

    async with session_scope() as session:
        obj_ts = (await session.execute(
            select(TelegramObject).where(TelegramObject.storage_key == "recordings/test_sha/seg.ts")
        )).scalar_one()
        assert obj_ts.sha256 is None


# --- Task 3.8 Tests ---

@pytest.mark.asyncio
async def test_retention_cleanup_does_not_hold_session_while_enqueuing(monkeypatch) -> None:
    from packages.core.settings import get_settings
    settings = get_settings()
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
            storage_key="recordings/test_ret/index.m3u8",
            format="hls",
            state="active",
            created_at=datetime.now(UTC) - timedelta(days=settings.retention_days + 1),
        )
        session.add(rec_file)
        await session.commit()

        rec_id = rec_file.id

    checked_out_count = 0

    @event.listens_for(engine.sync_engine, "checkout")
    def receive_checkout(dbapi_connection, connection_record, connection_proxy):
        nonlocal checked_out_count
        checked_out_count += 1

    @event.listens_for(engine.sync_engine, "checkin")
    def receive_checkin(dbapi_connection, connection_record):
        nonlocal checked_out_count
        checked_out_count -= 1

    session_open_during_enqueue = False
    orig_put_unique = finalize_queue.put_unique

    async def spy_put_unique(kind_or_id, id_val=None):
        nonlocal session_open_during_enqueue
        if checked_out_count > 0:
            session_open_during_enqueue = True
        return await orig_put_unique(kind_or_id, id_val)

    monkeypatch.setattr(finalize_queue, "put_unique", spy_put_unique)

    await retention_cleanup()

    event.remove(engine.sync_engine, "checkout", receive_checkout)
    event.remove(engine.sync_engine, "checkin", receive_checkin)

    assert session_open_during_enqueue is False

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleting"


@pytest.mark.asyncio
async def test_retention_reverts_to_active_when_queue_full(monkeypatch) -> None:
    from packages.core.settings import get_settings
    settings = get_settings()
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
            storage_key="recordings/test_ret_full/index.m3u8",
            format="hls",
            state="active",
            created_at=datetime.now(UTC) - timedelta(days=settings.retention_days + 1),
        )
        session.add(rec_file)
        await session.commit()

        rec_id = rec_file.id

    monkeypatch.setattr(finalize_queue, "put_unique", lambda kind, item_id: asyncio.sleep(0, False))

    await retention_cleanup()

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"


@pytest.mark.asyncio
async def test_ts_segment_skips_sha256_no_exception(monkeypatch, tmp_path) -> None:
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    storage = TelegramStorage(settings)

    async def mock_send_document(path, filename, content_type):
        return {"file_id": "file_123", "message_id": 456, "chat_id": "chat_789"}
    monkeypatch.setattr(storage.client, "send_document", mock_send_document)

    ts_file = tmp_path / "seg_00001.ts"
    ts_file.write_text("ts segment data")

    await storage.upload_file(str(ts_file), "recordings/x/seg_00001.ts", "video/MP2T")

    async with session_scope() as session:
        obj_ts = (await session.execute(
            select(TelegramObject).where(TelegramObject.storage_key == "recordings/x/seg_00001.ts")
        )).scalar_one()
        assert obj_ts.sha256 is None


@pytest.mark.asyncio
async def test_m3u8_still_hashed(monkeypatch, tmp_path) -> None:
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    storage = TelegramStorage(settings)

    async def mock_send_document(path, filename, content_type):
        return {"file_id": "file_123", "message_id": 456, "chat_id": "chat_789"}
    monkeypatch.setattr(storage.client, "send_document", mock_send_document)

    m3u8_file = tmp_path / "index.m3u8"
    m3u8_file.write_text("playlist content")

    await storage.upload_file(str(m3u8_file), "recordings/x/index.m3u8", "application/x-mpegURL")

    async with session_scope() as session:
        obj_m3u8 = (await session.execute(
            select(TelegramObject).where(TelegramObject.storage_key == "recordings/x/index.m3u8")
        )).scalar_one()
        assert obj_m3u8.sha256 is not None
        assert len(obj_m3u8.sha256) == 64


def test_sqlite_path_from_url() -> None:
    from apps.postprocess_worker.jobs import _sqlite_path_from_url
    assert _sqlite_path_from_url("sqlite+aiosqlite:///data/x.db") == "data/x.db"
    assert _sqlite_path_from_url("sqlite+aiosqlite:///:memory:") is None
    assert _sqlite_path_from_url("postgresql+asyncpg://...") is None


@pytest.mark.asyncio
async def test_backup_loop_returns_immediately_for_memory_db(monkeypatch) -> None:
    from apps.postprocess_worker.jobs import sqlite_backup_loop
    settings = get_settings()
    monkeypatch.setattr(settings, "database_url", "sqlite+aiosqlite:///:memory:")
    monkeypatch.setattr(settings, "storage_backend", "telegram")

    # Disabled loop must PARK (sleep forever) instead of returning: returning
    # makes _supervised_loop restart it immediately with no delay -> 100% CPU spin.
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(sqlite_backup_loop(), timeout=1.0)


def test_fail_stalled_marks_long_running_job_failed() -> None:
    import time

    from apps.api.export_jobs import EXPORT_JOB_MAX_RUNTIME_SECONDS, ExportJobRegistry

    registry = ExportJobRegistry()
    job = registry.create(uuid4(), uuid4(), 100.0)

    # Giả lập running quá 1 giờ
    now = time.monotonic()
    job.state = "running"
    job.updated_at = now - (EXPORT_JOB_MAX_RUNTIME_SECONDS + 10)

    stalled_ids = registry.fail_stalled()

    assert job.job_id in stalled_ids
    assert job.state == "failed"
    assert job.error == "export timed out"


def test_fail_stalled_ignores_fresh_job() -> None:
    from apps.api.export_jobs import ExportJobRegistry

    registry = ExportJobRegistry()
    job = registry.create(uuid4(), uuid4(), 100.0)
    job.state = "running"

    stalled_ids = registry.fail_stalled()

    assert job.job_id not in stalled_ids
    assert job.state == "running"
    assert job.error is None


def test_cleanup_orphan_export_dirs(monkeypatch, tmp_path) -> None:
    import os
    import time

    from apps.api.export_jobs import ExportJob, cleanup_orphan_export_dirs, export_jobs

    # Mock tempdir
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(tmp_path))

    # Tạo các thư mục
    dir_a = tmp_path / "sk-export-a"
    dir_b = tmp_path / "sk-export-b"
    dir_other = tmp_path / "other"

    dir_a.mkdir()
    dir_b.mkdir()
    dir_other.mkdir()

    # Tạo 1 file trong từng thư mục
    (dir_a / "export.mp4").write_text("dummy")
    (dir_b / "export.mp4").write_text("dummy")
    (dir_other / "data.txt").write_text("dummy")

    # Set mtime lùi về quá khứ để guard tuổi thư mục hoạt động đúng
    t = time.time() - 1000
    os.utime(str(dir_a), (t, t))
    os.utime(str(dir_b), (t, t))
    os.utime(str(dir_other), (t, t))

    # Thêm 1 job đang running tương ứng với dir_a
    job_id = "job123"
    job = ExportJob(
        job_id=job_id,
        recording_id=uuid4(),
        user_id=uuid4(),
        state="running",
        percent=10.0,
        out_time_seconds=5.0,
        duration_seconds=50.0,
        file_path=os.path.abspath(str(dir_a / "export.mp4")),
        file_size_bytes=100,
        error=None,
        created_at=123.0,
        updated_at=123.0
    )

    # Lưu jobs cũ để khôi phục
    old_jobs = export_jobs.jobs
    export_jobs.jobs = {job_id: job}

    try:
        deleted = cleanup_orphan_export_dirs()

        assert deleted == 1
        assert dir_a.exists()
        assert (dir_a / "export.mp4").exists()
        assert not dir_b.exists()
        assert dir_other.exists()
    finally:
        export_jobs.jobs = old_jobs


def test_cleanup_orphan_export_dirs_skips_fresh_dir(monkeypatch, tmp_path) -> None:
    import shutil

    from apps.api.export_jobs import cleanup_orphan_export_dirs, export_jobs

    # Mock tempdir
    monkeypatch.setattr("tempfile.gettempdir", lambda: str(tmp_path))

    # Tạo thư mục sk-export-fresh123
    fresh_dir = tmp_path / "sk-export-fresh123"
    fresh_dir.mkdir()
    (fresh_dir / "export.mp4").write_text("fresh dummy")

    # Không có job nào đang chạy
    old_jobs = export_jobs.jobs
    export_jobs.jobs = {}

    try:
        deleted = cleanup_orphan_export_dirs()
        assert deleted == 0
        assert fresh_dir.exists()
    finally:
        export_jobs.jobs = old_jobs
        if fresh_dir.exists():
            shutil.rmtree(fresh_dir)


@pytest.mark.asyncio
async def test_run_one_backup_aborts_when_db_file_missing(monkeypatch) -> None:
    from apps.postprocess_worker.jobs import _run_one_backup

    called = False

    async def mock_to_thread(func, *args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("asyncio.to_thread should not be called when db_path is missing")

    monkeypatch.setattr("asyncio.to_thread", mock_to_thread)

    # db_path does not exist
    nonexistent_path = "/nonexistent/path/does_not_exist.db"
    await _run_one_backup(get_settings(), nonexistent_path)

    assert called is False


@pytest.mark.asyncio
async def test_run_one_backup_compresses_large_sqlite_snapshot(monkeypatch, tmp_path) -> None:
    import gzip
    import sqlite3

    from apps.postprocess_worker.maintenance import _run_one_backup

    db_path = tmp_path / "large.sqlite"
    connection = sqlite3.connect(db_path)
    connection.execute("CREATE TABLE payloads (body TEXT NOT NULL)")
    connection.execute("INSERT INTO payloads VALUES (?)", ("compressible-data-" * 1_250_000,))
    connection.commit()
    connection.close()
    assert db_path.stat().st_size > 18 * 1024 * 1024

    uploads: list[tuple[str, str, str]] = []

    class FakeStorage:
        async def upload_file(self, path: str, key: str, content_type: str, **_kwargs):
            with gzip.open(path, "rb") as compressed:
                assert compressed.read(16) == b"SQLite format 3\x00"
            uploads.append((path, key, content_type))

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr("apps.postprocess_worker.maintenance.get_storage", lambda _settings: FakeStorage())

    await _run_one_backup(settings, str(db_path))

    assert len(uploads) == 1
    assert uploads[0][1].startswith("backups/streamkeeper-")
    assert uploads[0][1].endswith(".db.gz")
    assert uploads[0][2] == "application/gzip"


def test_sqlite_path_from_url_extra_cases() -> None:
    from apps.postprocess_worker.jobs import _sqlite_path_from_url
    assert _sqlite_path_from_url("") is None
    assert _sqlite_path_from_url("sqlite+aiosqlite://") == ""


def _latest_revision_from_versions_dir() -> str:
    """Revision moi nhat theo ten file trong versions/ (id zero-pad nen max
    lexicographic dung luon). Them migration moi khong phai sua test."""
    from pathlib import Path

    versions_dir = Path(__file__).resolve().parents[1] / "packages" / "db" / "migrations" / "versions"
    return max(p.name.split("_", 1)[0] for p in versions_dir.glob("0*.py"))


def test_alembic_head_revision_matches_versions_dir() -> None:
    from apps.bootstrap import _alembic_head_revision
    assert _alembic_head_revision() == _latest_revision_from_versions_dir()


def test_stamp_alembic_head_if_empty_inserts_head(tmp_path) -> None:
    import sqlalchemy

    from apps.bootstrap import _stamp_alembic_head_if_empty

    db_file = tmp_path / "t.db"
    engine = sqlalchemy.create_engine(f"sqlite:///{db_file}")
    with engine.begin() as conn:
        res = _stamp_alembic_head_if_empty(conn)
        assert res == _latest_revision_from_versions_dir()

        rows = conn.execute(sqlalchemy.text("SELECT version_num FROM alembic_version")).fetchall()
        assert len(rows) == 1
        assert rows[0][0] == _latest_revision_from_versions_dir()


def test_stamp_alembic_head_if_empty_is_idempotent(tmp_path) -> None:
    import sqlalchemy

    from apps.bootstrap import _stamp_alembic_head_if_empty

    db_file = tmp_path / "t.db"
    engine = sqlalchemy.create_engine(f"sqlite:///{db_file}")
    with engine.begin() as conn:
        conn.execute(
            sqlalchemy.text(
                "CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL, CONSTRAINT alembic_version_pkc PRIMARY KEY (version_num))"
            )
        )
        conn.execute(
            sqlalchemy.text("INSERT INTO alembic_version (version_num) VALUES (:rev)"),
            {"rev": "0008"}
        )

        res = _stamp_alembic_head_if_empty(conn)
        assert res is None

        rows = conn.execute(sqlalchemy.text("SELECT version_num FROM alembic_version")).fetchall()
        assert len(rows) == 1
        assert rows[0][0] == "0008"


def test_alembic_head_revision_is_str() -> None:
    from apps.bootstrap import _alembic_head_revision
    res = _alembic_head_revision()
    assert isinstance(res, str)
    assert len(res) > 0


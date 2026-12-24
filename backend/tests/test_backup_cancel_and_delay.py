"""SQLite backup loop delay + cooperative shutdown cancellation."""
from __future__ import annotations

import asyncio
import threading

import pytest

from apps.postprocess_worker import maintenance
from packages.core.settings import get_settings


@pytest.mark.asyncio
async def test_backup_loop_delays_first_run_after_boot(monkeypatch, tmp_path):
    settings = get_settings()
    db_file = tmp_path / "streamkeeper.db"
    monkeypatch.setattr(
        settings, "database_url", f"sqlite+aiosqlite:///{db_file.as_posix()}"
    )
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "sqlite_backup_startup_delay_seconds", 5)

    called = False

    async def forbidden_backup(*_args, **_kwargs):
        nonlocal called
        called = True

    monkeypatch.setattr(maintenance, "_run_one_backup", forbidden_backup)

    with pytest.raises(TimeoutError):
        await asyncio.wait_for(maintenance.sqlite_backup_loop(), timeout=0.05)

    assert called is False


@pytest.mark.asyncio
async def test_backup_loop_runs_immediately_when_delay_disabled(
    monkeypatch, tmp_path
):
    settings = get_settings()
    db_file = tmp_path / "streamkeeper.db"
    monkeypatch.setattr(
        settings, "database_url", f"sqlite+aiosqlite:///{db_file.as_posix()}"
    )
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "sqlite_backup_startup_delay_seconds", 0)

    async def cancel_after_backup(*_args, **_kwargs):
        raise asyncio.CancelledError

    monkeypatch.setattr(maintenance, "_run_one_backup", cancel_after_backup)

    with pytest.raises(asyncio.CancelledError):
        await maintenance.sqlite_backup_loop()


@pytest.mark.asyncio
async def test_run_one_backup_signals_cancel_event_on_task_cancel(
    monkeypatch, tmp_path
):
    started = asyncio.Event()
    captured: dict[str, threading.Event] = {}

    async def slow_inner(_settings, _db_path, cancel_event: threading.Event):
        captured["event"] = cancel_event
        started.set()
        await asyncio.sleep(5)

    monkeypatch.setattr(maintenance, "_run_one_backup_inner", slow_inner)

    task = asyncio.create_task(
        maintenance._run_one_backup(get_settings(), str(tmp_path / "db"))
    )
    await asyncio.wait_for(started.wait(), timeout=1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=1)

    assert captured["event"].is_set() is True


@pytest.mark.asyncio
async def test_run_one_backup_swallows_thread_cancel_signal(monkeypatch, tmp_path):
    async def cancelled_inner(_settings, _db_path, _cancel_event):
        raise maintenance._BackupCancelled

    monkeypatch.setattr(maintenance, "_run_one_backup_inner", cancelled_inner)
    # Must return normally (no traceback/alert) when the thread aborted due to cancel.
    await maintenance._run_one_backup(get_settings(), str(tmp_path / "db"))


def test_gzip_backup_loop_stops_on_cancel_event(tmp_path):
    source = tmp_path / "source.db"
    target = tmp_path / "source.db.gz"
    source.write_bytes(b"x" * (3 * 1024 * 1024 + 17))

    class _CancelAfterChecks:
        def __init__(self, allowed_checks: int) -> None:
            self.allowed_checks = allowed_checks
            self.checks = 0

        def is_set(self) -> bool:
            self.checks += 1
            return self.checks > self.allowed_checks

    cancel_event = _CancelAfterChecks(allowed_checks=1)
    with pytest.raises(maintenance._BackupCancelled):
        maintenance._gzip_file_sync(str(source), str(target), cancel_event)
    assert cancel_event.checks >= 2


def test_sqlite_backup_helpers_abort_before_touching_disk(tmp_path):
    cancel_event = threading.Event()
    cancel_event.set()

    with pytest.raises(maintenance._BackupCancelled):
        maintenance._vacuum_into_sync(
            str(tmp_path / "missing.db"), str(tmp_path / "out.db"), cancel_event
        )
    with pytest.raises(maintenance._BackupCancelled):
        maintenance._quick_check_sync(str(tmp_path / "missing.db"), cancel_event)


def test_settings_exposes_backup_startup_delay():
    settings = get_settings()
    assert settings.sqlite_backup_startup_delay_seconds >= 0
    assert maintenance.SQLITE_BACKUP_STARTUP_DELAY_SECONDS == 300

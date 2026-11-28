"""Regression tests for SQLite backup retention pruning."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from apps.postprocess_worker.maintenance import prune_old_backups
from packages.core.settings import get_settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


class _FakeStorage:
    def __init__(self) -> None:
        self.deleted: list[str] = []

    async def delete(self, *keys: str) -> None:
        self.deleted.extend(keys)


def _settings_with_retention(monkeypatch, days: int):
    settings = get_settings()
    monkeypatch.setattr(settings, "sqlite_backup_retention_days", days)
    return settings


@pytest.mark.asyncio
async def test_prune_old_backups_keeps_newest_and_non_backup_keys(monkeypatch) -> None:
    await _setup_db()
    suffix = uuid4().hex[:8]
    now = datetime.now(UTC)
    rows = [
        # newest backup - older than cutoff but must always survive
        (f"backups/streamkeeper-newest-{suffix}.db.gz", now - timedelta(days=1), "uploaded"),
        (f"backups/streamkeeper-old-1-{suffix}.db.gz", now - timedelta(days=10), "uploaded"),
        (f"backups/streamkeeper-old-2-{suffix}.db.gz", now - timedelta(days=9), "uploaded"),
        # non-backup objects and already-deleted rows must never be touched
        (f"segments/seg-{suffix}.ts", now - timedelta(days=40), "uploaded"),
        (f"backups/streamkeeper-deleted-{suffix}.db.gz", now - timedelta(days=40), "deleted"),
    ]
    async with session_scope() as session:
        for key, created, state in rows:
            session.add(
                TelegramObject(
                    storage_key=key,
                    content_type="application/gzip",
                    state=state,
                    created_at=created,
                )
            )

    storage = _FakeStorage()
    monkeypatch.setattr(
        "apps.postprocess_worker.maintenance.get_storage", lambda _settings: storage
    )

    await prune_old_backups(_settings_with_retention(monkeypatch, 7))

    assert set(storage.deleted) == {
        f"backups/streamkeeper-old-1-{suffix}.db.gz",
        f"backups/streamkeeper-old-2-{suffix}.db.gz",
    }


@pytest.mark.asyncio
async def test_prune_old_backups_disabled_when_retention_zero(monkeypatch) -> None:
    await _setup_db()
    storage = _FakeStorage()
    monkeypatch.setattr(
        "apps.postprocess_worker.maintenance.get_storage", lambda _settings: storage
    )

    await prune_old_backups(_settings_with_retention(monkeypatch, 0))

    assert storage.deleted == []


def test_sqlite_path_from_url() -> None:
    from apps.postprocess_worker.maintenance import sqlite_path_from_url

    assert sqlite_path_from_url("") is None
    assert sqlite_path_from_url("sqlite+aiosqlite://") == ""
    assert sqlite_path_from_url("sqlite+aiosqlite:///data/x.db") == "data/x.db"
    assert sqlite_path_from_url("sqlite+aiosqlite:///:memory:") is None
    assert sqlite_path_from_url("postgresql+asyncpg://...") is None


@pytest.mark.asyncio
async def test_backup_loop_parks_forever_for_memory_db(monkeypatch) -> None:
    import asyncio

    from apps.postprocess_worker.maintenance import sqlite_backup_loop

    settings = get_settings()
    monkeypatch.setattr(settings, "database_url", "sqlite+aiosqlite:///:memory:")
    monkeypatch.setattr(settings, "storage_backend", "telegram")

    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(sqlite_backup_loop(), timeout=0.2)


@pytest.mark.asyncio
async def test_run_one_backup_aborts_when_db_file_missing(monkeypatch) -> None:
    from apps.postprocess_worker.maintenance import _run_one_backup

    called = False

    async def mock_to_thread(func, *args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("asyncio.to_thread should not be called when db_path is missing")

    monkeypatch.setattr("asyncio.to_thread", mock_to_thread)

    await _run_one_backup(get_settings(), "/nonexistent/path/does_not_exist.db")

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

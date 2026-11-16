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

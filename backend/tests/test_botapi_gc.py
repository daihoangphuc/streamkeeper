"""Regression: local Bot API orphan-file GC is DB-driven and dry-run by default."""
from __future__ import annotations

import os
import time
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import delete

from apps.postprocess_worker import botapi_gc
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


def _settings(data_dir: str, *, enabled: bool, retention_days: int = 7, grace_days: int = 7):
    return SimpleNamespace(
        telegram_bot_api_data_dir=data_dir,
        telegram_bot_api_gc_enabled=enabled,
        telegram_bot_api_gc_interval_seconds=3600,
        telegram_bot_api_gc_grace_days=grace_days,
        retention_days=retention_days,
    )


def _old_file(data_dir: str, name: str, *, age_days: int = 30) -> str:
    os.makedirs(data_dir, exist_ok=True)
    path = os.path.join(data_dir, name)
    with open(path, "wb") as fh:
        fh.write(b"x" * 64)
    old = time.time() - age_days * 86400
    os.utime(path, (old, old))
    return path


async def _add_row(*, path: str, state: str, file_id: str, days_old: int = 30) -> uuid.UUID:
    oid = uuid.uuid4()
    stamp = datetime.now(UTC) - timedelta(days=days_old)
    async with session_scope() as session:
        session.add(
            TelegramObject(
                id=oid,
                storage_key=f"gc/{uuid.uuid4().hex}.ts",
                file_id=file_id,
                file_path_cache=path,
                state=state,
                content_type="video/mp2t",
                size_bytes=64,
                created_at=stamp,
                updated_at=stamp,
            )
        )
    return oid


@pytest.fixture(autouse=True)
async def _clean_rows():
    await _setup_db()
    yield
    async with session_scope() as session:
        await session.execute(delete(TelegramObject))


@pytest.mark.asyncio
async def test_dry_run_never_unlinks(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    path = _old_file(data_dir, "file_0.ts")
    await _add_row(path=path, state="deleted", file_id="fid-0")
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=False))

    result = await botapi_gc.botapi_gc_once()

    assert os.path.exists(path)
    assert result.candidates == 1
    assert result.deleted == 0
    assert result.enabled is False


@pytest.mark.asyncio
async def test_enabled_deletes_only_old_orphan(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    orphan = _old_file(data_dir, "file_orphan.ts")
    await _add_row(path=orphan, state="deleted", file_id="fid-orphan")
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=True))

    result = await botapi_gc.botapi_gc_once()

    assert not os.path.exists(orphan)
    assert result.deleted == 1
    assert result.bytes_freed == 64


@pytest.mark.asyncio
async def test_live_row_blocks_deletion(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    path = _old_file(data_dir, "file_live.ts")
    await _add_row(path=path, state="deleted", file_id="fid-live")
    await _add_row(path=path, state="uploaded", file_id="fid-live")  # dedup sibling still live
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=True))

    result = await botapi_gc.botapi_gc_once()

    assert os.path.exists(path)
    assert result.candidates == 0


@pytest.mark.asyncio
async def test_fresh_file_and_recent_deletion_are_skipped(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    fresh = _old_file(data_dir, "file_fresh.ts", age_days=1)
    await _add_row(path=fresh, state="deleted", file_id="fid-fresh", days_old=1)
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=True))

    result = await botapi_gc.botapi_gc_once()

    assert os.path.exists(fresh)
    assert result.candidates == 0


@pytest.mark.asyncio
async def test_path_outside_data_dir_is_never_touched(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    outside = _old_file(str(tmp_path), "outside.ts")
    await _add_row(path=outside, state="deleted", file_id="fid-outside")
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=True))

    result = await botapi_gc.botapi_gc_once()

    assert os.path.exists(outside)
    assert result.candidates == 0


@pytest.mark.asyncio
async def test_shared_file_id_elsewhere_blocks_deletion(tmp_path, monkeypatch):
    data_dir = str(tmp_path / "bot-api")
    dead_path = _old_file(data_dir, "file_dead.ts")
    live_path = _old_file(data_dir, "file_other.ts")
    await _add_row(path=dead_path, state="deleted", file_id="shared")
    await _add_row(path=live_path, state="uploaded", file_id="shared")
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: _settings(data_dir, enabled=True))

    result = await botapi_gc.botapi_gc_once()

    assert os.path.exists(dead_path)
    assert result.candidates == 0


@pytest.mark.asyncio
async def test_long_retention_does_not_disable_gc_grace(tmp_path, monkeypatch):
    """Regression: grace must not be tied to retention_days (36500 killed GC)."""
    data_dir = str(tmp_path / "bot-api")
    orphan = _old_file(data_dir, "file_long_retention.ts", age_days=30)
    await _add_row(path=orphan, state="deleted", file_id="fid-long-retention", days_old=30)
    settings = _settings(data_dir, enabled=True, retention_days=36500, grace_days=7)
    monkeypatch.setattr(botapi_gc, "get_settings", lambda: settings)

    result = await botapi_gc.botapi_gc_once()

    assert result.candidates == 1
    assert not os.path.exists(orphan)
    assert result.deleted == 1

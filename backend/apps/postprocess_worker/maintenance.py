"""Bao tri SQLite: WAL checkpoint + backup len storage.

Tach khoi jobs.py: khong co moi lien he nao voi post-processing -- day la viec
van hanh co so du lieu, chay doc lap theo nhip rieng.
"""
from __future__ import annotations

import asyncio
import gzip
import os
import shutil
import sqlite3
import tempfile
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from packages.core.alerts import emit_alert
from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings
from packages.storage import get_storage

log = get_logger("postprocess")

SQLITE_BACKUP_INTERVAL_SECONDS = 6 * 3600
# Tran dung luong backup gui len Telegram. Bot API chap 50MB upload nhung
# getFile (doc lai) chi 20MB, nen 18MB la tran thuc te cho mot file doc duoc.
SQLITE_BACKUP_MAX_BYTES = 18 * 1024 * 1024


async def sqlite_maintenance_loop() -> None:
    """Checkpoint + ANALYZE dinh ky cho SQLite.

    Voi journal_mode=WAL, mot reader song lau (stream SSE giu ket noi mo hang
    gio) co the chan auto-checkpoint, khien -wal phinh len vo han: moi lan doc
    sau do phai duyet them WAL, va do chinh la mot phan cua 2,95 GB block-read
    dang thay. wal_checkpoint(TRUNCATE) ep gop WAL ve lai file chinh.
    """
    settings = get_settings()
    interval = int(getattr(settings, "sqlite_maintenance_interval_seconds", 21600))
    db_path = sqlite_path_from_url(settings.database_url)
    if not db_path:
        # Must not return: _supervised_loop restarts a cleanly-returning task
        # immediately with no delay -> 100% CPU spin. Park instead.
        log.info("sqlite_maintenance.disabled", db_url=settings.database_url)
        while True:
            await asyncio.sleep(3600)
    log.info("sqlite_maintenance.loop_start", interval=interval)

    def _maintain(path: str) -> None:
        conn = sqlite3.connect(path, timeout=15)
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            conn.execute("PRAGMA optimize")
        finally:
            conn.close()

    while True:
        await asyncio.sleep(interval)
        try:
            await asyncio.to_thread(_maintain, db_path)
            log.info("sqlite_maintenance.done")
        except Exception as exc:  # noqa: BLE001
            log.warning("sqlite_maintenance.failed", err=str(exc))


def sqlite_path_from_url(url: str) -> str | None:
    if not (url.startswith("sqlite:") or url.startswith("sqlite+aiosqlite:")):
        return None
    if ":memory:" in url:
        return None

    prefix_async = "sqlite+aiosqlite://"
    prefix_sync = "sqlite://"
    if url.startswith(prefix_async):
        path = url[len(prefix_async):]
    elif url.startswith(prefix_sync):
        path = url[len(prefix_sync):]
    else:
        return None

    if path.startswith("/"):
        path = path[1:]
    return path


def _vacuum_into_sync(db_path: str, out_path: str) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(f"VACUUM INTO '{out_path.replace(chr(39), chr(39) * 2)}'")
    finally:
        conn.close()


def _quick_check_sync(db_path: str) -> str:
    conn = sqlite3.connect(db_path)
    try:
        row = conn.execute("PRAGMA quick_check").fetchone()
        return str(row[0]) if row else "unknown"
    finally:
        conn.close()


def _gzip_file_sync(source_path: str, target_path: str) -> None:
    with open(source_path, "rb") as source, gzip.open(target_path, "wb", compresslevel=6) as target:
        shutil.copyfileobj(source, target)


async def _run_one_backup(settings: Settings, db_path: str) -> None:
    fd, tmp_path = tempfile.mkstemp(suffix="-backup.db")
    os.close(fd)
    if os.path.exists(tmp_path):
        os.remove(tmp_path)
    fd, compressed_path = tempfile.mkstemp(suffix="-backup.db.gz")
    os.close(fd)
    os.remove(compressed_path)

    if not os.path.isfile(db_path):
        log.error("backup.db_missing", path=db_path)
        return

    try:
        db_size = os.path.getsize(db_path)
        tmp_dir = os.path.dirname(tmp_path) or os.path.dirname(os.path.abspath(db_path))
        free_bytes = shutil.disk_usage(tmp_dir).free
        needed_bytes = max(db_size * 2, 100 * 1024 * 1024)
        if free_bytes < needed_bytes:
            await emit_alert(
                settings,
                "backup_low_disk",
                severity="critical",
                title="SQLite backup skipped due to low disk",
                details=f"free_mb={free_bytes // (1024**2)} needed_mb={needed_bytes // (1024**2)}",
            )
            log.error("backup.skipped_low_disk", free_bytes=free_bytes, needed_bytes=needed_bytes)
            return

        # 1. VACUUM INTO via pure sqlite3
        await asyncio.to_thread(_vacuum_into_sync, db_path, tmp_path)

        if not os.path.isfile(tmp_path):
            log.error("backup.failed", error="Vacuum completed but file not found")
            return

        qc = await asyncio.to_thread(_quick_check_sync, tmp_path)
        if qc.lower() != "ok":
            await emit_alert(
                settings,
                "backup_corrupt",
                severity="critical",
                title="SQLite backup snapshot failed quick_check",
                details=f"result={qc}",
            )
            log.error("backup.integrity_check_failed", result=qc)
            return

        raw_size = os.path.getsize(tmp_path)
        await asyncio.to_thread(_gzip_file_sync, tmp_path, compressed_path)
        compressed_size = os.path.getsize(compressed_path)
        if compressed_size > SQLITE_BACKUP_MAX_BYTES:
            log.warning(
                "backup.too_large",
                size_bytes=compressed_size,
                raw_size_bytes=raw_size,
                max_bytes=SQLITE_BACKUP_MAX_BYTES,
            )
            return

        # 2. Upload
        storage = get_storage(settings)
        dt_str = datetime.now(UTC).strftime("%Y%m%d-%H%M")
        backup_key = f"backups/streamkeeper-{dt_str}.db.gz"

        await storage.upload_file(compressed_path, backup_key, "application/gzip")
        log.info(
            "backup.success",
            key=backup_key,
            size_bytes=compressed_size,
            raw_size_bytes=raw_size,
        )
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        if os.path.exists(compressed_path):
            try:
                os.remove(compressed_path)
            except OSError:
                pass


def _as_utc(value: datetime | None) -> datetime | None:
    """SQLite can return naive datetimes even for DateTime(timezone=True)."""
    if value is None:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


async def prune_old_backups(settings: Settings) -> None:
    """Xoá snapshot SQLite quá hạn trên archive.

    Chạy sau mỗi lần backup. Luôn giữ lại bản mới nhất dù nó đã cũ, và bỏ qua
    hoàn toàn khi retention <= 0 (người dùng chủ động tắt tự xoá).
    """
    days = int(getattr(settings, "sqlite_backup_retention_days", 7) or 0)
    if days <= 0:
        return

    from packages.db.models import TelegramObject
    from packages.db.session import session_scope

    cutoff = datetime.now(UTC) - timedelta(days=days)
    async with session_scope() as session:
        res = await session.execute(
            select(TelegramObject.storage_key, TelegramObject.created_at)
            .where(
                TelegramObject.storage_key.like("backups/%"),
                TelegramObject.state != "deleted",
            )
            .order_by(TelegramObject.created_at.desc())
        )
        rows = res.all()

    # rows[0] la backup moi nhat -- khong bao gio xoa no.
    expired = [
        key
        for key, created in rows[1:]
        if (created_utc := _as_utc(created)) is not None and created_utc < cutoff
    ]
    if not expired:
        return

    storage = get_storage(settings)
    for key in expired:
        try:
            await storage.delete(key)
            log.info("backup.pruned", key=key)
        except Exception as exc:  # noqa: BLE001 - best-effort cleanup
            log.warning("backup.prune_failed", key=key, err=str(exc))


async def sqlite_backup_loop() -> None:
    settings = get_settings()
    db_url = settings.database_url or ""
    db_path = sqlite_path_from_url(db_url)
    if not db_path or settings.storage_backend != "telegram":
        # Must not return: _supervised_loop restarts a cleanly-returning task
        # immediately with no delay -> 100% CPU spin. Park instead.
        log.info("backup.skipped", db_url=db_url, backend=settings.storage_backend)
        while True:
            await asyncio.sleep(3600)

    while True:
        try:
            await _run_one_backup(settings, db_path)
            await prune_old_backups(settings)
        except Exception as exc:  # noqa: BLE001
            log.error("backup.loop_error", err=str(exc))
        await asyncio.sleep(SQLITE_BACKUP_INTERVAL_SECONDS)

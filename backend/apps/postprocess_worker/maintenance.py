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
import threading
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, exists, select

from packages.core.alerts import emit_alert
from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import as_utc
from packages.storage import get_storage
from packages.storage.r2_offload import (
    delete_b2_objects_best_effort,
    delete_r2_objects_best_effort,
    is_b2_configured,
    is_r2_configured,
    mirror_backup_to_b2,
    mirror_backup_to_r2,
)

log = get_logger("postprocess")

SQLITE_BACKUP_INTERVAL_SECONDS = 6 * 3600
# Wait after worker boot before the first backup. A deploy restarts the worker;
# kicking off a multi-GB VACUUM INTO/gzip exactly while the next deploy/rollback
# stops containers made graceful shutdown wait on the executor thread. Backups
# are 6-hourly snapshots, so a few minutes of boot grace is harmless while
# keeping boot I/O low for migration/readiness checks.
SQLITE_BACKUP_STARTUP_DELAY_SECONDS = 300
# Tran dung luong backup gui len Telegram. Bot API chap 50MB upload nhung
# getFile (doc lai) chi 20MB, nen 18MB la tran thuc te cho mot file doc duoc.
SQLITE_BACKUP_MAX_BYTES = 18 * 1024 * 1024


_DB_PRUNE_BATCH_SIZE = 500
_DB_PRUNE_MAX_BATCHES_PER_TABLE = 20


async def prune_stale_db_rows(settings: Settings | None = None) -> dict[str, int]:
    """Prune stale tombstones/ephemeral rows in bounded batches to keep SQLite compact.

    Uses small ID-batched deletes (500 rows/batch, max 20 batches/table per cycle)
    so WAL write locks stay sub-10ms on a 1-GB VPS. Set any `db_prune_*_days <= 0`
    to disable pruning for that table.
    """
    cfg = settings or get_settings()
    from packages.db.models import (
        AuditLog,
        ProcessedWebhookEvent,
        RecordingFile,
        TelegramObject,
    )
    from packages.db.session import session_scope

    now = datetime.now(UTC)
    counts: dict[str, int] = {
        "telegram_objects": 0,
        "processed_webhook_events": 0,
        "audit_logs": 0,
    }

    deleted_obj_days = int(getattr(cfg, "db_prune_deleted_objects_days", 30) or 0)
    if deleted_obj_days > 0:
        cutoff = now - timedelta(days=deleted_obj_days)
        active_ref = (
            exists()
            .where(
                RecordingFile.state != "deleted",
                RecordingFile.storage_key == TelegramObject.storage_key,
            )
        )
        for _ in range(_DB_PRUNE_MAX_BATCHES_PER_TABLE):
            async with session_scope() as session:
                ids = list(
                    (
                        await session.execute(
                            select(TelegramObject.id)
                            .where(
                                TelegramObject.state == "deleted",
                                TelegramObject.updated_at < cutoff,
                                ~active_ref,
                            )
                            .limit(_DB_PRUNE_BATCH_SIZE)
                        )
                    )
                    .scalars()
                    .all()
                )
                if not ids:
                    break
                res = await session.execute(
                    delete(TelegramObject).where(TelegramObject.id.in_(ids))
                )
                counts["telegram_objects"] += int(res.rowcount or 0)
            if len(ids) < _DB_PRUNE_BATCH_SIZE:
                break

    webhook_days = int(getattr(cfg, "db_prune_webhook_events_days", 30) or 0)
    if webhook_days > 0:
        cutoff = now - timedelta(days=webhook_days)
        for _ in range(_DB_PRUNE_MAX_BATCHES_PER_TABLE):
            async with session_scope() as session:
                ids = list(
                    (
                        await session.execute(
                            select(ProcessedWebhookEvent.id)
                            .where(ProcessedWebhookEvent.received_at < cutoff)
                            .limit(_DB_PRUNE_BATCH_SIZE)
                        )
                    )
                    .scalars()
                    .all()
                )
                if not ids:
                    break
                res = await session.execute(
                    delete(ProcessedWebhookEvent).where(ProcessedWebhookEvent.id.in_(ids))
                )
                counts["processed_webhook_events"] += int(res.rowcount or 0)
            if len(ids) < _DB_PRUNE_BATCH_SIZE:
                break

    audit_days = int(getattr(cfg, "db_prune_audit_logs_days", 180) or 0)
    if audit_days > 0:
        cutoff = now - timedelta(days=audit_days)
        for _ in range(_DB_PRUNE_MAX_BATCHES_PER_TABLE):
            async with session_scope() as session:
                ids = list(
                    (
                        await session.execute(
                            select(AuditLog.id)
                            .where(AuditLog.created_at < cutoff)
                            .limit(_DB_PRUNE_BATCH_SIZE)
                        )
                    )
                    .scalars()
                    .all()
                )
                if not ids:
                    break
                res = await session.execute(delete(AuditLog).where(AuditLog.id.in_(ids)))
                counts["audit_logs"] += int(res.rowcount or 0)
            if len(ids) < _DB_PRUNE_BATCH_SIZE:
                break

    if any(counts.values()):
        log.info("sqlite_maintenance.pruned_rows", **counts)
    return counts


async def sqlite_maintenance_loop() -> None:
    """TTL pruning + WAL checkpoint + ANALYZE dinh ky cho SQLite.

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
        await asyncio.Event().wait()
    log.info("sqlite_maintenance.loop_start", interval=interval)

    def _maintain(path: str) -> None:
        conn = sqlite3.connect(path, timeout=60)
        try:
            conn.execute("PRAGMA busy_timeout=60000")
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            conn.execute("PRAGMA optimize")
        finally:
            conn.close()

    while True:
        await asyncio.sleep(interval)
        try:
            await prune_stale_db_rows(settings)
        except Exception as exc:  # noqa: BLE001
            log.warning("sqlite_maintenance.prune_failed", err=str(exc))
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


class _BackupCancelled(Exception):
    """Worker-thread signal: shutdown/cancel requested; abort the backup fast."""


def _cancel_requested(cancel_event: threading.Event | None) -> bool:
    return cancel_event is not None and cancel_event.is_set()


def _raise_if_cancelled(cancel_event: threading.Event | None) -> None:
    if _cancel_requested(cancel_event):
        raise _BackupCancelled()


def _vacuum_into_sync(
    db_path: str, out_path: str, cancel_event: threading.Event | None = None
) -> None:
    _raise_if_cancelled(cancel_event)
    conn = sqlite3.connect(db_path, timeout=60)
    try:
        conn.execute("PRAGMA busy_timeout=60000")
        if cancel_event is not None:
            # SQLite invokes the progress handler periodically; returning
            # non-zero aborts VACUUM INTO so a stopping worker does not keep a
            # default-executor thread alive past Docker's stop_grace_period.
            conn.set_progress_handler(
                lambda: 1 if cancel_event.is_set() else 0, 1_000
            )
        conn.execute(f"VACUUM INTO '{out_path.replace(chr(39), chr(39) * 2)}'")
    except sqlite3.Error:
        if _cancel_requested(cancel_event):
            raise _BackupCancelled from None
        raise
    finally:
        conn.close()


def _quick_check_sync(
    db_path: str, cancel_event: threading.Event | None = None
) -> str:
    _raise_if_cancelled(cancel_event)
    conn = sqlite3.connect(db_path, timeout=30)
    try:
        conn.execute("PRAGMA busy_timeout=30000")
        if cancel_event is not None:
            conn.set_progress_handler(
                lambda: 1 if cancel_event.is_set() else 0, 1_000
            )
        row = conn.execute("PRAGMA quick_check").fetchone()
        return str(row[0]) if row else "unknown"
    except sqlite3.Error:
        if _cancel_requested(cancel_event):
            raise _BackupCancelled from None
        raise
    finally:
        conn.close()


def _gzip_file_sync(
    source_path: str,
    target_path: str,
    cancel_event: threading.Event | None = None,
) -> None:
    with open(source_path, "rb") as source, gzip.open(target_path, "wb", compresslevel=4) as target:
        while True:
            _raise_if_cancelled(cancel_event)
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            target.write(chunk)


def _prepare_backup_paths(db_path: str) -> tuple[str, str]:
    """Allocate backup temp paths beside `db_path` (avoid filling /tmp overlayfs)."""
    backup_dir = os.path.dirname(os.path.abspath(db_path)) or None
    paths: list[str] = []
    for suffix in ("-backup.db", "-backup.db.gz"):
        try:
            fd, path = tempfile.mkstemp(suffix=suffix, dir=backup_dir)
        except OSError:
            fd, path = tempfile.mkstemp(suffix=suffix)
        os.close(fd)
        if os.path.exists(path):
            os.remove(path)
        paths.append(path)
    return paths[0], paths[1]


def _remove_files_quietly(*paths: str) -> None:
    for path in paths:
        if os.path.exists(path):
            try:
                os.remove(path)
            except OSError:
                pass


def _measure_backup_space(db_path: str, tmp_path: str) -> tuple[int, int]:
    db_size = os.path.getsize(db_path)
    tmp_dir = os.path.dirname(tmp_path) or os.path.dirname(os.path.abspath(db_path))
    free_bytes = shutil.disk_usage(tmp_dir).free
    return db_size, free_bytes


async def _run_one_backup(
    settings: Settings,
    db_path: str,
    cancel_event: threading.Event | None = None,
) -> None:
    """Run one backup; cancellation aborts the worker threads quickly.

    On task cancellation (worker shutdown) the shared event tells SQLite's
    progress handler and the gzip loop to stop, so the default executor thread
    finishes promptly instead of holding container shutdown past its grace period.
    """
    if cancel_event is None:
        cancel_event = threading.Event()
    try:
        await _run_one_backup_inner(settings, db_path, cancel_event)
    except _BackupCancelled:
        log.info("backup.cancelled")
    except asyncio.CancelledError:
        cancel_event.set()
        raise


async def _run_one_backup_inner(
    settings: Settings, db_path: str, cancel_event: threading.Event
) -> None:
    if not os.path.isfile(db_path):
        log.error("backup.db_missing", path=db_path)
        return

    tmp_path, compressed_path = await asyncio.to_thread(_prepare_backup_paths, db_path)
    try:
        _raise_if_cancelled(cancel_event)
        db_size, free_bytes = await asyncio.to_thread(
            _measure_backup_space, db_path, tmp_path
        )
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
        await asyncio.to_thread(_vacuum_into_sync, db_path, tmp_path, cancel_event)
        _raise_if_cancelled(cancel_event)

        if not await asyncio.to_thread(os.path.isfile, tmp_path):
            log.error("backup.failed", error="Vacuum completed but file not found")
            return

        qc = await asyncio.to_thread(_quick_check_sync, tmp_path, cancel_event)
        _raise_if_cancelled(cancel_event)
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

        raw_size = await asyncio.to_thread(os.path.getsize, tmp_path)
        await asyncio.to_thread(_gzip_file_sync, tmp_path, compressed_path, cancel_event)
        _raise_if_cancelled(cancel_event)
        compressed_size = await asyncio.to_thread(os.path.getsize, compressed_path)

        # 2. Upload independently to every configured backup destination (3-2-1 resilience):
        #    - Cloudflare R2 & Secondary S3/Backblaze B2 have NO 18 MB ceiling and must
        #      NEVER be skipped when Telegram hits FloodWait or the 18 MB getFile cap.
        dt_str = datetime.now(UTC).strftime("%Y%m%d-%H%M")
        backup_key = f"backups/streamkeeper-{dt_str}.db.gz"

        r2_ok = await mirror_backup_to_r2(settings, compressed_path, backup_key)
        b2_ok = await mirror_backup_to_b2(settings, compressed_path, backup_key)
        _raise_if_cancelled(cancel_event)
        offsite_ok = r2_ok or b2_ok

        primary_ok = False
        if settings.storage_backend == "telegram":
            if compressed_size > SQLITE_BACKUP_MAX_BYTES:
                log.warning(
                    "backup.telegram_skipped_too_large",
                    size_bytes=compressed_size,
                    raw_size_bytes=raw_size,
                    max_bytes=SQLITE_BACKUP_MAX_BYTES,
                    r2_ok=r2_ok,
                    b2_ok=b2_ok,
                )
                if not offsite_ok:
                    await emit_alert(
                        settings,
                        "backup_too_large",
                        severity="critical",
                        title="SQLite backup exceeds 18MB Telegram limit without off-site R2/B2 mirror",
                        details=(
                            f"compressed_mb={compressed_size / (1024**2):.2f}MB "
                            f"limit_mb={SQLITE_BACKUP_MAX_BYTES / (1024**2):.0f}MB "
                            "Configure R2_* or B2_* off-site backup immediately."
                        ),
                    )
                else:
                    await emit_alert(
                        settings,
                        "backup_telegram_oversized",
                        severity="warning",
                        title="SQLite backup exceeded 18MB Telegram limit (stored safely on off-site S3/R2)",
                        details=(
                            f"compressed_mb={compressed_size / (1024**2):.2f}MB "
                            f"r2_ok={r2_ok} b2_ok={b2_ok}"
                        ),
                    )
            else:
                try:
                    storage = get_storage(settings)
                    await storage.upload_file(compressed_path, backup_key, "application/gzip")
                    primary_ok = True
                except Exception as exc:  # noqa: BLE001
                    log.error(
                        "backup.telegram_upload_failed",
                        key=backup_key,
                        err=str(exc),
                        r2_ok=r2_ok,
                        b2_ok=b2_ok,
                    )
                    if not offsite_ok:
                        await emit_alert(
                            settings,
                            "backup_failed",
                            severity="critical",
                            title="SQLite backup failed on all destinations",
                            details=f"key={backup_key} telegram_err={exc}",
                        )
        else:
            try:
                storage = get_storage(settings)
                await storage.upload_file(compressed_path, backup_key, "application/gzip")
                primary_ok = True
            except Exception as exc:  # noqa: BLE001
                log.error(
                    "backup.primary_upload_failed",
                    backend=settings.storage_backend,
                    key=backup_key,
                    err=str(exc),
                    r2_ok=r2_ok,
                    b2_ok=b2_ok,
                )
                if not offsite_ok:
                    await emit_alert(
                        settings,
                        "backup_failed",
                        severity="critical",
                        title="SQLite backup failed on all destinations",
                        details=f"key={backup_key} backend={settings.storage_backend} err={exc}",
                    )

        if primary_ok or offsite_ok:
            log.info(
                "backup.success",
                key=backup_key,
                size_bytes=compressed_size,
                raw_size_bytes=raw_size,
                telegram_ok=primary_ok if settings.storage_backend == "telegram" else False,
                primary_ok=primary_ok,
                r2_ok=r2_ok,
                b2_ok=b2_ok,
            )
    except asyncio.CancelledError:
        cancel_event.set()
        raise
    finally:
        # Tiny metadata cleanup: keep it synchronous so shutdown does not
        # queue another executor job while cancelling an in-flight backup.
        _remove_files_quietly(tmp_path, compressed_path)


_as_utc = as_utc


async def prune_old_backups(settings: Settings) -> None:
    """Xoá snapshot SQLite quá hạn trên archive.

    Chạy sau mỗi lần backup. Luôn giữ lại bản mới nhất dù nó đã cũ, và bỏ qua
    hoàn toàn khi retention <= 0 (người dùng chủ động tắt tự xoá).
    """
    days = int(getattr(settings, "sqlite_backup_retention_days", 7) or 0)
    if days <= 0:
        return

    from packages.db.models import TelegramObject
    from packages.db.session import session_scope, storage_key_prefix_filter

    cutoff = datetime.now(UTC) - timedelta(days=days)
    async with session_scope() as session:
        res = await session.execute(
            select(TelegramObject.storage_key, TelegramObject.created_at)
            .where(
                storage_key_prefix_filter(TelegramObject.storage_key, "backups/"),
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
            await delete_r2_objects_best_effort(settings, key)
            await delete_b2_objects_best_effort(settings, key)
            log.info("backup.pruned", key=key)
        except Exception as exc:  # noqa: BLE001 - best-effort cleanup
            log.warning("backup.prune_failed", key=key, err=str(exc))


async def sqlite_backup_loop() -> None:
    settings = get_settings()
    db_url = settings.database_url or ""
    db_path = sqlite_path_from_url(db_url)
    has_offsite_backup = (
        (is_r2_configured(settings) and bool(getattr(settings, "r2_offload_backups", True)))
        or (is_b2_configured(settings) and bool(getattr(settings, "b2_offload_backups", True)))
    )
    if not db_path or (settings.storage_backend != "telegram" and not has_offsite_backup):
        # Must not return: _supervised_loop restarts a cleanly-returning task
        # immediately with no delay -> 100% CPU spin. Park instead.
        log.info("backup.skipped", db_url=db_url, backend=settings.storage_backend)
        await asyncio.Event().wait()

    startup_delay = max(
        0,
        int(
            getattr(
                settings,
                "sqlite_backup_startup_delay_seconds",
                SQLITE_BACKUP_STARTUP_DELAY_SECONDS,
            )
            or 0
        ),
    )
    log.info(
        "backup.loop_start",
        startup_delay_seconds=startup_delay,
        interval_seconds=SQLITE_BACKUP_INTERVAL_SECONDS,
    )
    if startup_delay:
        # Do not start a multi-GB VACUUM/gzip in the same window the freshly
        # booted worker is being health-checked (or a rollback may stop it).
        await asyncio.sleep(startup_delay)
    while True:
        try:
            await _run_one_backup(settings, db_path)
            await prune_old_backups(settings)
        except Exception as exc:  # noqa: BLE001
            log.error("backup.loop_error", err=str(exc))
        await asyncio.sleep(SQLITE_BACKUP_INTERVAL_SECONDS)

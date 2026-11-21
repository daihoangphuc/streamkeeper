"""Garbage-collect orphan files on the local Telegram Bot API volume.

The local Bot API server writes every uploaded segment as a real file under
``telegram_bot_api_data_dir`` (e.g. ``<bot_id>/documents/file_0.ts``). Deleting a
Telegram message via deleteMessage does NOT remove that file, so the volume
grows without bound on a long-lived VPS. This module removes only files that
are provably no longer referenced.

Safety rules (ALL must hold before a file is unlinked):
  1. The path comes from ``TelegramObject.file_path_cache`` (never from a
     storage key) and resolves INSIDE the configured data dir.
  2. No TelegramObject with ``state != "deleted"`` references that path.
  3. No TelegramObject with ``state != "deleted"`` shares its ``file_id``
     (dedup: several storage keys can share one Telegram document).
  4. The file's mtime is older than ``retention_days`` (grace period).

Default is DRY RUN: set ``TELEGRAM_BOT_API_GC_ENABLED=true`` to unlink files.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import TelegramObject
from packages.db.session import session_scope

log = get_logger("postprocess")


@dataclass(frozen=True)
class GCResult:
    scanned: int
    candidates: int
    deleted: int
    failed: int
    bytes_freed: int
    enabled: bool

    def as_dict(self) -> dict[str, int | bool]:
        return {
            "scanned": self.scanned,
            "candidates": self.candidates,
            "deleted": self.deleted,
            "failed": self.failed,
            "bytes_freed": self.bytes_freed,
            "enabled": self.enabled,
        }


def _resolve_local_path(data_dir: str, cached: str) -> str:
    """Mirror _telegram_media._to_local_path: absolute paths stay, relative
    paths are joined onto the shared volume (POSIX paths on Windows are not
    os.path.isabs(), hence the explicit startswith("/"))."""
    if not cached:
        return ""
    if os.path.isabs(cached) or cached.startswith("/"):
        return cached
    return os.path.join(data_dir, cached)


def _is_inside(data_dir: str, path: str) -> bool:
    """realpath containment check: never unlink outside the Bot API volume."""
    root = os.path.realpath(data_dir)
    target = os.path.realpath(path)
    try:
        return os.path.commonpath([root, target]) == root and target != root
    except ValueError:  # different drives on Windows
        return False


def _to_utc_naive(value: datetime) -> datetime:
    """Normalize a DB timestamp to naive UTC for comparison with file mtime."""
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


async def botapi_gc_once() -> GCResult:
    """One GC pass. Safe to call repeatedly; dry-run unless explicitly enabled."""
    settings = get_settings()
    data_dir = settings.telegram_bot_api_data_dir
    enabled = bool(getattr(settings, "telegram_bot_api_gc_enabled", False))
    grace_days = int(getattr(settings, "retention_days", 7) or 0)
    cutoff = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=grace_days)

    # One pass over all referenced rows (deleted and live). A file is a
    # candidate only if EVERY row that could point at it is deleted.
    async with session_scope() as session:
        rows = (await session.execute(select(TelegramObject))).scalars().all()

    live_paths: set[str] = set()
    live_file_ids: set[str] = set()
    dead_by_path: dict[str, list[TelegramObject]] = {}
    for obj in rows:
        path = _resolve_local_path(data_dir, obj.file_path_cache or "")
        if obj.state != "deleted":
            if path:
                live_paths.add(os.path.realpath(path))
            if obj.file_id:
                live_file_ids.add(obj.file_id)
        elif path:
            dead_by_path.setdefault(os.path.realpath(path), []).append(obj)

    scanned = 0
    candidates: list[tuple[str, int, list[TelegramObject]]] = []
    for real_path, objs in dead_by_path.items():
        scanned += 1
        if real_path in live_paths:  # rule 2: a live row still points here
            continue
        if any(o.file_id and o.file_id in live_file_ids for o in objs):  # rule 3
            continue
        if not _is_inside(data_dir, real_path):  # rule 1: never leave the volume
            continue
        try:
            mtime = datetime.fromtimestamp(os.path.getmtime(real_path), UTC).replace(tzinfo=None)
        except OSError:
            continue  # already gone
        # rule 4: grace period, and the newest deletion must be old enough too
        if mtime > cutoff:
            continue
        newest_deleted = max((_to_utc_naive(o.updated_at or o.created_at) for o in objs), default=cutoff)
        if newest_deleted > cutoff:
            continue
        candidates.append((real_path, sum(o.size_bytes or 0 for o in objs), objs))

    deleted = 0
    failed = 0
    freed = 0
    for real_path, size, objs in candidates:
        log.info(
            "telegram.botapi_gc_candidate",
            path=real_path,
            size_bytes=size,
            file_ids=sorted({o.file_id for o in objs if o.file_id}),
            enabled=enabled,
        )
        if not enabled:
            continue
        try:
            os.remove(real_path)
            deleted += 1
            freed += size
        except OSError as exc:  # pragma: no cover - depends on FS permissions
            failed += 1
            log.warning("telegram.botapi_gc_failed", path=real_path, error=str(exc))

    result = GCResult(
        scanned=scanned,
        candidates=len(candidates),
        deleted=deleted,
        failed=failed,
        bytes_freed=freed,
        enabled=enabled,
    )
    log.info("telegram.botapi_gc_complete", **result.as_dict())
    return result


async def botapi_gc_loop() -> None:
    """Supervised loop: one pass at startup, then hourly (configurable)."""
    settings = get_settings()
    interval = int(getattr(settings, "telegram_bot_api_gc_interval_seconds", 3600) or 3600)
    while True:
        try:
            await botapi_gc_once()
        except Exception as exc:  # noqa: BLE001 - supervisor keeps us alive
            log.warning("telegram.botapi_gc_error", err=str(exc))
        await asyncio.sleep(interval)

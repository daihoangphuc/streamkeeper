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


def _collect_gc_candidates(
    rows, data_dir: str, cutoff: datetime
) -> tuple[int, list[tuple[str, int, list[str]]]]:
    """Run blocking realpath/stat checks off the asyncio event loop."""
    live_paths: set[str] = set()
    live_file_ids: set[str] = set()
    dead_by_path: dict[str, list[tuple[str | None, int, datetime | None]]] = {}
    for cached, state, file_id, size_bytes, updated_at, created_at in rows:
        path = _resolve_local_path(data_dir, cached or "")
        if state != "deleted":
            if path:
                live_paths.add(os.path.realpath(path))
            if file_id:
                live_file_ids.add(file_id)
        elif path:
            dead_by_path.setdefault(os.path.realpath(path), []).append(
                (file_id, size_bytes or 0, updated_at or created_at)
            )

    scanned = 0
    candidates: list[tuple[str, int, list[str]]] = []
    for real_path, objs in dead_by_path.items():
        scanned += 1
        if real_path in live_paths:  # rule 2: a live row still points here
            continue
        if any(fid and fid in live_file_ids for fid, _, _ in objs):  # rule 3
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
        newest_deleted = max((_to_utc_naive(ts) for _, _, ts in objs), default=cutoff)
        if newest_deleted > cutoff:
            continue
        candidates.append(
            (
                real_path,
                sum(size for _, size, _ in objs),
                sorted({fid for fid, _, _ in objs if fid}),
            )
        )
    return scanned, candidates


def _unlink_candidates(
    candidates: list[tuple[str, int, list[str]]], enabled: bool
) -> tuple[int, int, int, list[tuple[str, str]]]:
    deleted = 0
    failed = 0
    freed = 0
    failures: list[tuple[str, str]] = []
    for real_path, size, _file_ids in candidates:
        if not enabled:
            continue
        try:
            os.remove(real_path)
            deleted += 1
            freed += size
        except OSError as exc:  # pragma: no cover - depends on FS permissions
            failed += 1
            failures.append((real_path, str(exc)))
    return deleted, failed, freed, failures


async def botapi_gc_once() -> GCResult:
    """One GC pass. Safe to call repeatedly; dry-run unless explicitly enabled."""
    settings = get_settings()
    data_dir = settings.telegram_bot_api_data_dir
    enabled = bool(getattr(settings, "telegram_bot_api_gc_enabled", False))
    # Dedicated grace period, with a fallback for older deployments whose
    # settings object predates telegram_bot_api_gc_grace_days. Never tie this to
    # retention_days: an operator keeping recordings for 36500 days would
    # otherwise disable GC entirely (cutoff before the file ever existed).
    grace_days = int(
        getattr(settings, "telegram_bot_api_gc_grace_days", 0) or 0
    ) or int(getattr(settings, "retention_days", 7) or 0)
    cutoff = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=grace_days)

    # Select only the columns we actually need, and only rows that carry a local
    # path. Materializing full TelegramObject entities for the whole table on a
    # 1 GB VPS turns an hourly housekeeping pass into a multi-MB allocation that
    # grows with every recording. A file is a candidate only if EVERY row that
    # could point at it is deleted.
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(
                    TelegramObject.file_path_cache,
                    TelegramObject.state,
                    TelegramObject.file_id,
                    TelegramObject.size_bytes,
                    TelegramObject.updated_at,
                    TelegramObject.created_at,
                ).where(TelegramObject.file_path_cache.isnot(None))
            )
        ).all()

    scanned, candidates = await asyncio.to_thread(
        _collect_gc_candidates, rows, data_dir, cutoff
    )

    for real_path, size, file_ids in candidates:
        log.info(
            "telegram.botapi_gc_candidate",
            path=real_path,
            size_bytes=size,
            file_ids=file_ids,
            enabled=enabled,
        )

    deleted, failed, freed, failures = await asyncio.to_thread(
        _unlink_candidates, candidates, enabled
    )
    for real_path, err in failures:
        log.warning("telegram.botapi_gc_failed", path=real_path, error=err)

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

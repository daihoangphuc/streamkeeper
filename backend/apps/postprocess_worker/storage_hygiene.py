"""Non-destructive storage hygiene for Telegram-backed deployments.

1. Logs a size summary for the shared local Bot API volume
   (``telegram_bot_api_data_dir``) and ``tg_cache`` and emits a warning when
   either crosses its configured threshold. It NEVER deletes anything; the
   existing ``botapi_gc`` sweep remains the only automated unlink path.
2. Backfills ``TelegramObject.file_path_cache`` for uploaded rows that have a
   ``file_id`` but no cached path yet (e.g. objects uploaded before resolve-on-
   upload existed, or where the fire-and-forget getFile missed). This turns
   first playback/seek into a local disk read on the shared volume.
"""
from __future__ import annotations

import asyncio
import os
from datetime import UTC, datetime, timedelta

from sqlalchemy import or_, select, update

from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings, get_settings
from packages.db.models import TelegramObject
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("postprocess")


def _dir_size_bytes(path: str) -> int:
    if not path or not os.path.isdir(path):
        return 0
    total = 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for name in files:
            try:
                st = os.stat(os.path.join(root, name), follow_symlinks=False)
            except OSError:
                continue
            total += int(st.st_size)
    return total


async def volume_usage_once(settings: Settings | None = None) -> dict[str, float]:
    settings = settings or get_settings()
    botapi_dir = getattr(settings, "telegram_bot_api_data_dir", "") or ""
    cache_dir = getattr(settings, "telegram_cache_dir", "") or ""
    botapi_bytes, cache_bytes = await asyncio.gather(
        asyncio.to_thread(_dir_size_bytes, botapi_dir),
        asyncio.to_thread(_dir_size_bytes, cache_dir),
    )
    gib = float(1024**3)
    botapi_gb = round(botapi_bytes / gib, 3)
    cache_gb = round(cache_bytes / gib, 3)
    botapi_warn = float(getattr(settings, "telegram_bot_api_volume_warn_gb", 0.0) or 0.0)
    cache_warn = float(getattr(settings, "telegram_cache_warn_gb", 0.0) or 0.0)
    result = {
        "botapi_gb": botapi_gb,
        "cache_gb": cache_gb,
        "botapi_warn_gb": botapi_warn,
        "cache_warn_gb": cache_warn,
    }
    if botapi_warn > 0 and botapi_gb >= botapi_warn:
        log.warning(
            "storage.botapi_volume_high",
            path=botapi_dir,
            used_gb=botapi_gb,
            warn_gb=botapi_warn,
            note="no automatic delete; run botapi_gc / review retention",
        )
    if cache_warn > 0 and cache_gb >= cache_warn:
        log.warning(
            "storage.tg_cache_volume_high",
            path=cache_dir,
            used_gb=cache_gb,
            warn_gb=cache_warn,
        )
    log.info("storage.volume_usage", **result)
    return result


async def backfill_file_path_cache_once(
    settings: Settings | None = None,
    *,
    limit: int = 200,
) -> int:
    """Resolve and persist missing ``file_path_cache`` values (bounded batch)."""
    settings = settings or get_settings()
    if (getattr(settings, "storage_backend", "") or "").strip().lower() != "telegram":
        return 0
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(TelegramObject.id, TelegramObject.storage_key, TelegramObject.file_id)
                .where(
                    TelegramObject.state == "uploaded",
                    TelegramObject.file_id.isnot(None),
                    or_(
                        TelegramObject.file_path_cache.is_(None),
                        TelegramObject.file_path_cache == "",
                    ),
                )
                .order_by(TelegramObject.created_at.desc())
                .limit(max(1, int(limit)))
            )
        ).all()
    if not rows:
        return 0
    storage = get_storage(settings)
    client = getattr(storage, "client", None)
    if client is None or not hasattr(client, "get_file_path"):
        return 0
    sem = asyncio.Semaphore(2)
    updated = 0

    async def _fill(row_id, key: str, file_id: str) -> None:
        nonlocal updated
        async with sem:
            try:
                file_path = await client.get_file_path(file_id)
            except Exception as exc:  # noqa: BLE001 - backfill is best-effort
                log.debug("storage.file_path_backfill_failed", key=key, error=_mask_string(str(exc)))
                return
            if not file_path:
                return
            expires = datetime.now(UTC) + timedelta(hours=1)
            try:
                async with session_scope() as session:
                    res = await session.execute(
                        update(TelegramObject)
                        .where(
                            TelegramObject.id == row_id,
                            or_(
                                TelegramObject.file_path_cache.is_(None),
                                TelegramObject.file_path_cache == "",
                            ),
                        )
                        .values(file_path_cache=file_path, file_path_expires_at=expires)
                    )
                    if res.rowcount:
                        updated += 1
            except Exception as exc:  # noqa: BLE001
                log.debug(
                    "storage.file_path_backfill_persist_failed",
                    key=key,
                    error=_mask_string(str(exc)),
                )

    await asyncio.gather(*(_fill(r[0], r[1], r[2]) for r in rows))
    if updated:
        log.info("storage.file_path_backfill_done", scanned=len(rows), updated=updated)
    return updated


async def storage_hygiene_loop() -> None:
    """Hourly: volume usage warnings + bounded file_path_cache backfill."""
    settings = get_settings()
    if (getattr(settings, "storage_backend", "") or "").strip().lower() != "telegram":
        log.info("storage.hygiene.disabled", backend=getattr(settings, "storage_backend", ""))
        await asyncio.Event().wait()
    interval = max(
        1, int(getattr(settings, "telegram_volume_check_interval_seconds", 3600) or 3600)
    )
    while True:
        try:
            await volume_usage_once(settings)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("storage.volume_check_error", err=_mask_string(str(exc)))
        try:
            await backfill_file_path_cache_once(settings)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("storage.file_path_backfill_error", err=_mask_string(str(exc)))
        await asyncio.sleep(interval)

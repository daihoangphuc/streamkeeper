"""Background R2 segment mirroring and selective recording backfill.

In ``R2_OFFLOAD_SEGMENTS_MODE=full`` the Telegram uploader does not await R2 on
the critical upload path; it only marks ``TelegramObject.r2_state='pending'``.
This worker loop drains pending/failed segment/init rows to R2 under
``hot/<storage_key>`` with a hard byte budget (``r2_offload_full_max_gb``) so
the 10 GB R2 free tier is never exhausted.

Source resolution order (cheapest/local first):
  1. ``<telegram_cache_dir>/<storage_key>`` (tg_cache)
  2. ``TelegramObject.file_path_cache`` (absolute or relative to
     ``telegram_bot_api_data_dir``)
  3. Telegram Bot API ``getFile`` + stream download into a temporary file

Objects are removed by the regular recording/clip deletion pipeline; there is
no fixed-TTL lifecycle rule on ``hot/``.
"""
from __future__ import annotations

import asyncio
import os
import tempfile
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import func, select, update

from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings, get_settings
from packages.db.models import RecordingFile, TelegramObject
from packages.db.recording_windows import parse_seg_index
from packages.db.session import session_scope, storage_key_prefix_filter, write_session_scope
from packages.storage import get_storage
from packages.storage.r2_offload import (
    delete_r2_hot_segments_best_effort,
    get_r2_segments_mode,
    is_r2_configured,
    mirror_segment_to_r2,
    r2_hot_key,
)

log = get_logger("postprocess")


@dataclass(frozen=True)
class _Candidate:
    id: uuid.UUID
    storage_key: str
    file_id: str | None
    file_path_cache: str | None
    size_bytes: int
    r2_state: str | None
    r2_attempts: int


def _cache_source_path(settings: Settings, storage_key: str) -> str | None:
    clean = (storage_key or "").strip().strip("/")
    if not clean or "\\" in clean:
        return None
    parts = clean.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    path = os.path.join(settings.telegram_cache_dir, *parts)
    return path if os.path.isfile(path) else None


def _resolve_recorded_path(settings: Settings, cached: str | None) -> str | None:
    if not cached:
        return None
    clean = cached.strip()
    if os.path.isabs(clean) or clean.startswith("/"):
        path = clean
    else:
        path = os.path.join(settings.telegram_bot_api_data_dir, clean)
    return path if os.path.isfile(path) else None


def _mirror_tmp_dir(settings: Settings) -> str:
    scratch = getattr(settings, "recorder_local_scratch_dir", "") or ""
    if scratch and os.path.isdir(scratch):
        return scratch
    return tempfile.gettempdir()


async def _resolve_mirror_source(
    settings: Settings,
    storage: object | None,
    candidate: _Candidate,
) -> tuple[str | None, str | None]:
    """Return (source_path, temp_path_to_remove) for a TelegramObject row."""
    cached = _cache_source_path(settings, candidate.storage_key)
    if cached:
        return cached, None
    recorded = _resolve_recorded_path(settings, candidate.file_path_cache)
    if recorded:
        return recorded, None
    client = getattr(storage, "client", None) if storage is not None else None
    if client is None or not candidate.file_id:
        return None, None

    file_path = await client.get_file_path(candidate.file_id)
    if not file_path:
        return None, None
    local = _resolve_recorded_path(settings, file_path)
    if local:
        return local, None

    ext = os.path.splitext(candidate.storage_key)[1] or ".bin"
    fd, tmp_path = await asyncio.to_thread(
        tempfile.mkstemp, prefix="sk-r2-", suffix=ext, dir=_mirror_tmp_dir(settings)
    )
    await asyncio.to_thread(os.close, fd)
    wrote = False
    try:
        try:
            iterator = client.stream_file(
                file_path,
                file_id=candidate.file_id,
                expected_size=candidate.size_bytes or None,
            )
        except TypeError:
            iterator = client.stream_file(file_path)
        fh = await asyncio.to_thread(open, tmp_path, "wb")
        try:
            async for chunk in iterator:
                if chunk:
                    await asyncio.to_thread(fh.write, chunk)
                    wrote = True
        finally:
            await asyncio.to_thread(fh.close)
    except BaseException:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        raise
    if not wrote:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        return None, None
    return tmp_path, tmp_path


def _remove_quietly(path: str | None) -> None:
    if not path:
        return
    try:
        os.remove(path)
    except OSError:
        pass


async def _mirrored_bytes(settings: Settings) -> int:
    async with session_scope() as session:
        used = (
            await session.execute(
                select(func.coalesce(func.sum(TelegramObject.size_bytes), 0)).where(
                    TelegramObject.r2_state == "mirrored",
                    TelegramObject.state != "deleted",
                )
            )
        ).scalar()
    return int(used or 0)


async def _update_mirror_result(
    candidate_id: uuid.UUID, *, ok: bool, error: str | None
) -> bool:
    now = datetime.now(UTC)
    values: dict[str, object] = {
        "r2_attempts": TelegramObject.r2_attempts + 1,
    }
    if ok:
        values.update(
            r2_state="mirrored",
            r2_mirrored_at=now,
            r2_last_error=None,
        )
    else:
        values.update(
            r2_state="failed",
            r2_last_error=(_mask_string(error) if error else "r2 mirror failed")[:500],
        )
    async with write_session_scope() as session:
        res = await session.execute(
            update(TelegramObject)
            .where(
                TelegramObject.id == candidate_id,
                TelegramObject.state == "uploaded",
            )
            .values(**values)
        )
        return bool(res.rowcount)


async def mirror_pending_segments_once(
    settings: Settings | None = None,
    *,
    max_items: int | None = None,
) -> dict[str, int | bool]:
    """Mirror up to ``max_items`` pending/failed segment rows to R2 once.

    Respects ``r2_offload_full_max_gb`` (0 = unlimited). Rows that exhaust
    ``r2_offload_full_max_attempts`` are left failed and no longer scanned.
    """
    settings = settings or get_settings()
    stats: dict[str, int | bool] = {
        "scanned": 0,
        "mirrored": 0,
        "failed": 0,
        "budget_skipped": 0,
        "skipped": False,
    }
    if get_r2_segments_mode(settings) == "off" or not is_r2_configured(settings):
        stats["skipped"] = True
        return stats

    batch = max(1, int(max_items or getattr(settings, "r2_mirror_batch_size", 8) or 8))
    max_attempts = max(1, int(getattr(settings, "r2_offload_full_max_attempts", 5) or 5))
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(
                    TelegramObject.id,
                    TelegramObject.storage_key,
                    TelegramObject.file_id,
                    TelegramObject.file_path_cache,
                    TelegramObject.size_bytes,
                    TelegramObject.r2_state,
                    TelegramObject.r2_attempts,
                )
                .where(
                    TelegramObject.state == "uploaded",
                    TelegramObject.r2_state.in_(("pending", "failed")),
                    TelegramObject.r2_attempts < max_attempts,
                )
                .order_by(TelegramObject.r2_attempts.asc(), TelegramObject.created_at.asc())
                .limit(batch * 4)
            )
        ).all()
    candidates: list[_Candidate] = []
    for row in rows:
        if r2_hot_key(row[1]) is None:
            continue
        candidates.append(
            _Candidate(
                id=row[0],
                storage_key=row[1],
                file_id=row[2],
                file_path_cache=row[3],
                size_bytes=int(row[4] or 0),
                r2_state=row[5],
                r2_attempts=int(row[6] or 0),
            )
        )
        if len(candidates) >= batch:
            break
    stats["scanned"] = len(candidates)
    if not candidates:
        return stats

    max_gb = float(getattr(settings, "r2_offload_full_max_gb", 0.0) or 0.0)
    budget_bytes = int(max_gb * 1024**3) if max_gb > 0 else 0
    used_bytes = await _mirrored_bytes(settings) if budget_bytes else 0
    concurrency = max(1, int(getattr(settings, "r2_offload_full_concurrency", 1) or 1))
    sem = asyncio.Semaphore(concurrency)
    budget_lock = asyncio.Lock()
    storage_cell: dict[str, object | None] = {"storage": None}

    def _get_storage() -> object:
        if storage_cell["storage"] is None:
            storage_cell["storage"] = get_storage(settings)
        return storage_cell["storage"]  # type: ignore[return-value]

    async def _process(candidate: _Candidate) -> None:
        nonlocal used_bytes
        async with sem:
            size = max(0, candidate.size_bytes)
            if budget_bytes:
                async with budget_lock:
                    if used_bytes + size > budget_bytes:
                        stats["budget_skipped"] = int(stats["budget_skipped"]) + 1
                        return
                    used_bytes += size
            source_path: str | None = None
            temp_path: str | None = None
            error: str | None = None
            ok = False
            try:
                source_path, temp_path = await _resolve_mirror_source(
                    settings, _get_storage(), candidate
                )
                if not source_path:
                    error = "source file unavailable"
                else:
                    ok = await mirror_segment_to_r2(
                        settings, source_path, candidate.storage_key
                    )
                    if not ok:
                        error = "r2 upload failed"
            except asyncio.CancelledError:
                if budget_bytes:
                    async with budget_lock:
                        used_bytes = max(0, used_bytes - size)
                raise
            except Exception as exc:  # noqa: BLE001 - one bad row must not kill the pass
                error = str(exc)
            finally:
                _remove_quietly(temp_path)
            if not ok and budget_bytes:
                async with budget_lock:
                    used_bytes = max(0, used_bytes - size)
            updated = False
            try:
                updated = await _update_mirror_result(candidate.id, ok=ok, error=error)
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "r2.mirror_state_update_failed",
                    key=candidate.storage_key,
                    err=_mask_string(str(exc)),
                )
                return
            if ok and not updated:
                # Race with recording deletion: the row was already marked
                # deleted after we uploaded. Remove the just-written object
                # so hot/ never leaks orphans past the recording lifecycle.
                try:
                    await delete_r2_hot_segments_best_effort(
                        settings, candidate.storage_key
                    )
                except Exception:  # noqa: BLE001
                    pass
            if ok:
                stats["mirrored"] = int(stats["mirrored"]) + 1
            else:
                stats["failed"] = int(stats["failed"]) + 1
                log.warning(
                    "r2.mirror_failed",
                    key=candidate.storage_key,
                    attempt=candidate.r2_attempts + 1,
                    err=_mask_string(error or "unknown"),
                )

    await asyncio.gather(*(_process(c) for c in candidates))
    if stats["mirrored"] or stats["failed"] or stats["budget_skipped"]:
        if stats["budget_skipped"]:
            log.warning(
                "r2.mirror_budget_reached",
                used_gb=round(used_bytes / (1024**3), 3),
                max_gb=max_gb,
                skipped=stats["budget_skipped"],
            )
        log.info("r2.mirror_pass_done", **stats)
    return stats


async def r2_mirror_loop() -> None:
    """Supervised loop draining pending/failed R2 segment mirror rows."""
    settings = get_settings()
    if get_r2_segments_mode(settings) == "off" or not is_r2_configured(settings):
        # Park (not return) so the supervisor does not spin-restart a no-op loop.
        log.info(
            "r2.mirror.disabled",
            mode=get_r2_segments_mode(settings),
            configured=is_r2_configured(settings),
        )
        await asyncio.Event().wait()
    interval = max(1.0, float(getattr(settings, "r2_mirror_interval_seconds", 60.0) or 60.0))
    while True:
        try:
            await mirror_pending_segments_once(settings)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - supervisor keeps us alive
            log.warning("r2.mirror_loop_error", err=_mask_string(str(exc)))
        await asyncio.sleep(interval)


async def mark_recording_for_r2_backfill(
    recording_id: str | uuid.UUID,
    *,
    force: bool = False,
) -> int:
    """Mark segment/init rows of one RecordingFile as pending for R2 mirror.

    By default already-mirrored rows are left untouched; ``force=True`` resets
    them to pending too. Clip boundaries (``start_seg_idx..end_seg_idx``) are
    respected so only segments belonging to the selected recording are marked.
    """
    rid = recording_id if isinstance(recording_id, uuid.UUID) else uuid.UUID(str(recording_id))
    async with session_scope() as session:
        rec = (
            await session.execute(
                select(
                    RecordingFile.storage_key,
                    RecordingFile.start_seg_idx,
                    RecordingFile.end_seg_idx,
                    RecordingFile.state,
                ).where(RecordingFile.id == rid)
            )
        ).first()
        if rec is None:
            raise LookupError(f"recording not found: {rid}")
        storage_key, seg_start, seg_end, _state = rec
        prefix = storage_key.rsplit("/", 1)[0] if "/" in storage_key else ""
        filters = [
            TelegramObject.state == "uploaded",
        ]
        if prefix:
            filters.append(storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"))
        rows = (
            await session.execute(
                select(
                    TelegramObject.id,
                    TelegramObject.storage_key,
                    TelegramObject.r2_state,
                ).where(*filters)
            )
        ).all()
        has_range = seg_start is not None and seg_end is not None and seg_end >= seg_start
        ids: list[uuid.UUID] = []
        for obj_id, key, r2_state in rows:
            if r2_hot_key(key) is None:
                continue
            if has_range:
                seg_idx = parse_seg_index(key)
                if seg_idx is not None and not (int(seg_start) <= seg_idx <= int(seg_end)):
                    continue
            if not force and r2_state == "mirrored":
                continue
            ids.append(obj_id)
    # Write phase rieng (BEGIN IMMEDIATE, chi update theo id da loc): khong
    # giu write lock qua vong quet Python, khong dinh BUSY_SNAPSHOT. Dieu
    # kien state='uploaded' giu nguyen y nghia cua ban doc truoc do.
    if ids:
        async with write_session_scope() as session:
            for start in range(0, len(ids), 500):
                chunk = ids[start : start + 500]
                await session.execute(
                    update(TelegramObject)
                    .where(
                        TelegramObject.id.in_(chunk),
                        TelegramObject.state == "uploaded",
                    )
                    .values(
                        r2_state="pending",
                        r2_attempts=0,
                        r2_last_error=None,
                    )
                )
    log.info("r2.backfill_marked", recording_id=str(rid), count=len(ids), force=force)
    return len(ids)


async def drain_r2_mirror(max_passes: int = 1000) -> dict[str, int]:
    """Drain pending/failed rows synchronously (for CLI backfill --drain)."""
    settings = get_settings()
    totals = {"mirrored": 0, "failed": 0, "budget_skipped": 0, "passes": 0}
    for _ in range(max_passes):
        stats = await mirror_pending_segments_once(settings)
        totals["passes"] += 1
        totals["mirrored"] += int(stats["mirrored"])
        totals["failed"] += int(stats["failed"])
        totals["budget_skipped"] += int(stats["budget_skipped"])
        if int(stats["scanned"]) == 0:
            break
        if int(stats["mirrored"]) == 0 and int(stats["failed"]) == 0:
            break
    return totals

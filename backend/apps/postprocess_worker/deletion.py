"""Xoa recording (async, 3 pha) + retention + delete/orphan sweeper.

Tach khoi jobs.py: viec xoa co rieng ho do progress (RecordingFile state),
tinh toan TelegramObject, va hai vong sweeper tu chua lanh. Khong lien quan
gi den finalize ca.
"""
from __future__ import annotations

import asyncio
import os
import tempfile
import time
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from sqlalchemy import exists, func, select, update

from apps.worker.queue import finalize_queue
from packages.core.hls import is_safe_hls_init, parse_extinf_segments
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    UserRecordingWindow,
    UserTarget,
)
from packages.db.recording_windows import parse_seg_index
from packages.db.session import (
    retry_on_sqlite_busy,
    session_scope,
    storage_key_prefix_filter,
    write_session_scope,
)
from packages.storage import get_storage
from packages.storage.r2_offload import delete_r2_objects_best_effort

log = get_logger("postprocess")

DELETE_PROGRESS_MIN_DELTA = 5
DELETE_PROGRESS_MIN_INTERVAL = 2.0
# Older SQLite builds cap bind variables at 999; playback uses the same 500
# chunk size (apps/api/routers/recordings.py:689). One query per chunk keeps
# retention from failing with "too many SQL variables" on a large backlog.
_SQLITE_BIND_CHUNK = 500


def _chunk_ids(ids: list[UUID], size: int = _SQLITE_BIND_CHUNK):
    for start in range(0, len(ids), size):
        yield ids[start : start + size]


def _count_object_states(objects, first_error: str | None) -> tuple[int, int, str | None]:
    """Count deleted vs failed Telegram objects, keeping the first error seen."""
    failed_count = 0
    done_count = 0
    for o in objects:
        if o.state != "deleted":
            failed_count += 1
            if first_error is None and o.last_error:
                first_error = o.last_error
        else:
            done_count += 1
    return failed_count, done_count, first_error

# Nhip mac dinh; co the ghi de bang DELETE_SWEEP_INTERVAL_SECONDS trong .env.
# 5.0 giay cu = 17.280 lan danh thuc/ngay va ~35.000 query/ngay (orphan_sweep co
# 3 JOIN) cho mot su kien xay ra vai lan moi tuan. API van day thang vao hang doi
# nen thao tac xoa VAN tuc thi; sweeper chi con la co che tu chua lanh.
DELETE_SWEEP_INTERVAL_SECONDS = 60.0


_session_delete_locks: dict[UUID, asyncio.Lock] = {}
_session_delete_waiters: dict[UUID, int] = {}
_local_delete_wake_counter: int = 0


def _delete_wake_path(settings=None) -> Path:
    cfg = settings or get_settings()
    base = (getattr(cfg, "recorder_local_scratch_dir", "") or "").strip()
    if base:
        try:
            p = Path(base)
            p.mkdir(parents=True, exist_ok=True)
            return p / ".delete_wake"
        except OSError:
            pass
    return Path(tempfile.gettempdir()) / "streamkeeper.delete_wake"


def signal_delete_worker() -> None:
    """Wake the decoupled delete worker across containers via a tiny shared wake file.

    Best-effort and synchronous: never raises and incurs zero DB overhead.
    """
    global _local_delete_wake_counter
    _local_delete_wake_counter += 1
    try:
        wake_file = _delete_wake_path()
        wake_file.write_text(f"{time.time_ns()}\n", encoding="utf-8")
    except OSError:
        pass


def _read_delete_wake_stamp(settings=None) -> tuple[int, int]:
    """Return `(mtime_ns, size)` of the shared wake file, or `(0, 0)` if absent."""
    try:
        st = os.stat(_delete_wake_path(settings))
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return (0, 0)


@dataclass
class _RecordingDeletePlan:
    rec_id: UUID
    session_id: UUID
    storage_key: str
    thumbnail_key: str | None
    storyboard_key: str | None
    rec_format: str
    is_shared_session: bool
    prefix: str | None
    protected_keys: set[str]
    target_ids: list[UUID]
    exact_shared_keys: list[str]
    total_objects: int


@asynccontextmanager
async def _session_delete_lock(session_id: UUID):
    """Serialize concurrent recording deletions sharing one parent session."""
    lock = _session_delete_locks.setdefault(session_id, asyncio.Lock())
    _session_delete_waiters[session_id] = _session_delete_waiters.get(session_id, 0) + 1
    try:
        async with lock:
            yield
    finally:
        rem = _session_delete_waiters.get(session_id, 1) - 1
        if rem <= 0:
            _session_delete_waiters.pop(session_id, None)
            if not lock.locked():
                _session_delete_locks.pop(session_id, None)
        else:
            _session_delete_waiters[session_id] = rem


async def delete_recording_objects(recording_id: UUID | str) -> None:
    rec_uuid = UUID(str(recording_id)) if isinstance(recording_id, str) else recording_id
    async with session_scope() as session:
        parent_session_id = (
            await session.execute(select(RecordingFile.session_id).where(RecordingFile.id == rec_uuid))
        ).scalar_one_or_none()
    if parent_session_id is None:
        log.info("delete_recording.not_found", recording_id=str(rec_uuid))
        return

    async with _session_delete_lock(parent_session_id):
        await _delete_recording_objects_locked(rec_uuid)


async def _delete_recording_objects_locked(rec_uuid: UUID) -> None:
    try:
        settings = get_settings()
        storage = get_storage(settings)
        baseline_deleted = 0
        # Step 1: Read recording row & build target objects list in short DB session
        async with session_scope() as session:
            row = (
                await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
            ).scalar_one_or_none()
            if row is None:
                log.info("delete_recording.not_found", recording_id=str(rec_uuid))
                return
            if row.state == "deleted":
                log.info("delete_recording.already_deleted", recording_id=str(rec_uuid))
                return

            storage_key = row.storage_key
            thumbnail_key = row.thumbnail_key
            storyboard_key = row.storyboard_key
            rec_format = row.format
            row_start_seg = getattr(row, "start_seg_idx", None)
            row_end_seg = getattr(row, "end_seg_idx", None)

            # Check whether any OTHER non-deleted RecordingFile, open UserRecordingWindow,
            # or active RecordingSession still references this session's shared prefix.
            other_files = list(
                (
                    await session.execute(
                        select(RecordingFile).where(
                            RecordingFile.session_id == row.session_id,
                            RecordingFile.id != row.id,
                            RecordingFile.state != "deleted",
                        )
                    )
                )
                .scalars()
                .all()
            )
            open_windows = list(
                (
                    await session.execute(
                        select(UserRecordingWindow).where(
                            UserRecordingWindow.session_id == row.session_id,
                            UserRecordingWindow.status.in_(
                                ("recording", "awaiting_session_end", "finalizing")
                            ),
                        )
                    )
                )
                .scalars()
                .all()
            )
            parent_sess = await session.get(RecordingSession, row.session_id)
            session_still_live = (
                parent_sess is not None
                and parent_sess.status in ("pending", "claimed", "recording", "finalizing")
            )
            is_shared_session = bool(other_files or open_windows or session_still_live)

            prefix = storage_key.rsplit("/", 1)[0] if rec_format == "hls" and "/" in storage_key else None
            protected_keys: set[str] = set()
            protected_intervals: list[tuple[int, int | None]] = []
            if is_shared_session:
                for of in other_files:
                    if of.storage_key:
                        protected_keys.add(of.storage_key)
                    if of.thumbnail_key:
                        protected_keys.add(of.thumbnail_key)
                    if of.storyboard_key:
                        protected_keys.add(of.storyboard_key)
                    if of.start_seg_idx is None or of.end_seg_idx is None:
                        protected_intervals.append((0, None))
                    else:
                        protected_intervals.append((of.start_seg_idx, of.end_seg_idx))
                for ow in open_windows:
                    protected_intervals.append((ow.start_seg_idx or 0, ow.end_seg_idx))
                if open_windows or session_still_live:
                    if prefix:
                        for shared_asset in (
                            "thumb.webp",
                            "thumb.jpg",
                            "thumb.jpeg",
                            "thumb.png",
                            "storyboard.jpg",
                        ):
                            protected_keys.add(f"{prefix}/{shared_asset}")
                if session_still_live:
                    protected_intervals.append((0, None))
                if prefix and (
                    session_still_live
                    or open_windows
                    or any(of.start_seg_idx is None for of in other_files)
                ):
                    protected_keys.add(f"{prefix}/master.m3u8")
                    protected_keys.add(f"{prefix}/low/index.m3u8")

            def _is_seg_protected(seg_idx: int) -> bool:
                for lo, hi in protected_intervals:
                    if seg_idx >= lo and (hi is None or seg_idx <= hi):
                        return True
                return False

            tg_objects: list[tuple[UUID, str]] = []
            exact_shared_keys: list[str] = []
            if prefix and rec_format == "hls":
                stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                    storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
                    TelegramObject.state != "deleted",
                )
                res_tg = await session.execute(stmt_tg)
                all_prefix_objs = list(res_tg.all())
                if is_shared_session:
                    baseline_deleted = (
                        await session.execute(
                            select(func.count(TelegramObject.id)).where(
                                storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
                                TelegramObject.state == "deleted",
                            )
                        )
                    ).scalar() or 0
                    if all_prefix_objs:
                        # Reference-safe GC: delete ONLY this recording's own manifest/thumb/storyboard
                        # and segments strictly unreferenced by any other recording or open window.
                        # Never delete shared CMAF `init*.mp4` while other recordings/windows exist.
                        for obj_id, obj_key in all_prefix_objs:
                            if obj_key in protected_keys:
                                continue
                            if is_safe_hls_init(obj_key.rsplit("/", 1)[-1]):
                                continue
                            if (
                                obj_key == storage_key
                                or (thumbnail_key and obj_key == thumbnail_key)
                                or (storyboard_key and obj_key == storyboard_key)
                                or obj_key in (f"{prefix}/master.m3u8", f"{prefix}/low/index.m3u8")
                            ):
                                tg_objects.append((obj_id, obj_key))
                                exact_shared_keys.append(obj_key)
                                continue
                            seg_idx = parse_seg_index(obj_key)
                            if seg_idx is None:
                                continue
                            in_row_span = (
                                (row_start_seg is None or seg_idx >= row_start_seg)
                                and (row_end_seg is None or seg_idx <= row_end_seg)
                            )
                            if in_row_span and not _is_seg_protected(seg_idx):
                                tg_objects.append((obj_id, obj_key))
                                exact_shared_keys.append(obj_key)
                    elif getattr(settings, "storage_backend", "telegram") != "telegram":
                        # Local / S3 reference-safe shared GC without TelegramObject rows.
                        for asset_key in (
                            storage_key,
                            thumbnail_key,
                            storyboard_key,
                            f"{prefix}/master.m3u8",
                            f"{prefix}/low/index.m3u8",
                        ):
                            if asset_key and asset_key not in protected_keys:
                                exact_shared_keys.append(asset_key)
                        parsed_segments: list[str] = []
                        if getattr(storage, "supports_local_path", False) and hasattr(storage, "resolve"):
                            try:
                                m_path = storage.resolve(storage_key)

                                def _read_clip_m() -> str:
                                    with open(m_path, encoding="utf-8", errors="ignore") as fh:
                                        return fh.read()

                                if await asyncio.to_thread(os.path.isfile, m_path):
                                    body = await asyncio.to_thread(_read_clip_m)
                                    parsed_segments = [n for n, _ in parse_extinf_segments(body)]
                            except Exception:  # noqa: BLE001
                                parsed_segments = []
                        if parsed_segments:
                            for fname in parsed_segments:
                                seg_idx = parse_seg_index(fname)
                                if seg_idx is not None and not _is_seg_protected(seg_idx):
                                    exact_shared_keys.append(f"{prefix}/{fname}")
                                    if row_start_seg is None:
                                        exact_shared_keys.append(f"{prefix}/low/{fname}")
                        elif row_start_seg is not None and row_end_seg is not None and (row_end_seg - row_start_seg) <= 50_000:
                            for seg_idx in range(row_start_seg, row_end_seg + 1):
                                if not _is_seg_protected(seg_idx):
                                    exact_shared_keys.append(f"{prefix}/seg_{seg_idx:05d}.ts")
                                    exact_shared_keys.append(f"{prefix}/seg_{seg_idx:05d}.m4s")
                else:
                    tg_objects = all_prefix_objs
                    for extra_asset in (thumbnail_key, storyboard_key):
                        if extra_asset and not any(k == extra_asset for _, k in tg_objects):
                            stmt_extra = select(TelegramObject.id, TelegramObject.storage_key).where(
                                TelegramObject.storage_key == extra_asset,
                                TelegramObject.state != "deleted",
                            )
                            res_extra = await session.execute(stmt_extra)
                            tg_objects.extend(list(res_extra.all()))
            else:
                candidate_keys = [
                    k for k in (storage_key, thumbnail_key, storyboard_key) if k and k not in protected_keys
                ]
                if candidate_keys:
                    stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                        TelegramObject.storage_key.in_(candidate_keys),
                        TelegramObject.state != "deleted",
                    )
                    res_tg = await session.execute(stmt_tg)
                    tg_objects = list(res_tg.all())

            target_ids: list[UUID] = [row_item[0] for row_item in tg_objects]
            if target_ids:
                total_objects = len(target_ids)
            else:
                keys_to_delete = [
                    k for k in (storage_key, thumbnail_key, storyboard_key) if k and k not in protected_keys
                ]
                total_objects = len(keys_to_delete) if keys_to_delete else 1

        # Step 1b: Persist progress totals in one short write transaction
        # (the plan scope above stays read-only; see batch path Phase 1/2).
        async with write_session_scope() as session:
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id == rec_uuid)
                .values(
                    delete_progress_total=total_objects,
                    delete_progress_done=0,
                    delete_error=None,
                )
            )

        # Step 2: Delete objects without holding DB session
        done_count = 0
        failed_count = 0
        last_written_done = 0
        first_error: str | None = None

        if rec_format == "hls":
            if target_ids and hasattr(storage, "delete_object_rows_by_ids"):
                delete_task = asyncio.create_task(storage.delete_object_rows_by_ids(target_ids))
            elif is_shared_session:
                if exact_shared_keys:
                    if hasattr(storage, "delete_exact_keys"):
                        delete_task = asyncio.create_task(storage.delete_exact_keys(exact_shared_keys))
                    else:
                        delete_task = asyncio.create_task(storage.delete(*exact_shared_keys))
                else:
                    async def _noop() -> None:
                        return None
                    delete_task = asyncio.create_task(_noop())
            else:
                delete_task = asyncio.create_task(storage.delete(storage_key))
            try:
                if target_ids:
                    while not delete_task.done():
                        done_set, _ = await asyncio.wait({delete_task}, timeout=DELETE_PROGRESS_MIN_INTERVAL)
                        if done_set:
                            break
                        finalize_queue.touch("delete_recording", str(rec_uuid))
                        async with session_scope() as session:
                            stmt_cnt = select(func.count(TelegramObject.id)).where(
                                storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
                                TelegramObject.state == "deleted",
                            )
                            raw_done = (await session.execute(stmt_cnt)).scalar() or 0
                            done_count = min(
                                max(0, int(raw_done) - (baseline_deleted if is_shared_session else 0)),
                                total_objects,
                            )

                        if done_count - last_written_done >= DELETE_PROGRESS_MIN_DELTA:
                            async with write_session_scope() as session:
                                r = (await session.execute(
                                    select(RecordingFile).where(RecordingFile.id == rec_uuid)
                                )).scalar_one_or_none()
                                if r:
                                    r.delete_progress_done = done_count
                                    session.add(r)
                            last_written_done = done_count
            except Exception as exc:  # noqa: BLE001
                if first_error is None:
                    first_error = str(exc)

            try:
                await delete_task
            except Exception as exc:  # noqa: BLE001
                if first_error is None:
                    first_error = str(exc)

            async with session_scope() as session:
                if target_ids:
                    res_objs = []
                    for chunk in _chunk_ids(target_ids):
                        stmt_objs = select(TelegramObject).where(TelegramObject.id.in_(chunk))
                        res_chunk = (await session.execute(stmt_objs)).scalars().all()
                        res_objs.extend(res_chunk)

                    failed_count, done_count, first_error = _count_object_states(
                        res_objs, first_error
                    )
                else:
                    done_count = total_objects
        else:
            keys_to_delete = [
                k for k in (storage_key, thumbnail_key, storyboard_key) if k and k not in protected_keys
            ]
            if keys_to_delete:
                try:
                    await storage.delete(*keys_to_delete)
                except Exception as exc:  # noqa: BLE001
                    if first_error is None:
                        first_error = str(exc)

                async with session_scope() as session:
                    stmt_objs = select(TelegramObject).where(TelegramObject.storage_key.in_(keys_to_delete))
                    res_objs = (await session.execute(stmt_objs)).scalars().all()

                    failed_count, done_count, first_error = _count_object_states(
                        res_objs, first_error
                    )

                    found_keys = {o.storage_key for o in res_objs}
                    for k in keys_to_delete:
                        if k not in found_keys:
                            done_count += 1
            else:
                done_count = total_objects

        # Step 3: Finalize recording state in short DB session
        async with write_session_scope() as session:
            r = (
                await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
            ).scalar_one_or_none()
            if r:
                if failed_count > 0 or first_error is not None:
                    err_base = first_error or "Deletion failed for some objects"
                    full_err = f"{err_base} ({failed_count}/{total_objects} object thất bại)"
                    r.state = "active"
                    r.delete_error = full_err[:300]
                    r.delete_progress_done = done_count
                    session.add(r)
                    log.warning(
                        "delete_recording.partial_failure",
                        recording_id=str(rec_uuid),
                        error=r.delete_error,
                    )
                else:
                    r.state = "deleted"
                    r.delete_progress_done = r.delete_progress_total
                    r.delete_error = None
                    r.deleted_at = datetime.now(UTC)
                    session.add(r)
                    log.info("delete_recording.complete", recording_id=str(rec_uuid))

        # Step 4: Clean up R2 thumbnails/storyboards outside DB transaction scope
        if failed_count == 0 and first_error is None:
            r2_thumb = thumbnail_key if thumbnail_key not in protected_keys else None
            r2_story = storyboard_key if storyboard_key not in protected_keys else None
            await delete_r2_objects_best_effort(settings, r2_thumb, r2_story)

    except Exception as exc:  # noqa: BLE001
        log.error("delete_recording.failed", recording_id=str(rec_uuid), err=str(exc))
        try:
            async with write_session_scope() as session:
                r = (
                    await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
                ).scalar_one_or_none()
                if r:
                    r.state = "active"
                    r.delete_error = str(exc)[:300]
                    session.add(r)
        except Exception as recovery_exc:  # noqa: BLE001
            log.error(
                "delete_recording.error_state_update_failed",
                recording_id=str(rec_uuid),
                error=str(recovery_exc),
            )


async def delete_recordings_batch(recording_ids: list[UUID | str]) -> int:
    """Coalesce deletion of multiple recordings (same or across targets) in ONE storage pass.

    - Acquires per-session locks in sorted UUID order to prevent deadlocks.
    - Treats batch-sibling clips of the same session as deleted together so full-target
      deletes clean the entire prefix cleanly without leaving orphaned init/thumb files,
      while strictly protecting active siblings, open UserRecordingWindows, and live sessions.
    - Caps objects per pass (`delete_worker_max_objects_per_batch`) to stay well inside
      the 352 MiB VPS worker RAM ceiling (always processes at least 1 recording).
    - Coalesces all TelegramObject IDs across the batch into ONE `delete_object_rows_by_ids`
      call (full 100-msg RPCs across all chats & bots concurrently), commits all RecordingFile
      states in 1 DB write transaction, and cleans all R2 thumbnails in 1 batch S3 call.
    """
    unique_ids: list[UUID] = list(
        dict.fromkeys(
            UUID(str(rid)) if not isinstance(rid, UUID) else rid for rid in recording_ids
        )
    )
    if not unique_ids:
        return 0

    settings = get_settings()
    storage = get_storage(settings)
    max_objs = max(100, int(getattr(settings, "delete_worker_max_objects_per_batch", 2000) or 2000))

    # Resolve parent session IDs first to acquire deterministic sorted locks.
    rec_to_sess: dict[UUID, UUID] = {}
    async with session_scope() as session:
        for chunk in _chunk_ids(unique_ids):
            rows = (
                await session.execute(
                    select(RecordingFile.id, RecordingFile.session_id).where(
                        RecordingFile.id.in_(chunk),
                        RecordingFile.state != "deleted",
                    )
                )
            ).all()
            for rid, sid in rows:
                rec_to_sess[rid] = sid

    if not rec_to_sess:
        return 0

    ordered_rec_ids = [rid for rid in unique_ids if rid in rec_to_sess]
    sorted_session_ids = sorted(set(rec_to_sess.values()), key=lambda u: str(u))

    async with AsyncExitStack() as stack:
        for sid in sorted_session_ids:
            await stack.enter_async_context(_session_delete_lock(sid))

        return await _delete_recordings_batch_locked(
            ordered_rec_ids,
            sorted_session_ids,
            settings=settings,
            storage=storage,
            max_objs=max_objs,
        )


async def _delete_recordings_batch_locked(
    ordered_rec_ids: list[UUID],
    session_ids: list[UUID],
    *,
    settings,
    storage,
    max_objs: int,
) -> int:
    plans: list[_RecordingDeletePlan] = []
    all_target_ids_set: set[UUID] = set()
    all_target_ids: list[UUID] = []

    # Phase 1: Plan the batch in a single short DB session.
    async with session_scope() as session:
        rec_rows: dict[UUID, RecordingFile] = {}
        for chunk in _chunk_ids(ordered_rec_ids):
            for r in (
                await session.execute(
                    select(RecordingFile).where(
                        RecordingFile.id.in_(chunk),
                        RecordingFile.state != "deleted",
                    )
                )
            ).scalars().all():
                rec_rows[r.id] = r

        if not rec_rows:
            return 0

        # Preload all active siblings, open windows, and parent sessions for the batch.
        siblings_by_sess: dict[UUID, list[RecordingFile]] = {}
        windows_by_sess: dict[UUID, list[UserRecordingWindow]] = {}
        parent_sess_map: dict[UUID, RecordingSession] = {}
        for chunk in _chunk_ids(session_ids):
            for rf in (
                await session.execute(
                    select(RecordingFile).where(
                        RecordingFile.session_id.in_(chunk),
                        RecordingFile.state != "deleted",
                    )
                )
            ).scalars().all():
                siblings_by_sess.setdefault(rf.session_id, []).append(rf)
            for ow in (
                await session.execute(
                    select(UserRecordingWindow).where(
                        UserRecordingWindow.session_id.in_(chunk),
                        UserRecordingWindow.status.in_(
                            ("recording", "awaiting_session_end", "finalizing")
                        ),
                    )
                )
            ).scalars().all():
                windows_by_sess.setdefault(ow.session_id, []).append(ow)
            for ps in (
                await session.execute(
                    select(RecordingSession).where(RecordingSession.id.in_(chunk))
                )
            ).scalars().all():
                parent_sess_map[ps.id] = ps

        # Select recordings respecting the RAM/object cap (always include at least 1).
        # Group by session_id so all clips belonging to the same session in this batch
        # are decided together (preventing partial-session misclassification).
        selected_rows: list[RecordingFile] = []
        prefix_objs_cache: dict[str, list[tuple[UUID, str]]] = {}

        # First pass: group candidate rows by session_id in original order.
        sess_order: list[UUID] = []
        rows_by_sess: dict[UUID, list[RecordingFile]] = {}
        for rid in ordered_rec_ids:
            row = rec_rows.get(rid)
            if row is None:
                continue
            if row.session_id not in rows_by_sess:
                sess_order.append(row.session_id)
                rows_by_sess[row.session_id] = []
            rows_by_sess[row.session_id].append(row)

        estimated_objs = 0
        for sid in sess_order:
            sess_rows = rows_by_sess[sid]
            sess_est = 0
            for row in sess_rows:
                prefix = (
                    row.storage_key.rsplit("/", 1)[0]
                    if row.format == "hls" and "/" in row.storage_key
                    else None
                )
                if prefix and prefix not in prefix_objs_cache:
                    stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
                        TelegramObject.state != "deleted",
                    )
                    prefix_objs_cache[prefix] = list((await session.execute(stmt_tg)).all())
                if prefix:
                    sess_est += len(prefix_objs_cache.get(prefix, ()))
                else:
                    sess_est += 1
            if selected_rows and estimated_objs + sess_est > max_objs:
                break
            selected_rows.extend(sess_rows)
            estimated_objs += sess_est

        selected_id_set = {r.id for r in selected_rows}

        for row in selected_rows:
            storage_key = row.storage_key
            thumbnail_key = row.thumbnail_key
            storyboard_key = row.storyboard_key
            rec_format = row.format
            row_start_seg = getattr(row, "start_seg_idx", None)
            row_end_seg = getattr(row, "end_seg_idx", None)

            other_files = [
                of
                for of in siblings_by_sess.get(row.session_id, ())
                if of.id not in selected_id_set
            ]
            open_windows = windows_by_sess.get(row.session_id, [])
            parent_sess = parent_sess_map.get(row.session_id)
            session_still_live = (
                parent_sess is not None
                and parent_sess.status in ("pending", "claimed", "recording", "finalizing")
            )
            is_shared_session = bool(other_files or open_windows or session_still_live)

            prefix = (
                storage_key.rsplit("/", 1)[0]
                if rec_format == "hls" and "/" in storage_key
                else None
            )
            protected_keys: set[str] = set()
            protected_intervals: list[tuple[int, int | None]] = []
            if is_shared_session:
                for of in other_files:
                    if of.storage_key:
                        protected_keys.add(of.storage_key)
                    if of.thumbnail_key:
                        protected_keys.add(of.thumbnail_key)
                    if of.storyboard_key:
                        protected_keys.add(of.storyboard_key)
                    if of.start_seg_idx is None or of.end_seg_idx is None:
                        protected_intervals.append((0, None))
                    else:
                        protected_intervals.append((of.start_seg_idx, of.end_seg_idx))
                for ow in open_windows:
                    protected_intervals.append((ow.start_seg_idx or 0, ow.end_seg_idx))
                if (open_windows or session_still_live) and prefix:
                    for shared_asset in (
                        "thumb.webp",
                        "thumb.jpg",
                        "thumb.jpeg",
                        "thumb.png",
                        "storyboard.jpg",
                    ):
                        protected_keys.add(f"{prefix}/{shared_asset}")
                if session_still_live:
                    protected_intervals.append((0, None))
                if prefix and (
                    session_still_live
                    or open_windows
                    or any(of.start_seg_idx is None for of in other_files)
                ):
                    protected_keys.add(f"{prefix}/master.m3u8")
                    protected_keys.add(f"{prefix}/low/index.m3u8")

            def _is_seg_protected(seg_idx: int) -> bool:
                for lo, hi in protected_intervals:
                    if seg_idx >= lo and (hi is None or seg_idx <= hi):
                        return True
                return False

            tg_objects: list[tuple[UUID, str]] = []
            exact_shared_keys: list[str] = []
            if prefix and rec_format == "hls":
                all_prefix_objs = prefix_objs_cache.get(prefix, [])
                if is_shared_session:
                    if all_prefix_objs:
                        for obj_id, obj_key in all_prefix_objs:
                            if obj_key in protected_keys:
                                continue
                            if is_safe_hls_init(obj_key.rsplit("/", 1)[-1]):
                                continue
                            if (
                                obj_key == storage_key
                                or (thumbnail_key and obj_key == thumbnail_key)
                                or (storyboard_key and obj_key == storyboard_key)
                                or obj_key in (f"{prefix}/master.m3u8", f"{prefix}/low/index.m3u8")
                            ):
                                tg_objects.append((obj_id, obj_key))
                                exact_shared_keys.append(obj_key)
                                continue
                            seg_idx = parse_seg_index(obj_key)
                            if seg_idx is None:
                                continue
                            in_row_span = (
                                (row_start_seg is None or seg_idx >= row_start_seg)
                                and (row_end_seg is None or seg_idx <= row_end_seg)
                            )
                            if in_row_span and not _is_seg_protected(seg_idx):
                                tg_objects.append((obj_id, obj_key))
                                exact_shared_keys.append(obj_key)
                    elif getattr(settings, "storage_backend", "telegram") != "telegram":
                        for asset_key in (
                            storage_key,
                            thumbnail_key,
                            storyboard_key,
                            f"{prefix}/master.m3u8",
                            f"{prefix}/low/index.m3u8",
                        ):
                            if asset_key and asset_key not in protected_keys:
                                exact_shared_keys.append(asset_key)
                        parsed_segments: list[str] = []
                        if getattr(storage, "supports_local_path", False) and hasattr(storage, "resolve"):
                            try:
                                m_path = storage.resolve(storage_key)

                                def _read_clip_m(p: str = m_path) -> str:
                                    with open(p, encoding="utf-8", errors="ignore") as fh:
                                        return fh.read()

                                if await asyncio.to_thread(os.path.isfile, m_path):
                                    body = await asyncio.to_thread(_read_clip_m)
                                    parsed_segments = [n for n, _ in parse_extinf_segments(body)]
                            except Exception:  # noqa: BLE001
                                parsed_segments = []
                        if parsed_segments:
                            for fname in parsed_segments:
                                seg_idx = parse_seg_index(fname)
                                if seg_idx is not None and not _is_seg_protected(seg_idx):
                                    exact_shared_keys.append(f"{prefix}/{fname}")
                                    if row_start_seg is None:
                                        exact_shared_keys.append(f"{prefix}/low/{fname}")
                        elif (
                            row_start_seg is not None
                            and row_end_seg is not None
                            and (row_end_seg - row_start_seg) <= 50_000
                        ):
                            for seg_idx in range(row_start_seg, row_end_seg + 1):
                                if not _is_seg_protected(seg_idx):
                                    exact_shared_keys.append(f"{prefix}/seg_{seg_idx:05d}.ts")
                                    exact_shared_keys.append(f"{prefix}/seg_{seg_idx:05d}.m4s")
                else:
                    tg_objects = list(all_prefix_objs)
                    for extra_asset in (thumbnail_key, storyboard_key):
                        if extra_asset and not any(k == extra_asset for _, k in tg_objects):
                            stmt_extra = select(TelegramObject.id, TelegramObject.storage_key).where(
                                TelegramObject.storage_key == extra_asset,
                                TelegramObject.state != "deleted",
                            )
                            tg_objects.extend(list((await session.execute(stmt_extra)).all()))
            else:
                candidate_keys = [
                    k
                    for k in (storage_key, thumbnail_key, storyboard_key)
                    if k and k not in protected_keys
                ]
                if candidate_keys:
                    stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                        TelegramObject.storage_key.in_(candidate_keys),
                        TelegramObject.state != "deleted",
                    )
                    tg_objects = list((await session.execute(stmt_tg)).all())

            target_ids = [oid for oid, _ in tg_objects]
            for oid in target_ids:
                if oid not in all_target_ids_set:
                    all_target_ids_set.add(oid)
                    all_target_ids.append(oid)

            if target_ids:
                total_objects = len(target_ids)
            else:
                keys_to_delete = [
                    k
                    for k in (storage_key, thumbnail_key, storyboard_key)
                    if k and k not in protected_keys
                ]
                total_objects = len(keys_to_delete) if keys_to_delete else 1

            plans.append(
                _RecordingDeletePlan(
                    rec_id=row.id,
                    session_id=row.session_id,
                    storage_key=storage_key,
                    thumbnail_key=thumbnail_key,
                    storyboard_key=storyboard_key,
                    rec_format=rec_format,
                    is_shared_session=is_shared_session,
                    prefix=prefix,
                    protected_keys=protected_keys,
                    target_ids=target_ids,
                    exact_shared_keys=exact_shared_keys,
                    total_objects=total_objects,
                )
            )

    if not plans:
        return 0

    # Record initial progress totals in one short write transaction.
    async with write_session_scope() as session:
        for plan in plans:
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id == plan.rec_id)
                .values(
                    delete_progress_total=plan.total_objects,
                    delete_progress_done=0,
                    delete_error=None,
                )
            )

    # Phase 2: Execute storage deletion WITHOUT holding any DB transaction.
    plan_errors: dict[UUID, str | None] = {p.rec_id: None for p in plans}
    use_coalesced_telegram = hasattr(storage, "delete_object_rows_by_ids") and bool(all_target_ids)

    if use_coalesced_telegram:
        try:
            await storage.delete_object_rows_by_ids(all_target_ids)
        except Exception as exc:  # noqa: BLE001
            err_str = str(exc)
            for p in plans:
                if p.target_ids:
                    plan_errors[p.rec_id] = err_str
    else:
        sem = asyncio.Semaphore(4)

        async def _delete_plan_storage(plan: _RecordingDeletePlan) -> None:
            async with sem:
                try:
                    if plan.rec_format == "hls":
                        if plan.is_shared_session:
                            if plan.exact_shared_keys:
                                if hasattr(storage, "delete_exact_keys"):
                                    await storage.delete_exact_keys(plan.exact_shared_keys)
                                else:
                                    await storage.delete(*plan.exact_shared_keys)
                        else:
                            await storage.delete(plan.storage_key)
                    else:
                        keys = [
                            k
                            for k in (plan.storage_key, plan.thumbnail_key, plan.storyboard_key)
                            if k and k not in plan.protected_keys
                        ]
                        if keys:
                            await storage.delete(*keys)
                except Exception as exc:  # noqa: BLE001
                    plan_errors[plan.rec_id] = str(exc)

        await asyncio.gather(*(_delete_plan_storage(p) for p in plans))

    # Phase 3: Verify object states in one chunked read query.
    obj_states: dict[UUID, tuple[str, str | None]] = {}
    if all_target_ids:
        async with session_scope() as session:
            for chunk in _chunk_ids(all_target_ids):
                rows = (
                    await session.execute(
                        select(
                            TelegramObject.id,
                            TelegramObject.state,
                            TelegramObject.last_error,
                        ).where(TelegramObject.id.in_(chunk))
                    )
                ).all()
                for oid, st, last_err in rows:
                    obj_states[oid] = (str(st), last_err)

    succeeded_plans: list[_RecordingDeletePlan] = []
    failed_updates: list[tuple[UUID, int, str]] = []

    for plan in plans:
        first_err = plan_errors.get(plan.rec_id)
        failed_count = 0
        done_count = 0
        if plan.target_ids:
            for oid in plan.target_ids:
                st, last_err = obj_states.get(oid, ("deleted", None))
                if st != "deleted":
                    failed_count += 1
                    if first_err is None and last_err:
                        first_err = last_err
                else:
                    done_count += 1
        else:
            done_count = plan.total_objects

        if failed_count > 0 or first_err is not None:
            err_base = first_err or "Deletion failed for some objects"
            full_err = f"{err_base} ({failed_count}/{plan.total_objects} object thất bại)"[:300]
            failed_updates.append((plan.rec_id, done_count, full_err))
            log.warning(
                "delete_recording.partial_failure",
                recording_id=str(plan.rec_id),
                error=full_err,
            )
        else:
            succeeded_plans.append(plan)

    # Phase 4: Commit all RecordingFile outcomes in ONE write transaction.
    now = datetime.now(UTC)
    async with write_session_scope() as session:
        if succeeded_plans:
            ok_ids = [p.rec_id for p in succeeded_plans]
            for chunk in _chunk_ids(ok_ids):
                await session.execute(
                    update(RecordingFile)
                    .where(RecordingFile.id.in_(chunk))
                    .values(
                        state="deleted",
                        delete_progress_done=RecordingFile.delete_progress_total,
                        delete_error=None,
                        deleted_at=now,
                    )
                )
        for rec_id, done_count, err_msg in failed_updates:
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id == rec_id)
                .values(
                    state="active",
                    delete_error=err_msg,
                    delete_progress_done=done_count,
                )
            )

    if succeeded_plans:
        log.info(
            "delete_recording.batch_complete",
            recordings=len(succeeded_plans),
            failed=len(failed_updates),
            objects=len(all_target_ids),
        )

    # Phase 5: Single S3 Multi-Object Delete pass for all R2 thumbnails/storyboards.
    r2_keys: list[str] = []
    for plan in succeeded_plans:
        if plan.thumbnail_key and plan.thumbnail_key not in plan.protected_keys:
            r2_keys.append(plan.thumbnail_key)
        if plan.storyboard_key and plan.storyboard_key not in plan.protected_keys:
            r2_keys.append(plan.storyboard_key)
    if r2_keys:
        await delete_r2_objects_best_effort(settings, *r2_keys)

    return len(plans)


async def drain_deleting_recordings_once() -> int:
    """Drain one coalesced batch of `state='deleting' AND delete_error IS NULL` rows."""
    settings = get_settings()
    batch_size = max(1, int(getattr(settings, "delete_worker_batch_size", 32) or 32))
    async with session_scope() as session:
        res = await session.execute(
            select(RecordingFile.id)
            .where(
                RecordingFile.state == "deleting",
                RecordingFile.delete_error.is_(None),
            )
            .order_by(RecordingFile.created_at.asc())
            .limit(batch_size)
        )
        ids = [row[0] for row in res.all()]
    if not ids:
        return 0
    return await delete_recordings_batch(ids)


async def retention_cleanup() -> None:
    settings = get_settings()
    if int(getattr(settings, "retention_days", 0) or 0) <= 0:
        return
    cutoff = datetime.now(UTC) - timedelta(days=settings.retention_days)

    # Session 1: Read expired active recording IDs
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(RecordingFile.id).where(
                    RecordingFile.created_at < cutoff,
                    RecordingFile.state == "active",
                )
            )
        ).scalars().all()
        expired_ids = list(rows)

    if not expired_ids:
        log.info("retention.cleanup", queued=0, total_expired=0, retention_days=settings.retention_days)
        return

    # Session 2: Update state to deleting for all candidates (chunked, still one
    # transaction — no commit per chunk). BEGIN IMMEDIATE: write-only scope.
    async with write_session_scope() as session:
        for chunk in _chunk_ids(expired_ids):
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id.in_(chunk))
                .values(state="deleting", delete_progress_done=0, delete_error=None)
            )

    # Enqueue outside DB session
    queued_ids: list[UUID] = []
    failed_ids: list[UUID] = []
    for rec_id in expired_ids:
        pushed = await finalize_queue.put_unique("delete_recording", str(rec_id))
        if pushed:
            queued_ids.append(rec_id)
        else:
            failed_ids.append(rec_id)

    # Session 3: Revert failed ones back to active in a short session
    if failed_ids:
        async with write_session_scope() as session:
            for chunk in _chunk_ids(failed_ids):
                await session.execute(
                    update(RecordingFile)
                    .where(RecordingFile.id.in_(chunk))
                    .values(state="active")
                )

    if queued_ids:
        signal_delete_worker()

    log.info("retention.cleanup", queued=len(queued_ids), total_expired=len(expired_ids), retention_days=settings.retention_days)


async def retention_loop() -> None:
    log.info("retention.loop_start")
    while True:
        try:
            await retention_cleanup()
        except Exception as exc:  # noqa: BLE001
            log.error("retention.error", err=str(exc))
        await asyncio.sleep(3600)


async def delete_sweep_once() -> int:
    """Requeue rows another process marked as deleting.

    finalize_queue is process-local (apps/worker/queue.py), so a delete
    enqueued by the API container has no consumer there. The DB row state is
    the real source of truth: this sweeper turns it into a job inside the
    worker process. It also self-heals rows left in deleting by a crash or
    restart. Rows carrying delete_error are skipped so a permanently failing
    object cannot hot-loop; a fresh user-triggered delete clears that column
    and makes the row eligible again.
    """
    async with session_scope() as session:
        res = await session.execute(
            select(RecordingFile.id).where(
                RecordingFile.state == "deleting",
                RecordingFile.delete_error.is_(None),
            )
        )
        ids = [str(row[0]) for row in res.all()]
    # Enqueue outside the DB session: the pool holds a single connection and
    # put_unique never touches the database.
    queued = 0
    for rec_id in ids:
        if await finalize_queue.put_unique("delete_recording", rec_id):
            queued += 1
    if queued:
        log.info("delete_sweeper.requeued", count=queued)
    return queued


async def orphan_sweep_once() -> int:
    """Mark recordings whose target nobody watches any more.

    ``DELETE /targets/{id}`` already marks the target's recordings, but it cannot
    see the future: a target deleted while a recording is still running gets that
    recording's row created *later*, when the recorder finalizes. Without this
    sweep those segments would stay in the Telegram chat forever, invisible in the
    UI. It also heals anything an API crash left half-done.

    An archived target with no watcher is the marker: that state is only ever set
    by a delete that removed the last watcher.
    """
    async def _mark_once() -> list:
        async with write_session_scope() as session:
            watched = exists().where(UserTarget.target_id == Target.id)
            ids = (
                await session.execute(
                    select(RecordingFile.id)
                    .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                    .join(Target, Target.id == RecordingSession.target_id)
                    .where(
                        Target.status == "archived",
                        ~watched,
                        RecordingFile.state.notin_(["deleted", "deleting"]),
                    )
                )
            ).scalars().all()
            for chunk in _chunk_ids(list(ids)):
                await session.execute(
                    update(RecordingFile)
                    .where(RecordingFile.id.in_(chunk))
                    .values(state="deleting", delete_progress_done=0, delete_error=None)
                )
            return list(ids)

    ids = await retry_on_sqlite_busy(_mark_once)
    if not ids:
        return 0
    log.info("orphan_sweeper.marked", count=len(ids))
    signal_delete_worker()
    return len(ids)


async def delete_sweeper_loop() -> None:
    """Decoupled coalesced batch delete worker loop.

    Runs independently of `postprocess_loop` (`POSTPROCESS_CONCURRENCY=1`) and
    `finalize_queue` so massive deletions never block live stream finalizations.
    Wakes in <= 1s via the shared `.delete_wake` file (zero DB polling while idle)
    and falls back to periodic DB sweeps for crash recovery and orphan cleanup.
    """
    settings = get_settings()
    interval = max(1.0, float(settings.delete_sweep_interval_seconds))
    orphan_interval = max(10.0, float(settings.orphan_sweep_interval_seconds))
    wake_poll = max(0.2, float(getattr(settings, "delete_wake_poll_seconds", 1.0) or 1.0))
    log.info(
        "delete_sweeper.loop_start",
        interval=interval,
        orphan_interval=orphan_interval,
        wake_poll=wake_poll,
        batch_size=int(getattr(settings, "delete_worker_batch_size", 32) or 32),
    )
    last_orphan = 0.0
    last_full_sweep = 0.0
    last_wake_stamp = (0, 0)
    last_local_wake = -1

    while True:
        try:
            now = time.monotonic()
            should_drain = False

            if now - last_orphan >= orphan_interval:
                last_orphan = now
                marked = await orphan_sweep_once()
                if marked > 0:
                    should_drain = True

            current_stamp = _read_delete_wake_stamp(settings)
            if current_stamp != last_wake_stamp:
                last_wake_stamp = current_stamp
                should_drain = True

            if _local_delete_wake_counter != last_local_wake:
                last_local_wake = _local_delete_wake_counter
                should_drain = True

            if now - last_full_sweep >= interval:
                last_full_sweep = now
                should_drain = True

            if should_drain:
                while True:
                    processed = await drain_deleting_recordings_once()
                    if processed <= 0:
                        break
                # Refresh stamps after draining so wake signals written before our
                # drain do not cause an extra redundant DB query.
                last_wake_stamp = _read_delete_wake_stamp(settings)
                last_local_wake = _local_delete_wake_counter
                last_full_sweep = time.monotonic()
        except Exception as exc:  # noqa: BLE001
            log.error("delete_sweeper.error", err=str(exc))
        await asyncio.sleep(min(wake_poll, interval))

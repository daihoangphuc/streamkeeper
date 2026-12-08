"""Xoa recording (async, 3 pha) + retention + delete/orphan sweeper.

Tach khoi jobs.py: viec xoa co rieng ho do progress (RecordingFile state),
tinh toan TelegramObject, va hai vong sweeper tu chua lanh. Khong lien quan
gi den finalize ca.
"""
from __future__ import annotations

import asyncio
import os
import time
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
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
from packages.db.session import session_scope, storage_key_prefix_filter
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
                        for asset_key in (storage_key, thumbnail_key, storyboard_key):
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

            row.delete_progress_total = total_objects
            row.delete_progress_done = 0
            row.delete_error = None
            session.add(row)

        # Step 2: Delete objects without holding DB session
        done_count = 0
        failed_count = 0
        last_written_done = 0
        first_error: str | None = None

        if rec_format == "hls":
            if is_shared_session:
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
                            async with session_scope() as session:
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
        async with session_scope() as session:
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
            async with session_scope() as session:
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
    # transaction — no commit per chunk).
    async with session_scope() as session:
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
        async with session_scope() as session:
            for chunk in _chunk_ids(failed_ids):
                await session.execute(
                    update(RecordingFile)
                    .where(RecordingFile.id.in_(chunk))
                    .values(state="active")
                )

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
    async with session_scope() as session:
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
        if not ids:
            return 0
        for chunk in _chunk_ids(list(ids)):
            await session.execute(
                update(RecordingFile)
                .where(RecordingFile.id.in_(chunk))
                .values(state="deleting", delete_progress_done=0, delete_error=None)
            )
        await session.commit()
    log.info("orphan_sweeper.marked", count=len(ids))
    return len(ids)


async def delete_sweeper_loop() -> None:
    settings = get_settings()
    interval = float(settings.delete_sweep_interval_seconds)
    # orphan_sweep chi bat truong hop target bi xoa GIUA luc dang ghi -- hiem,
    # nen no chay o nhip rieng, thua hon nhieu, thay vi bam theo delete_sweep.
    orphan_interval = float(settings.orphan_sweep_interval_seconds)
    log.info("delete_sweeper.loop_start", interval=interval, orphan_interval=orphan_interval)
    last_orphan = 0.0
    while True:
        try:
            now = time.monotonic()
            if now - last_orphan >= orphan_interval:
                last_orphan = now
                await orphan_sweep_once()
            await delete_sweep_once()
        except Exception as exc:  # noqa: BLE001
            log.error("delete_sweeper.error", err=str(exc))
        await asyncio.sleep(interval)

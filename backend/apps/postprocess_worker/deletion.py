"""Xoa recording (async, 3 pha) + retention + delete/orphan sweeper.

Tach khoi jobs.py: viec xoa co rieng ho do progress (RecordingFile state),
tinh toan TelegramObject, va hai vong sweeper tu chua lanh. Khong lien quan
gi den finalize ca.
"""
from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import exists, func, select, update

from apps.worker.queue import finalize_queue
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target, TelegramObject, UserTarget
from packages.db.session import session_scope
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


async def delete_recording_objects(recording_id: UUID | str) -> None:
    rec_uuid = UUID(str(recording_id)) if isinstance(recording_id, str) else recording_id
    try:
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

            prefix = storage_key.rsplit("/", 1)[0] if rec_format == "hls" and "/" in storage_key else None
            tg_objects: list[tuple[UUID, str]] = []
            if prefix and rec_format == "hls":
                stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                    TelegramObject.storage_key.like(f"{prefix}/%"),
                    TelegramObject.state != "deleted",
                )
                res_tg = await session.execute(stmt_tg)
                tg_objects = list(res_tg.all())
                if thumbnail_key and not any(k == thumbnail_key for _, k in tg_objects):
                    stmt_thumb = select(TelegramObject.id, TelegramObject.storage_key).where(
                        TelegramObject.storage_key == thumbnail_key,
                        TelegramObject.state != "deleted",
                    )
                    res_thumb = await session.execute(stmt_thumb)
                    tg_objects.extend(list(res_thumb.all()))
            else:
                stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                    TelegramObject.storage_key.in_([k for k in (storage_key, thumbnail_key) if k]),
                    TelegramObject.state != "deleted",
                )
                res_tg = await session.execute(stmt_tg)
                tg_objects = list(res_tg.all())

            target_ids: list[UUID] = [row[0] for row in tg_objects]
            if target_ids:
                total_objects = len(target_ids)
            else:
                keys_to_delete = [k for k in (storage_key, thumbnail_key) if k]
                total_objects = len(keys_to_delete) if keys_to_delete else 1

            row.delete_progress_total = total_objects
            row.delete_progress_done = 0
            row.delete_error = None
            session.add(row)

        # Step 2: Delete objects without holding DB session
        settings = get_settings()
        storage = get_storage(settings)

        done_count = 0
        failed_count = 0
        last_written_done = 0
        first_error: str | None = None

        if rec_format == "hls":
            delete_task = asyncio.create_task(storage.delete(storage_key))
            try:
                if target_ids:
                    while not delete_task.done():
                        done_set, _ = await asyncio.wait({delete_task}, timeout=DELETE_PROGRESS_MIN_INTERVAL)
                        if done_set:
                            break
                        # Xoa hang nghin object qua Telegram co the vuot qua
                        # nguong stale cua key queue: bao cao hoat dong moi vong.
                        finalize_queue.touch("delete_recording", str(rec_uuid))
                        async with session_scope() as session:
                            # Dem theo prefix trong MOT query: toan bo object cua
                            # ban ghi (segment + manifest + thumbnail) nam cung
                            # thu muc {prefix}/% va chi muc unique tren
                            # storage_key phuc vu truc tiep LIKE tien to.
                            # Truoc day la ceil(n/500) query IN() moi 2s trong
                            # suot luc xoa mot ban ghi 1800 segment. Bien kien:
                            # target_ids khong rong thi prefix khong rong (Step 1
                            # chi chon tg_objects khi prefix ton tai).
                            stmt_cnt = select(func.count(TelegramObject.id)).where(
                                TelegramObject.storage_key.like(f"{prefix}/%"),
                                TelegramObject.state == "deleted",
                            )
                            done_count = (await session.execute(stmt_cnt)).scalar() or 0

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
            keys_to_delete = [k for k in (storage_key, thumbnail_key) if k]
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
            if failed_count == 0 and first_error is None:
                await delete_r2_objects_best_effort(settings, thumbnail_key, storyboard_key)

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
        await session.execute(
            update(RecordingFile)
            .where(RecordingFile.id.in_(ids))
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

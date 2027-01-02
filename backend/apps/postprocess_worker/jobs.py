"""Worker loop consumer + compatibility facade.

Tu 1.500 dong, jobs.py da duoc tach thanh cac module theo trach nhiem:
- media.py       : subprocess ffmpeg/ffprobe co timeout (dung chung)
- thumbnail.py   : render WebP/JPG
- progress.py    : luu tien do session + touch lease
- finalize.py    : finalize_session + claim/lease + scratch sweeper
- deletion.py    : xoa recording 3 pha + retention + sweeper
- maintenance.py : SQLite WAL checkpoint + backup
- reconcile.py   : tu chua lanh upload Telegram hong

Module nay chi con giu vong lap tieu thu hang doi (postprocess_loop) va
re-export lai cac ten cu de giu tuong thich voi cac diem import da co
(phan lon la test suite). Re-export dung phep gan truc tiep thay vi
``import ... as`` de isort/ruff --fix khong the tu y xoa.
"""
from __future__ import annotations

import asyncio

from apps.postprocess_worker import (
    botapi_gc,
    deletion,
    finalize,
    low_rendition,
    maintenance,
    progress,
    r2_mirror,
    reconcile,
    storage_hygiene,
    thumbnail,
    window_finalize,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings

# --- deletion ---
delete_recording_objects = deletion.delete_recording_objects
delete_recordings_batch = deletion.delete_recordings_batch
delete_sweeper_loop = deletion.delete_sweeper_loop
drain_deleting_recordings_once = deletion.drain_deleting_recordings_once
orphan_sweep_once = deletion.orphan_sweep_once
retention_loop = deletion.retention_loop
signal_delete_worker = deletion.signal_delete_worker

# --- finalize ---
finalize_session = finalize.finalize_session
scratch_sweeper_loop = finalize.scratch_sweeper_loop
_close_playlist = finalize.close_playlist
_hls_segments = finalize.hls_segments

# --- maintenance ---
sqlite_backup_loop = maintenance.sqlite_backup_loop
sqlite_maintenance_loop = maintenance.sqlite_maintenance_loop

# --- progress ---
_update_progress = progress.update_progress

# --- reconcile ---
telegram_reconcile_loop = reconcile.telegram_reconcile_loop
sweep_finalize_retries_once = reconcile.sweep_finalize_retries_once

# --- low ABR rendition ---
low_rendition_loop = low_rendition.low_rendition_loop

# --- r2 segment mirror / backfill ---
r2_mirror_loop = r2_mirror.r2_mirror_loop
mirror_pending_segments_once = r2_mirror.mirror_pending_segments_once
mark_recording_for_r2_backfill = r2_mirror.mark_recording_for_r2_backfill
drain_r2_mirror = r2_mirror.drain_r2_mirror

# --- storage hygiene (volume monitor + file_path_cache backfill) ---
storage_hygiene_loop = storage_hygiene.storage_hygiene_loop
volume_usage_once = storage_hygiene.volume_usage_once
backfill_file_path_cache_once = storage_hygiene.backfill_file_path_cache_once

# --- botapi GC ---
botapi_gc_loop = botapi_gc.botapi_gc_loop

# --- thumbnail ---
_make_thumbnail = thumbnail.make_thumbnail
_thumb_encode_args = thumbnail.thumb_encode_args

# --- window finalize ---
finalize_user_window = window_finalize.finalize_user_window
window_finalize_sweeper_loop = window_finalize.window_finalize_sweeper_loop

log = get_logger("postprocess")


async def postprocess_loop(queue: asyncio.Queue[tuple[str, str] | str] | None = None) -> None:
    if queue is None:
        from apps.worker.queue import finalize_queue

        queue = finalize_queue
    settings = get_settings()

    async def worker() -> None:
        while True:
            job = await queue.get()
            if isinstance(job, tuple) and len(job) == 2:
                kind, item_id = str(job[0]), str(job[1])
            else:
                kind, item_id = "finalize", str(job)
            # Queued -> running: chi job dang chay moi tinh stale-key expiry;
            # job cho trong hang doi khong bao gio bi enqueue ban sao.
            if hasattr(queue, "mark_running"):
                queue.mark_running(kind, item_id)

            try:
                if kind == "finalize":
                    await finalize_session(item_id)
                elif kind == "delete_recording":
                    await delete_recording_objects(item_id)
                elif kind == "finalize_window":
                    await finalize_user_window(item_id)
                else:
                    log.warning("postprocess.unknown_job_kind", kind=kind, item_id=item_id)
            except asyncio.CancelledError:
                # Shutdown/deploy: finalize tu nha lease + persist
                # next_retry_at truoc khi re-raise, sweeper se dua lai vao
                # hang doi; ack o finally khong lam mat viec.
                log.warning("postprocess.worker_cancelled", kind=kind, item_id=item_id)
                raise
            except Exception as exc:  # noqa: BLE001
                log.error("postprocess.worker_error", kind=kind, item_id=item_id, err=str(exc))
            finally:
                if hasattr(queue, "ack"):
                    queue.ack(kind, item_id)
                queue.task_done()

    log.info("postprocess.loop_start")
    await asyncio.gather(*(worker() for _ in range(max(1, settings.postprocess_concurrency))))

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
    maintenance,
    media,
    progress,
    reconcile,
    thumbnail,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings

# --- deletion ---
DELETE_PROGRESS_MIN_DELTA = deletion.DELETE_PROGRESS_MIN_DELTA
DELETE_PROGRESS_MIN_INTERVAL = deletion.DELETE_PROGRESS_MIN_INTERVAL
DELETE_SWEEP_INTERVAL_SECONDS = deletion.DELETE_SWEEP_INTERVAL_SECONDS
delete_recording_objects = deletion.delete_recording_objects
delete_sweep_once = deletion.delete_sweep_once
delete_sweeper_loop = deletion.delete_sweeper_loop
orphan_sweep_once = deletion.orphan_sweep_once
retention_cleanup = deletion.retention_cleanup
retention_loop = deletion.retention_loop

# --- finalize ---
close_playlist = finalize.close_playlist
claim_finalize = finalize.claim_finalize
finalize_session = finalize.finalize_session
hls_segments = finalize.hls_segments
playlist_segments = finalize.playlist_segments
release_finalize_lease = finalize.release_finalize_lease
schedule_finalize_retry = finalize.schedule_finalize_retry
scratch_sweeper_loop = finalize.scratch_sweeper_loop
storage_upload_complete = finalize.storage_upload_complete
uploaded_objects = finalize.uploaded_objects
write_concat_file = finalize.write_concat_file
# Ten cu (underscore) da co trong cac test va import ben ngoai:
_close_playlist = close_playlist
_hls_segments = hls_segments
_playlist_segments = playlist_segments
_claim_finalize = claim_finalize
_release_finalize_lease = release_finalize_lease
_schedule_finalize_retry = schedule_finalize_retry

# --- maintenance ---
SQLITE_BACKUP_INTERVAL_SECONDS = maintenance.SQLITE_BACKUP_INTERVAL_SECONDS
_sqlite_path_from_url = maintenance.sqlite_path_from_url
_vacuum_into_sync = maintenance._vacuum_into_sync
_run_one_backup = maintenance._run_one_backup
sqlite_backup_loop = maintenance.sqlite_backup_loop
sqlite_maintenance_loop = maintenance.sqlite_maintenance_loop

# --- media ---
_run = media.run
_ffprobe = media.ffprobe
_kill_proc = media.kill_proc

# --- progress ---
_progress_stride = progress.PROGRESS_SEGMENT_STRIDE
_progress_interval = progress.PROGRESS_MIN_INTERVAL_SECONDS
_fail = progress.fail_session
_update_progress = progress.update_progress
PROGRESS_SEGMENT_STRIDE = progress.PROGRESS_SEGMENT_STRIDE
PROGRESS_MIN_INTERVAL_SECONDS = progress.PROGRESS_MIN_INTERVAL_SECONDS

# --- reconcile ---
telegram_reconcile_loop = reconcile.telegram_reconcile_loop

# --- botapi GC ---
botapi_gc_once = botapi_gc.botapi_gc_once
botapi_gc_loop = botapi_gc.botapi_gc_loop

# --- thumbnail ---
_THUMB_MIME = thumbnail._THUMB_MIME
_make_thumbnail = thumbnail.make_thumbnail
_thumb_encode_args = thumbnail.thumb_encode_args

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

            try:
                if kind == "finalize":
                    await finalize_session(item_id)
                elif kind == "delete_recording":
                    await delete_recording_objects(item_id)
                else:
                    log.warning("postprocess.unknown_job_kind", kind=kind, item_id=item_id)
            except Exception as exc:  # noqa: BLE001
                log.error("postprocess.worker_error", kind=kind, item_id=item_id, err=str(exc))
            finally:
                if hasattr(queue, "ack"):
                    queue.ack(kind, item_id)
                queue.task_done()

    log.info("postprocess.loop_start")
    await asyncio.gather(*(worker() for _ in range(max(1, settings.postprocess_concurrency))))

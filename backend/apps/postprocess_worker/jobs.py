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
re-export lai cac ten cu de giu tuong thich voi cac diem import da co.
"""
from __future__ import annotations

import asyncio

# Re-exports cho tuong thich: cac module cu va test import tu jobs.
from apps.postprocess_worker.deletion import (  # noqa: F401
    DELETE_PROGRESS_MIN_DELTA,
    DELETE_PROGRESS_MIN_INTERVAL,
    DELETE_SWEEP_INTERVAL_SECONDS,
    delete_recording_objects,
    delete_sweep_once,
    delete_sweeper_loop,
    orphan_sweep_once,
    retention_cleanup,
    retention_loop,
)
from apps.postprocess_worker.finalize import (  # noqa: F401
    close_playlist as _close_playlist,
)
from apps.postprocess_worker.finalize import (
    finalize_session,
)
from apps.postprocess_worker.maintenance import (  # noqa: F401
    SQLITE_BACKUP_INTERVAL_SECONDS,
    _run_one_backup,
    _vacuum_into_sync,
    sqlite_backup_loop,
    sqlite_maintenance_loop,
)
from apps.postprocess_worker.media import (  # noqa: F401
    ffprobe as _ffprobe,
)
from apps.postprocess_worker.progress import (  # noqa: F401
    PROGRESS_MIN_INTERVAL_SECONDS as _PROGRESS_MIN_INTERVAL_SECONDS,
)
from apps.postprocess_worker.reconcile import telegram_reconcile_loop  # noqa: F401
from apps.postprocess_worker.thumbnail import (  # noqa: F401
    _THUMB_MIME,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings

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

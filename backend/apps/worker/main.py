"""Unified worker entrypoint: runs poller, recorder, postprocess and retention loops concurrently in a single event loop with auto-restart supervisor isolation."""
from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable

from apps.poller.main import run as poller_run
from apps.postprocess_worker.jobs import (
    botapi_gc_loop,
    delete_sweeper_loop,
    postprocess_loop,
    retention_loop,
    scratch_sweeper_loop,
    sqlite_backup_loop,
    sqlite_maintenance_loop,
    telegram_reconcile_loop,
)
from apps.recorder_worker.main import run as recorder_run
from apps.worker.queue import finalize_queue
from packages.core.logging import configure_logging, get_logger

log = get_logger("worker")


async def _supervised_loop(name: str, loop_fn: Callable[[], Awaitable[None]]) -> None:
    """Supervise a worker loop: log & auto-restart on unexpected crashes so one failing task does not bring down the entire process."""
    while True:
        try:
            log.info("worker.loop_starting", name=name)
            await loop_fn()
        except asyncio.CancelledError:
            log.info("worker.loop_cancelled", name=name)
            raise
        except Exception as exc:  # noqa: BLE001
            log.error("worker.loop_crashed", name=name, err=str(exc))
            await asyncio.sleep(5)


async def main() -> None:
    configure_logging()
    log.info("worker.start_unified")
    from packages.db.session import ensure_schema_compatibility

    # Do not start background jobs against a schema we failed to verify. The
    # API has the same fail-closed startup guard; the deploy migration runs
    # before either service is started.
    await ensure_schema_compatibility()
    try:
        await asyncio.gather(
            _supervised_loop("poller", poller_run),
            _supervised_loop("recorder", recorder_run),
            _supervised_loop("postprocess", lambda: postprocess_loop(finalize_queue)),
            _supervised_loop("delete_sweeper", delete_sweeper_loop),
            _supervised_loop("retention", retention_loop),
            _supervised_loop("scratch_sweeper", scratch_sweeper_loop),
            _supervised_loop("telegram_reconcile", telegram_reconcile_loop),
            _supervised_loop("sqlite_backup", sqlite_backup_loop),
            _supervised_loop("sqlite_maintenance", sqlite_maintenance_loop),
            _supervised_loop("botapi_gc", botapi_gc_loop),
        )
    except asyncio.CancelledError:
        log.info("worker.shutdown_requested")
    finally:
        log.info("worker.stopped")


if __name__ == "__main__":
    asyncio.run(main())

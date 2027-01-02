"""Unified worker entrypoint: runs poller, recorder, postprocess and retention loops concurrently in a single event loop with auto-restart supervisor isolation."""
from __future__ import annotations

import asyncio
import gc
import json
import os
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

from apps.poller.main import run as poller_run
from apps.postprocess_worker.jobs import (
    botapi_gc_loop,
    delete_sweeper_loop,
    low_rendition_loop,
    postprocess_loop,
    r2_mirror_loop,
    retention_loop,
    scratch_sweeper_loop,
    sqlite_backup_loop,
    sqlite_maintenance_loop,
    storage_hygiene_loop,
    telegram_reconcile_loop,
    window_finalize_sweeper_loop,
)
from apps.recorder_worker.main import run as recorder_run
from apps.worker.plan_expiry import plan_expiry_sweeper_loop
from apps.worker.queue import finalize_queue
from apps.worker.smol_autowake import smol_autowake_loop
from packages.core.alerts import (
    check_operational_alerts,
    record_error,
    sweep_stale_worker_nodes,
)
from packages.core.logging import configure_logging, get_logger
from packages.core.metrics import worker_heartbeat_timestamp
from packages.core.settings import get_settings
from packages.core.signals import run_with_graceful_shutdown

log = get_logger("worker")
_LOOP_CRASHES: dict[str, int] = {}


def write_worker_heartbeat(
    heartbeat_path: str,
    loop_crashes: dict[str, int] | None = None,
) -> None:
    """Atomically write worker heartbeat JSON so container probes detect hung event loops."""
    now = time.time()
    path = Path(heartbeat_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    payload = json.dumps({"ts": now, "pid": os.getpid(), "crashes": loop_crashes or {}})
    tmp.write_text(payload, encoding="utf-8")
    os.replace(tmp, path)
    worker_heartbeat_timestamp.set(now)


_HEARTBEAT_INTERVAL_SECONDS = 15.0
# Alerts + stale-node sweep are maintenance checks, not hot-path detection:
# run them every 4 heartbeats (~60s) instead of every 2 (~30s), while tick 1
# still checks immediately on boot. Heartbeat freshness stays at 15s.
_ALERT_CHECK_EVERY_TICKS = 4


async def _heartbeat_and_alerts_loop() -> None:
    settings = get_settings()
    hb_path = str(getattr(settings, "worker_heartbeat_path", "/data/tmp/.worker_heartbeat"))
    tick = 0
    while True:
        try:
            await asyncio.to_thread(write_worker_heartbeat, hb_path, dict(_LOOP_CRASHES))
        except Exception as exc:  # noqa: BLE001
            log.warning("worker.heartbeat_write_failed", err=str(exc))
        tick += 1
        if (tick - 1) % _ALERT_CHECK_EVERY_TICKS == 0:
            try:
                await check_operational_alerts(settings, loop_crashes=_LOOP_CRASHES)
            except Exception as exc:  # noqa: BLE001
                log.warning("worker.alert_check_failed", err=str(exc))
            try:
                swept = await sweep_stale_worker_nodes(settings)
                if swept:
                    log.warning("worker.stale_nodes_marked_offline", count=swept)
            except Exception as exc:  # noqa: BLE001
                log.warning("worker.stale_node_sweep_failed", err=str(exc))
        await asyncio.sleep(_HEARTBEAT_INTERVAL_SECONDS)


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
            _LOOP_CRASHES[name] = _LOOP_CRASHES.get(name, 0) + 1
            record_error(f"worker.{name}", exc)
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
    _LOOP_CRASHES.clear()
    settings = get_settings()
    if settings.env == "production":
        gc.collect()
        gc.freeze()
    try:
        await asyncio.gather(
            _supervised_loop("poller", poller_run),
            _supervised_loop("recorder", recorder_run),
            _supervised_loop("postprocess", lambda: postprocess_loop(finalize_queue)),
            _supervised_loop("window_finalize_sweeper", window_finalize_sweeper_loop),
            _supervised_loop("delete_sweeper", delete_sweeper_loop),
            _supervised_loop("retention", retention_loop),
            _supervised_loop("scratch_sweeper", scratch_sweeper_loop),
            _supervised_loop("telegram_reconcile", telegram_reconcile_loop),
            _supervised_loop("r2_mirror", r2_mirror_loop),
            _supervised_loop("low_rendition", low_rendition_loop),
            _supervised_loop("storage_hygiene", storage_hygiene_loop),
            _supervised_loop("sqlite_backup", sqlite_backup_loop),
            _supervised_loop("sqlite_maintenance", sqlite_maintenance_loop),
            _supervised_loop("botapi_gc", botapi_gc_loop),
            _supervised_loop("plan_expiry", plan_expiry_sweeper_loop),
            _supervised_loop("smol_autowake", smol_autowake_loop),
            _supervised_loop("heartbeat_alerts", _heartbeat_and_alerts_loop),
        )
    except asyncio.CancelledError:
        log.info("worker.shutdown_requested")
        raise
    finally:
        try:
            hb_path = Path(getattr(settings, "worker_heartbeat_path", "/data/tmp/.worker_heartbeat"))
            if hb_path.exists():
                hb_path.unlink()
        except OSError:
            pass
        try:
            if (settings.storage_backend or "").strip().lower() == "telegram":
                from packages.storage import get_storage

                store = get_storage(settings)
                close = getattr(getattr(store, "client", None), "close", None)
                if close is not None:
                    await close()
        except Exception as exc:  # noqa: BLE001
            log.warning("worker.storage_close_failed", err=str(exc))
        try:
            from packages.storage.r2_offload import close_shared_r2_http_client

            await close_shared_r2_http_client()
        except Exception as exc:  # noqa: BLE001
            log.warning("worker.r2_close_failed", err=str(exc))
        try:
            from apps.recorder_worker.transmuxer import shutdown_daemon

            await shutdown_daemon()
        except Exception as exc:  # noqa: BLE001
            log.warning("worker.transmuxer_shutdown_failed", err=str(exc))
        log.info("worker.stopped")


def _run_event_loop() -> None:
    """Use uvloop on Linux containers (already installed via uvicorn[standard]) for 2-4x lower I/O overhead."""
    try:
        import uvloop  # type: ignore[import-not-found]
    except ImportError:
        asyncio.run(run_with_graceful_shutdown(main))
    else:
        uvloop.run(run_with_graceful_shutdown(main))


if __name__ == "__main__":
    _run_event_loop()

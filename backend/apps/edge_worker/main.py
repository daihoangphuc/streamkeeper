"""Distributed Edge Worker Daemon entrypoint & compatibility facade."""
from __future__ import annotations

import asyncio
import signal

from apps.edge_worker.config import (
    _FLOOD_DEFAULT_PAUSE_SECONDS,
    _FLOOD_MAX_RESPECT_SECONDS,
    _MAX_FAILED_SPAWNS,
    _RETAINED_MAX_AGE_SECONDS,
    _SEG_RE,
    CLAIM_POLL_INTERVAL,
    EDGE_HLS_SEGMENT_SECONDS,
    ENABLE_DISTRIBUTED_EXPORT,
    HEARTBEAT_INTERVAL,
    MASTER_API_URL,
    MAX_CONCURRENT_SLOTS,
    NODE_NAME,
    NODE_REGION,
    RESOLVER_URL,
    SCRATCH_DIR,
    WORKER_AUTH_TOKEN,
)
from apps.edge_worker.node import EdgeWorkerNode
from apps.edge_worker.retained import (
    _flush_retained_dir,
    _load_retained_marker,
    _post_segment,
    _write_retained_marker,
)
from apps.edge_worker.tiktok_resolver import (
    extract_candidates_from_stream_url_data as _extract_candidates_from_stream_url_data,
)
from apps.edge_worker.tiktok_resolver import (
    resolve_tiktok_direct as _resolve_tiktok_direct,
)

__all__ = [
    "CLAIM_POLL_INTERVAL",
    "EDGE_HLS_SEGMENT_SECONDS",
    "ENABLE_DISTRIBUTED_EXPORT",
    "EdgeWorkerNode",
    "HEARTBEAT_INTERVAL",
    "MASTER_API_URL",
    "MAX_CONCURRENT_SLOTS",
    "NODE_NAME",
    "NODE_REGION",
    "RESOLVER_URL",
    "SCRATCH_DIR",
    "WORKER_AUTH_TOKEN",
    "_FLOOD_DEFAULT_PAUSE_SECONDS",
    "_FLOOD_MAX_RESPECT_SECONDS",
    "_MAX_FAILED_SPAWNS",
    "_RETAINED_MAX_AGE_SECONDS",
    "_SEG_RE",
    "_extract_candidates_from_stream_url_data",
    "_flush_retained_dir",
    "_load_retained_marker",
    "_post_segment",
    "_resolve_tiktok_direct",
    "_write_retained_marker",
    "main",
]


def main() -> None:
    worker = EdgeWorkerNode()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    run_task: asyncio.Task[None] | None = None

    def _stop() -> None:
        worker.is_running = False
        if run_task and not run_task.done():
            run_task.cancel()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _stop)
        except NotImplementedError:
            pass

    try:
        run_task = loop.create_task(worker.run())
        loop.run_until_complete(run_task)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        loop.close()


if __name__ == "__main__":
    main()

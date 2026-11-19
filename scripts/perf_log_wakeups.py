"""Measure log-stream wakeups/sec and publish->detection latency (proxy metric).

Usage:
  PERF_PYTHONPATH=<backend path> python scripts/perf_log_wakeups.py <label>
"""
from __future__ import annotations

import asyncio
import json
import os
import statistics
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, os.environ["PERF_PYTHONPATH"])
from packages.core.log_hub import LogHub  # noqa: E402

LABEL = sys.argv[1]
WINDOW = 5.0
RATE = 20.0  # publishes/second in the "loaded" scenario
REPEATS = 3
EVENT_DRIVEN = hasattr(LogHub, "subscribe")


def publish_loop(hub: LogHub, stop: threading.Event) -> None:
    i = 0
    while not stop.is_set():
        hub.publish(ts="t", level="INFO", event=f"e{i}", fields={})
        i += 1
        time.sleep(1 / RATE)


async def measure(hub: LogHub, loaded: bool) -> dict:
    cursor = hub.current_seq()
    wakeups = 0
    latencies: list[float] = []
    stop = threading.Event()
    publisher = None
    if loaded:
        publisher = threading.Thread(target=publish_loop, args=(hub, stop), daemon=True)
        publisher.start()
    t0 = time.perf_counter()
    if EVENT_DRIVEN:
        waiter = hub.subscribe()
        published_at = {"t": t0}
        while time.perf_counter() - t0 < WINDOW:
            try:
                await asyncio.wait_for(waiter.event.wait(), timeout=0.5)
                waiter.event.clear()
                wakeups += 1
                batch = hub.since(cursor, 100)
                if batch:
                    cursor = batch[-1].seq
                    latencies.append((time.perf_counter() - t0) * 1000)
            except TimeoutError:
                pass
        hub.unsubscribe(waiter)
    else:
        while time.perf_counter() - t0 < WINDOW:
            await asyncio.sleep(0.4)  # exact primitive from system.py:640 @ b91afff
            wakeups += 1
            batch = hub.since(cursor, 100)
            if batch:
                cursor = batch[-1].seq
                latencies.append((time.perf_counter() - t0) * 1000)
    elapsed = time.perf_counter() - t0
    if publisher:
        stop.set()
        publisher.join(timeout=1)
    return {
        "wakeups_per_s": round(wakeups / elapsed, 2),
        "detections": len(latencies),
        "first_detection_ms": round(latencies[0], 2) if latencies else None,
    }


async def main() -> None:
    results = {"label": LABEL, "event_driven": EVENT_DRIVEN, "window_s": WINDOW, "rate": RATE, "runs": []}
    for _ in range(REPEATS):
        idle = await measure(LogHub(), loaded=False)
        loaded = await measure(LogHub(), loaded=True)
        results["runs"].append({"idle": idle, "loaded": loaded})
        await asyncio.sleep(0.05)
    for scenario in ("idle", "loaded"):
        vals = [r[scenario]["wakeups_per_s"] for r in results["runs"]]
        results[f"{scenario}_wakeups_median"] = round(statistics.median(vals), 2)
    print(json.dumps(results, indent=2))
    Path(os.environ["PERF_OUT"]).write_text(json.dumps(results, indent=2), encoding="utf-8")


asyncio.run(main())

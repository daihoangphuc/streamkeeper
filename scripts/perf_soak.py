"""Soak test: simulate a worker with N concurrent fake recording sessions.

Samples RSS / handles / asyncio task count every 30s for >10 minutes.
Usage (PowerShell):
  $env:PERF_SOAK_OUT="C:/.../soak.jsonl"; $env:PERF_SOAK_SESSIONS="50"
  $env:PERF_SOAK_SECONDS="680"; $env:PERF_PYTHONPATH="D:/Tools/streamkeeper/backend"
  & backend\\.venv\\Scripts\\python.exe scripts/perf_soak.py
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, os.environ.get("PERF_PYTHONPATH") or str(ROOT / "backend"))

os.environ.setdefault("ENV", "development")
os.environ.setdefault("SECRET_KEY", "perf-soak-only-key")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///:memory:")
os.environ.setdefault("STORAGE_BACKEND", "local")

import psutil  # noqa: E402

from apps.recorder_worker import main as recorder  # noqa: E402
from apps.recorder_worker import supervisor  # noqa: E402

OUT = Path(os.environ["PERF_SOAK_OUT"])
SESSIONS = int(os.environ.get("PERF_SOAK_SESSIONS", "50"))
DURATION = float(os.environ.get("PERF_SOAK_SECONDS", "680"))
SAMPLE_EVERY = 30.0
BASE = Path(tempfile.mkdtemp(prefix="sk-soak-"))
proc = psutil.Process()


async def fake_session(index: int, stop: asyncio.Event, stats: dict) -> None:
    """Mimic the recorder's per-session FS scan + uploaded set + stop checks."""
    sdir = BASE / f"session-{index}"
    sdir.mkdir()
    cache: dict = {}
    uploaded: set[str] = set()
    tick = 0
    while not stop.is_set():
        # Produce one finished segment roughly every 2 ticks (ffmpeg rename).
        if tick % 2 == 0 and len(uploaded) < 200:
            name = f"seg_{len(uploaded):05d}.ts"
            (sdir / name).write_bytes(b"x" * 512)
        names = supervisor.segment_names_cached(str(sdir), cache)
        for name in names:
            if name not in uploaded:
                uploaded.add(name)
        stats["uploaded"] += 1
        tick += 1
        await asyncio.sleep(0.05)
    # cleanup like a finished session
    recorder._stop_flags.discard(index)


async def sample_loop(stop: asyncio.Event, start: float, stats: dict) -> None:
    with OUT.open("w", encoding="utf-8") as fh:
        while not stop.is_set():
            elapsed = time.monotonic() - start
            row = {
                "elapsed_s": round(elapsed, 1),
                "rss_mb": round(proc.memory_info().rss / 1024 / 1024, 2),
                "handles": proc.num_handles() if hasattr(proc, "num_handles") else proc.num_fds(),
                "tasks": len(asyncio.all_tasks()),
                "stop_flags": len(recorder._stop_flags),
                "uploaded_ticks": stats["uploaded"],
            }
            fh.write(json.dumps(row) + "\n")
            fh.flush()
            if elapsed >= DURATION:
                break
            await asyncio.sleep(SAMPLE_EVERY)


async def main() -> None:
    start = time.monotonic()
    stop = asyncio.Event()
    stats = {"uploaded": 0}
    tasks = [asyncio.create_task(fake_session(i, stop, stats)) for i in range(SESSIONS)]
    # Seed some stop flags to verify they are bounded and released.
    for i in range(0, SESSIONS, 5):
        recorder._stop_flags.add(i)
    sampler = asyncio.create_task(sample_loop(stop, start, stats))
    try:
        await asyncio.sleep(DURATION)
    finally:
        stop.set()
        await asyncio.gather(*tasks, return_exceptions=True)
        await sampler
    print(f"soak done: sessions={SESSIONS} seconds={DURATION} out={OUT}")


asyncio.run(main())

"""Finalize -> hash -> upload simulation against a local fake Telegram API.

Usage:
  PERF_PYTHONPATH=<backend> PERF_OUT=<json> python scripts/perf_upload_bench.py
"""
from __future__ import annotations

import asyncio
import builtins
import json
import os
import statistics
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, os.environ["PERF_PYTHONPATH"])
TMP = Path(tempfile.mkdtemp(prefix="sk-upload-bench-"))
DB = TMP / "bench.db"
os.environ["ENV"] = "development"
os.environ["SECRET_KEY"] = "perf-upload-only-key"
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{DB.as_posix()}"
os.environ["STORAGE_BACKEND"] = "telegram"
os.environ["TELEGRAM_BOT_TOKEN"] = "123:fake"
os.environ["TELEGRAM_CHAT_ID"] = "-100"
os.environ["TELEGRAM_API_BASE"] = "http://127.0.0.1:8901"
os.environ["RATE_LIMIT_API_REQUESTS_PER_MINUTE"] = "1000000"

import psutil  # noqa: E402
from sqlalchemy import event  # noqa: E402

from apps.bootstrap import bootstrap_sqlite  # noqa: E402
from packages.db.session import engine  # noqa: E402
from packages.storage.telegram import TelegramStorage  # noqa: E402

MB = 1024 * 1024
SIZE_MB = int(os.environ.get("PERF_UPLOAD_MB", "512"))
FILE = TMP / "recording.mp4"

sql = {"select": 0, "write": 0}
@event.listens_for(engine.sync_engine, "before_cursor_execute")
def _count(_c, _cur, statement, _p, _ctx, _many):
    key = "write" if statement.lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE")) else "select"
    sql[key] += 1

reads = {"calls": 0, "bytes": 0}
_real_open = builtins.open

class _CountingFile:
    def __init__(self, fh):
        self._fh = fh

    def read(self, *args, **kwargs):
        result = self._fh.read(*args, **kwargs)
        reads["calls"] += 1
        reads["bytes"] += len(result)
        return result

    def __getattr__(self, name):
        return getattr(self._fh, name)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return self._fh.__exit__(*args)


def _open(path, mode="r", *args, **kwargs):
    fh = _real_open(path, mode, *args, **kwargs)
    if "r" in mode and "b" in mode:
        return _CountingFile(fh)
    return fh


async def main() -> None:
    await bootstrap_sqlite()
    with _real_open(FILE, "wb") as fh:
        block = b"x" * MB
        for _ in range(SIZE_MB):
            fh.write(block)
    file_size = FILE.stat().st_size

    proc = psutil.Process()
    peak = {"rss": proc.memory_info().rss}
    stop = threading.Event()

    def sample_rss():
        while not stop.is_set():
            peak["rss"] = max(peak["rss"], proc.memory_info().rss)
            time.sleep(0.01)

    sampler = threading.Thread(target=sample_rss, daemon=True)
    sampler.start()
    builtins.open = _open
    t0 = time.perf_counter()
    try:
        storage = TelegramStorage(__import__("packages.core.settings", fromlist=["get_settings"]).get_settings())
        key = os.environ.get("PERF_UPLOAD_KEY", "perf/recording.mp4")
        ctype = "video/mp2t" if key.endswith(".ts") else "video/mp4"
        result = await storage.upload_file(str(FILE), key, ctype)
    finally:
        builtins.open = _real_open
        elapsed = time.perf_counter() - t0
        stop.set()
        sampler.join(timeout=1)

    report = {
        "size_mb": SIZE_MB,
        "file_bytes": file_size,
        "seconds": round(elapsed, 3),
        "throughput_mb_s": round(file_size / MB / elapsed, 2),
        "peak_rss_mb": round(peak["rss"] / MB, 1),
        "rss_over_file_x": round(peak["rss"] / file_size, 4),
        "file_read_calls": reads["calls"],
        "file_read_bytes": reads["bytes"],
        "sql_select": sql["select"],
        "sql_write": sql["write"],
        "result": result.size_bytes,
    }
    print(json.dumps(report, indent=2))
    Path(os.environ["PERF_OUT"]).write_text(json.dumps(report, indent=2), encoding="utf-8")


asyncio.run(main())

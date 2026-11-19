"""Run the FastAPI app locally with runtime-only perf instrumentation.

The instrumentation is added at runtime (not in application source), so the
exact same harness measures the code before and after every optimization.

Usage (PowerShell):
  $env:PERF_PORT="9123"; $env:PERF_DB=".../perf.db"
  $env:PERF_PYTHONPATH="D:/Tools/streamkeeper/backend"   # or baseline worktree
  & backend\\.venv\\Scripts\\python.exe scripts/perf_local_server.py
"""
from __future__ import annotations

import os
import re
import sys
import threading
import tracemalloc
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, os.environ["PERF_PYTHONPATH"] or str(ROOT / "backend"))

os.environ.setdefault("ENV", "development")
os.environ.setdefault("SECRET_KEY", "perf-local-only-key")
os.environ.setdefault("STORAGE_BACKEND", "local")
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{os.environ['PERF_DB'].replace(chr(92), '/')}"
os.environ.setdefault("RATE_LIMIT_API_REQUESTS_PER_MINUTE", "1000000")

from fastapi import FastAPI  # noqa: E402
import uvicorn  # noqa: E402
from sqlalchemy import event  # noqa: E402

from apps.api.main import app  # noqa: E402
from packages.db.session import engine  # noqa: E402

_lock = threading.Lock()
_counts: dict[str, int] = {}
_writes_by_table: dict[str, int] = {}
_fs_calls: dict[str, int] = {}
_trace_peak: list[float] = []

_WRITE_RE = re.compile(r'\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+["\[]?([A-Za-z_]\w*)', re.I)
_FS_RE = re.compile(r'\b(scandir|listdir|disk_usage|stat)\s*\(', re.I)


def _reset() -> None:
    with _lock:
        _counts.clear()
        _counts.update(select=0, write=0, total=0)
        _writes_by_table.clear()
        _fs_calls.clear()


_reset()


@event.listens_for(engine.sync_engine, "before_cursor_execute")
def _count_sql(_conn, _cursor, statement: str, _params, _context, _many) -> None:
    with _lock:
        _counts["total"] += 1
        m = _WRITE_RE.search(statement or "")
        if m:
            _counts["write"] += 1
            table = m.group(1)
            _writes_by_table[table] = _writes_by_table.get(table, 0) + 1
        else:
            _counts["select"] += 1


# Count filesystem scans in the modules that the recorder/export paths use.
def _wrap_fs(module_name: str, fn_name: str) -> None:
    try:
        module = __import__(module_name, fromlist=[fn_name])
    except Exception:
        return
    original = getattr(module, fn_name, None)
    if original is None or getattr(original, "_perf_wrapped", False):
        return

    def wrapper(*args, **kwargs):
        with _lock:
            _fs_calls[f"{module_name}.{fn_name}"] = _fs_calls.get(f"{module_name}.{fn_name}", 0) + 1
        return original(*args, **kwargs)

    wrapper._perf_wrapped = True  # type: ignore[attr-defined]
    setattr(module, fn_name, wrapper)


for _mod, _fn in (
    ("apps.recorder_worker.supervisor", "segment_names"),
    ("apps.recorder_worker.supervisor", "total_segment_count"),
    ("apps.recorder_worker.supervisor", "playlist_segment_names"),
    ("shutil", "disk_usage"),
):
    _wrap_fs(_mod, _fn)


# Runtime-only routes. They are added to the app object in this process only;
# application source (and therefore the API contract) is untouched.
@app.get("/__perf/reset", include_in_schema=False)
def perf_reset() -> dict:
    _reset()
    return {"ok": True}


@app.get("/__perf/snapshot", include_in_schema=False)
def perf_snapshot() -> dict:
    with _lock:
        return {
            **_counts,
            "writes_by_table": dict(_writes_by_table),
            "fs_calls": dict(_fs_calls),
        }


@app.get("/__perf/trace_start", include_in_schema=False)
def perf_trace_start() -> dict:
    if not tracemalloc.is_tracing():
        tracemalloc.start()
    else:
        tracemalloc.reset_peak()
    return {"ok": True}


@app.get("/__perf/trace_stop", include_in_schema=False)
def perf_trace_stop() -> dict:
    if not tracemalloc.is_tracing():
        return {"peak_mb": None}
    _current, peak = tracemalloc.get_traced_memory()
    _trace_peak.append(peak)
    tracemalloc.stop()
    return {"peak_mb": round(peak / 1024 / 1024, 3)}


if __name__ == "__main__":
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=int(os.environ["PERF_PORT"]),
        log_level="warning",
        access_log=False,
    )

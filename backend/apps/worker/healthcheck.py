"""Container healthcheck for the unified worker.

The slim runtime image has no procps (pgrep/ps), so scan /proc directly for the
``python -m apps.worker.main`` process instead of adding a system package.
Ignore our own PID: this module is launched as ``python -m
apps.worker.healthcheck`` and must not match itself.
"""
from __future__ import annotations

import glob
import json
import os
import time
from pathlib import Path

_MARKER = b"apps.worker.main"
_DEFAULT_HEARTBEAT = "/data/tmp/.worker_heartbeat"
_MAX_HEARTBEAT_AGE_SECONDS = 120.0
_STARTUP_GRACE_SECONDS = 90.0


def _pid_uptime_seconds(worker_pid: int | None) -> float | None:
    if worker_pid is None:
        return None
    try:
        proc_ctime = os.stat(f"/proc/{worker_pid}").st_ctime
        return max(0.0, time.time() - proc_ctime)
    except OSError:
        return None


def _heartbeat_is_healthy(
    heartbeat_path: str | None = None,
    worker_pid: int | None = None,
) -> bool:
    path = Path(heartbeat_path or os.environ.get("WORKER_HEARTBEAT_PATH") or _DEFAULT_HEARTBEAT)
    if not path.is_file():
        uptime = _pid_uptime_seconds(worker_pid)
        if uptime is not None and uptime > _STARTUP_GRACE_SECONDS:
            return False
        return True
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
        ts = float(payload.get("ts", 0.0))
        return (time.time() - ts) <= _MAX_HEARTBEAT_AGE_SECONDS
    except (OSError, ValueError, TypeError):
        return False


def main() -> int:
    me = os.getpid()
    worker_pid: int | None = None
    for path in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            pid = int(path.split("/")[2])
            if pid == me:
                continue
            with open(path, "rb") as fh:
                cmdline = fh.read()
        except (OSError, ValueError):
            continue
        if _MARKER in cmdline:
            worker_pid = pid
            break
    if worker_pid is None:
        return 1
    return 0 if _heartbeat_is_healthy(worker_pid=worker_pid) else 1


if __name__ == "__main__":
    raise SystemExit(main())

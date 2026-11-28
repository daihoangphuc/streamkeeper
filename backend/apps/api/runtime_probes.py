"""Shared async-friendly runtime probe helpers for health and system diagnostics."""
from __future__ import annotations

import json
import shutil
import time
from pathlib import Path
from typing import Any


def read_worker_heartbeat_age_sync(hb_path_str: str) -> float | None:
    """Read worker heartbeat JSON and return its age in seconds, or None if unreadable."""
    try:
        hb_file = Path(hb_path_str)
        if not hb_file.exists():
            return None
        hb_data = json.loads(hb_file.read_text(encoding="utf-8"))
        ts = float(hb_data.get("ts", 0.0))
        return round(max(0.0, time.time() - ts), 1)
    except (OSError, ValueError, TypeError):
        return None


def probe_disk_free_gb_sync(scratch_dir: str) -> float | None:
    """Return free GiB on the scratch directory filesystem, or None if unavailable."""
    scratch = Path(scratch_dir)
    probe = scratch if scratch.exists() else scratch.parent
    if not probe.exists():
        return None
    try:
        return round(shutil.disk_usage(probe).free / (1024**3), 2)
    except OSError:
        return None


def get_worker_heartbeat_path(settings: Any) -> str:
    return getattr(settings, "worker_heartbeat_path", "/data/tmp/.worker_heartbeat")

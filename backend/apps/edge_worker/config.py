"""Configuration constants and logging initialization for standalone Edge Worker.

Kept free of `packages.core.settings` and `packages.db` so an edge node runs with
only `MASTER_API_URL` and `WORKER_AUTH_TOKEN` (never requiring SECRET_KEY or DB).
"""
from __future__ import annotations

import os
import socket
import uuid

try:
    import psutil
except ImportError:
    psutil = None  # type: ignore[assignment]

from packages.core.hls import SEGMENT_NAME_RE
from packages.core.logging import configure_logging, get_logger

configure_logging()
log = get_logger("edge_worker")

MASTER_API_URL = os.environ.get("MASTER_API_URL", "http://localhost:9000").rstrip("/")
WORKER_AUTH_TOKEN = os.environ.get("WORKER_AUTH_TOKEN", "").strip()
NODE_NAME = os.environ.get("NODE_NAME") or f"edge-{socket.gethostname()}-{uuid.uuid4().hex[:6]}"
NODE_REGION = os.environ.get("NODE_REGION", "default")


def detect_safe_default_slots() -> int:
    """Calculate safe concurrent slots based on host physical RAM to avoid OOM."""
    if psutil is not None:
        try:
            total_ram_gb = psutil.virtual_memory().total / (1024**3)
            if total_ram_gb < 1.2:
                return 3
            if total_ram_gb < 2.5:
                return 5
            return 8
        except Exception:  # noqa: BLE001
            pass
    return 3


_raw_slots_env = os.environ.get("MAX_CONCURRENT_SLOTS")
MAX_CONCURRENT_SLOTS = (
    int(_raw_slots_env)
    if _raw_slots_env and _raw_slots_env.isdigit()
    else detect_safe_default_slots()
)
SCRATCH_DIR = os.environ.get("SCRATCH_DIR", "/tmp/streamkeeper-edge")
HEARTBEAT_INTERVAL = int(os.environ.get("HEARTBEAT_INTERVAL", "10"))
CLAIM_POLL_INTERVAL = float(os.environ.get("CLAIM_POLL_INTERVAL", "1.5"))


def _edge_hls_segment_seconds() -> int:
    raw = os.environ.get("HLS_SEGMENT_SECONDS", "").strip()
    try:
        val = int(raw)
    except ValueError:
        return 10
    return max(2, min(30, val))


EDGE_HLS_SEGMENT_SECONDS = _edge_hls_segment_seconds()
RESOLVER_URL = os.environ.get("TIKTOK_WORKER_RESOLVER_URL", "").strip()
RESOLVER_KEY = os.environ.get("TIKTOK_WORKER_RESOLVER_KEY", "").strip()
ENABLE_DISTRIBUTED_EXPORT = (
    os.environ.get("ENABLE_DISTRIBUTED_EXPORT", "false").strip().lower()
    in ("1", "true", "yes")
)

FLOOD_MAX_RESPECT_SECONDS = 3600.0
FLOOD_DEFAULT_PAUSE_SECONDS = 300.0
RETAINED_MAX_AGE_SECONDS = 24 * 3600.0
MAX_FAILED_SPAWNS = 6

# Kept under `_SEG_RE` for callers/tests inspecting segment filename matching.
_SEG_RE = SEGMENT_NAME_RE

_FLOOD_MAX_RESPECT_SECONDS = FLOOD_MAX_RESPECT_SECONDS
_FLOOD_DEFAULT_PAUSE_SECONDS = FLOOD_DEFAULT_PAUSE_SECONDS
_RETAINED_MAX_AGE_SECONDS = RETAINED_MAX_AGE_SECONDS
_MAX_FAILED_SPAWNS = MAX_FAILED_SPAWNS

BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

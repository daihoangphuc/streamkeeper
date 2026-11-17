"""Thread-safe byte accounting for the Telegram playback cache.

The running total is shared by every code path that creates or removes a
cached file: media streaming/prefetch (``apps.api.routers._telegram_media``)
and recording deletion (``packages.storage.telegram``). Keeping it in a neutral
module avoids a circular import and guarantees both sides update the same
counter. A full directory walk is only needed once per process to seed the
counter from files left on disk by previous processes.
"""
from __future__ import annotations

import os
import threading

# Thumbnails/manifests are never evicted (tiny but essential for browsing).
_SKIP_SUFFIXES = (".partial", ".jpg", ".jpeg", ".webp", ".png", ".m3u8")

# All mutations happen in ``asyncio.to_thread`` workers, so a threading lock
# (not an asyncio lock) is required to make read-modify-write atomic.
_lock = threading.RLock()
_file_sizes: dict[str, int] = {}
_total_bytes = 0
_ready = False
_baseline_dir: str | None = None


def is_evictable(name: str) -> bool:
    return not name.endswith(_SKIP_SUFFIXES)


def scan_baseline(cache_dir: str) -> None:
    """One-time full scan that replaces the counter with the disk truth."""
    global _file_sizes, _total_bytes, _ready, _baseline_dir
    sizes: dict[str, int] = {}
    total = 0
    for root, _, filenames in os.walk(cache_dir):
        for name in filenames:
            if not is_evictable(name):
                continue
            path = os.path.join(root, name)
            try:
                size = os.stat(path).st_size
            except OSError:
                continue
            sizes[path] = size
            total += size
    with _lock:
        _file_sizes = sizes
        _total_bytes = total
        _ready = True
        _baseline_dir = cache_dir


def register(path: str) -> None:
    """Record a newly finalized cache file (idempotent on rewrites)."""
    global _total_bytes
    if not is_evictable(os.path.basename(path)):
        return
    try:
        size = os.stat(path).st_size
    except OSError:
        return
    with _lock:
        previous = _file_sizes.get(path, 0)
        _file_sizes[path] = size
        _total_bytes += size - previous


def unregister(path: str) -> None:
    """Forget a removed cache file so the running total stays honest."""
    global _total_bytes
    with _lock:
        size = _file_sizes.pop(path, None)
        if size is not None:
            _total_bytes = max(0, _total_bytes - size)


def snapshot() -> tuple[dict[str, int], int, bool, str | None]:
    """Consistent view of ``(file_sizes, total_bytes, ready, baseline_dir)``."""
    with _lock:
        return dict(_file_sizes), _total_bytes, _ready, _baseline_dir


def reset_for_tests() -> None:
    """Clear all accounting state (test isolation only)."""
    global _file_sizes, _total_bytes, _ready, _baseline_dir
    with _lock:
        _file_sizes = {}
        _total_bytes = 0
        _ready = False
        _baseline_dir = None

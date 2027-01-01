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
import time

# Thumbnails/manifests are never evicted (tiny but essential for browsing).
_SKIP_SUFFIXES = (".partial", ".jpg", ".jpeg", ".webp", ".png", ".m3u8")

# All mutations happen in ``asyncio.to_thread`` workers, so a threading lock
# (not an asyncio lock) is required to make read-modify-write atomic.
_lock = threading.RLock()
_scan_lock = threading.Lock()
_file_sizes: dict[str, int] = {}
_total_bytes = 0
_ready = False
_baseline_dir: str | None = None
_scan_in_progress = False
_scan_mutated: set[str] = set()


def is_evictable(name: str) -> bool:
    return not name.endswith(_SKIP_SUFFIXES)


def scan_baseline(
    cache_dir: str, cancel_event: threading.Event | None = None
) -> None:
    """One-time full scan that seeds the counter from disk truth.

    The walk runs without holding ``_lock`` (hundreds of thousands of files on
    a populated cache would otherwise stall media requests). Any
    ``register``/``unregister`` that races with the walk is recorded in
    ``_scan_mutated`` and preserved/removed instead of being overwritten by the
    older scan snapshot. If ``cancel_event`` is set (API shutdown), the walk
    aborts early without marking the baseline ready so executor shutdown does
    not wait behind a full-tree scan.
    """
    global _file_sizes, _total_bytes, _ready, _baseline_dir
    global _scan_in_progress, _scan_mutated
    with _scan_lock:
        with _lock:
            _scan_in_progress = True
            _scan_mutated = set()
        try:
            sizes: dict[str, int] = {}
            checked = 0
            for root, _, filenames in os.walk(cache_dir):
                if cancel_event is not None and cancel_event.is_set():
                    return
                for name in filenames:
                    checked += 1
                    if (
                        cancel_event is not None
                        and (checked & 511) == 0
                        and cancel_event.is_set()
                    ):
                        return
                    path = os.path.join(root, name)
                    if name.endswith(".partial"):
                        try:
                            if time.time() - os.stat(path).st_mtime > 600:
                                os.remove(path)
                        except OSError:
                            pass
                        continue
                    if not is_evictable(name):
                        continue
                    try:
                        size = os.stat(path).st_size
                    except OSError:
                        continue
                    sizes[path] = size
            if cancel_event is not None and cancel_event.is_set():
                return
            with _lock:
                mutated = _scan_mutated
                merged: dict[str, int] = {}
                for path, size in sizes.items():
                    if path in mutated:
                        continue
                    merged[path] = size
                for path in mutated:
                    size = _file_sizes.get(path)
                    if size is not None:
                        merged[path] = size
                _file_sizes = merged
                _total_bytes = sum(merged.values())
                _ready = True
                _baseline_dir = cache_dir
        finally:
            with _lock:
                _scan_in_progress = False
                _scan_mutated = set()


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
        if _scan_in_progress:
            _scan_mutated.add(path)
        previous = _file_sizes.get(path, 0)
        _file_sizes[path] = size
        _total_bytes += size - previous


def unregister(path: str) -> None:
    """Forget a removed cache file so the running total stays honest."""
    global _total_bytes
    with _lock:
        if _scan_in_progress:
            _scan_mutated.add(path)
        size = _file_sizes.pop(path, None)
        if size is not None:
            _total_bytes = max(0, _total_bytes - size)


def total_bytes() -> int:
    """Current accounted cache size in O(1) (no dict copy).

    The eviction loop checks the running total once per victim; calling
    ``snapshot()`` there copied the whole file-size dict per file, making
    eviction O(N^2) on a populated cache (thousands of segments).
    """
    with _lock:
        return _total_bytes


def snapshot() -> tuple[dict[str, int], int, bool, str | None]:
    """Consistent view of ``(file_sizes, total_bytes, ready, baseline_dir)``."""
    with _lock:
        return dict(_file_sizes), _total_bytes, _ready, _baseline_dir


def reset_for_tests() -> None:
    """Clear all accounting state (test isolation only)."""
    global _file_sizes, _total_bytes, _ready, _baseline_dir
    global _scan_in_progress, _scan_mutated
    with _lock:
        _file_sizes = {}
        _total_bytes = 0
        _ready = False
        _baseline_dir = None
        _scan_in_progress = False
        _scan_mutated = set()

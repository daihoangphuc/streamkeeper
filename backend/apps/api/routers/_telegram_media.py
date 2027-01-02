"""Telegram media streaming, caching, and prefetch logic."""
from __future__ import annotations

import asyncio
import bisect
import gzip
import hashlib
import math
import os
import random
import re
import shutil
import threading
import time
import uuid
import weakref
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from sqlalchemy import func, or_, select, update
from starlette.background import BackgroundTask

from apps.api.routers.media import MIME, _rewrite_manifest
from packages.core.hls import (
    ensure_vod_manifest,
    filter_hls_manifest_by_range,
    is_safe_hls_init,
    manifest_has_track_map,
    manifest_needs_sanitization,
    parse_extinf_segments,
    sanitize_vod_manifest,
    total_hls_duration_seconds,
)
from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings
from packages.db.models import RecordingFile, RecordingSession, TelegramObject
from packages.db.session import is_pool_timeout_error, session_scope, storage_key_prefix_filter
from packages.db.storage_routing import get_session_storage_credentials
from packages.storage import cache_accounting
from packages.storage.r2_offload import (
    fetch_r2_thumbnail_to_file,
    get_r2_segments_mode,
    is_r2_configured,
    is_r2_thumbnail_key,
)
from packages.storage.telegram import TelegramStorage
from packages.storage.telegram_client import TelegramClient, TelegramFileTooBigError

log = get_logger(__name__)

_BG_MEDIA_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
# Seek is an explicit user action. It gets its own small gate instead of sharing
# the single export/copy slot, so look-ahead segments are not queued behind
# unrelated background work (or frozen while a video keeps streaming bytes).
_SEEK_WARM_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
# Serialize fire-and-forget SQLite metadata writes (file_path_cache / size_bytes)
# behind 1 slot so background bursts never starve the 4-connection SQLite pool
# needed by interactive playback & auth queries on a 2 vCPU / 1 GB VPS.
_DB_PERSIST_SEMS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
_evict_counter = 0
_evict_lock = asyncio.Lock()
_evict_busy = False
# Cache byte accounting lives in a shared, thread-safe module so both the media
# routes (writes/eviction) and storage.delete() (record deletion) update it.
# A full os.walk is only done once per process to seed from existing files.
_EVICTION_MIN_INTERVAL_SECONDS = 300.0
_last_evict_at = 0.0
_last_baseline_at = 0.0
# 3600s (tu 600s): counter da cap nhat qua register/unregister nen quet
# toan cay chi de sua drift (file bi xoa ngoai process); 10 phut/lan la
# I/O + CPU vo ich tren box 1 GiB. Drift toi da 1h chi lam eviction som/
# muon mot chut, khong anh huong dung dan phat lai.
_BASELINE_REFRESH_SECONDS = 3600.0
_PREFETCH_TASKS: set[asyncio.Task] = set()
_PREFETCH_TASKS_BY_PREFIX: dict[str, set[asyncio.Task]] = {}
# In-flight _prefetch_next spawns keyed by segment key: every segment
# request (incl. hls.js retries) used to spawn a fresh DB query +
# per-target lookups, multiplying pool checkouts during seek bursts.
_PREFETCH_NEXT_INFLIGHT: set[str] = set()
_PLAYBACK_WARM_TASKS: dict[str, asyncio.Task] = {}
_PLAYBACK_WARM_TARGETS: dict[str, int] = {}
_SEEK_WARM_TASKS: dict[str, asyncio.Task] = {}
_AHEAD_WARM_TASKS: dict[str, tuple[int, asyncio.Task]] = {}
_ACTIVE_VIEWER_AT: dict[str, float] = {}
_ACTIVE_VIEWER_TTL_SECONDS = 30.0
# Hard cap so the dict cannot grow monotonically over months of distinct
# recordings viewed once (entries were only removed when the same prefix
# was re-checked after the TTL).
_ACTIVE_VIEWER_AT_MAX = 4096
_DB_PERSIST_TASKS: set[asyncio.Task] = set()
_DB_PERSIST_TASKS_MAX = 32
# F19a: jittered backoff schedule for background file_path persist retries.
_DB_PERSIST_RETRY_DELAYS = (0.5, 1.5, 3.0)
_PREFETCH_RE = re.compile(r"^seg_(\d{5,8})(?:_(?:part|p)(\d+))?\.(?:ts|m4s)$", re.IGNORECASE)
_HLS_SEG_EXTS = (".ts", ".m4s")
# Cache-on-repeat: number of cold local-Bot-API hits per (cache_dir, key)
# before scheduling a background copy into tg_cache. Bounded to cap memory.
_CACHE_COPY_HITS: OrderedDict[tuple[str, str], int] = OrderedDict()
_CACHE_COPY_HITS_MAX = 4096


def _parse_range_bounds(seg_range: str | tuple[int, int] | None) -> tuple[int, int] | None:
    if seg_range is None:
        return None
    if isinstance(seg_range, tuple):
        s_i, e_i = int(seg_range[0]), int(seg_range[1])
        return (s_i, e_i) if s_i >= 0 and e_i >= s_i else None
    raw = str(seg_range).strip()
    if "-" not in raw:
        return None
    left, right = raw.split("-", 1)
    if not (left.isdigit() and right.isdigit()):
        return None
    s_i, e_i = int(left), int(right)
    return (s_i, e_i) if s_i >= 0 and e_i >= s_i else None


def _get_bg_media_semaphore() -> asyncio.Semaphore:
    """Single global concurrency gate (1 slot) for all background warm/prefetch/copy work.

    Prevents cross-video background tasks from stampeding a 2-CPU / 1-GB VPS
    when the user rapidly opens and scrubs across multiple long recordings.
    """
    loop = asyncio.get_running_loop()
    sem = _BG_MEDIA_SEMS.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(1)
        _BG_MEDIA_SEMS[loop] = sem
    return sem


def _get_seek_warm_semaphore() -> asyncio.Semaphore:
    """Dedicated 1-slot gate for user-initiated seek warming to protect origin CPU."""
    loop = asyncio.get_running_loop()
    sem = _SEEK_WARM_SEMS.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(1)
        _SEEK_WARM_SEMS[loop] = sem
    return sem


def _get_db_persist_semaphore() -> asyncio.Semaphore:
    """1-slot gate for best-effort background SQLite metadata updates."""
    loop = asyncio.get_running_loop()
    sem = _DB_PERSIST_SEMS.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(1)
        _DB_PERSIST_SEMS[loop] = sem
    return sem


def _track_prefetch_task(prefix: str, task: asyncio.Task) -> None:
    _PREFETCH_TASKS.add(task)
    bucket = _PREFETCH_TASKS_BY_PREFIX.setdefault(prefix, set())
    bucket.add(task)

    def _cleanup(done_task: asyncio.Task) -> None:
        _PREFETCH_TASKS.discard(done_task)
        prefix_bucket = _PREFETCH_TASKS_BY_PREFIX.get(prefix)
        if prefix_bucket is not None:
            prefix_bucket.discard(done_task)
            if not prefix_bucket:
                _PREFETCH_TASKS_BY_PREFIX.pop(prefix, None)

    task.add_done_callback(_cleanup)


def _has_live_inflight_readers(task: asyncio.Task | None) -> bool:
    """True when `task` is currently downloading an `_InFlightSegment` with live foreground readers."""
    if task is None:
        return False
    return any(
        seg.owner_task is task and seg.readers > 0 and not seg.writer_done
        for seg in _INFLIGHT_SEGMENTS.values()
    )


def _cancel_task_if_safe(task: asyncio.Task | None, current: asyncio.Task | None) -> bool:
    """Cancel a background task unless it is actively feeding a foreground tail-streaming viewer."""
    if task is None or task is current or task.done():
        return False
    if _has_live_inflight_readers(task):
        return False
    task.cancel()
    return True


def _task_owns_target_inflight(
    task: asyncio.Task | None, prefix: str, target_segment: int
) -> bool:
    """True if ``task`` is the writer of an in-flight download of the seek target.

    A seek-warm must not cancel-and-restart a download of its OWN destination
    just because no foreground reader has attached yet (finding 6).
    """
    if task is None:
        return False
    needle = f"{prefix}/seg_{target_segment:05d}"
    for inflight in _INFLIGHT_SEGMENTS.values():
        if (
            inflight.owner_task is task
            and not inflight.writer_done
            and inflight.key.startswith(needle)
        ):
            return True
    return False


def _prune_active_viewers(now: float | None = None) -> None:
    """Drop expired viewer entries; enforce the hard cap oldest-first.

    Called from the eviction pass (event-loop thread, same thread that
    notes activity) and whenever noting activity crosses the cap, so the
    dict stays bounded even if eviction never runs.
    """
    if not _ACTIVE_VIEWER_AT:
        return
    cutoff = (time.monotonic() if now is None else now) - _ACTIVE_VIEWER_TTL_SECONDS
    expired = [prefix for prefix, ts in _ACTIVE_VIEWER_AT.items() if ts <= cutoff]
    for prefix in expired:
        _ACTIVE_VIEWER_AT.pop(prefix, None)
    overflow = len(_ACTIVE_VIEWER_AT) - _ACTIVE_VIEWER_AT_MAX
    if overflow > 0:
        oldest = sorted(_ACTIVE_VIEWER_AT.items(), key=lambda item: item[1])[:overflow]
        for prefix, _ts in oldest:
            _ACTIVE_VIEWER_AT.pop(prefix, None)


def _note_viewer_activity(prefix: str) -> None:
    if prefix:
        _ACTIVE_VIEWER_AT[prefix] = time.monotonic()
        if len(_ACTIVE_VIEWER_AT) > _ACTIVE_VIEWER_AT_MAX:
            _prune_active_viewers()


def _prefix_has_active_viewer(prefix: str) -> bool:
    ts = _ACTIVE_VIEWER_AT.get(prefix)
    if ts is None:
        return False
    if time.monotonic() - ts > _ACTIVE_VIEWER_TTL_SECONDS:
        _ACTIVE_VIEWER_AT.pop(prefix, None)
        return False
    return True


def _r2_full_serve_enabled(settings: Settings | None) -> bool:
    """True when the backend mirrors every segment and the Worker serves R2."""
    if settings is None:
        return False
    try:
        if not is_r2_configured(settings):
            return False
        return get_r2_segments_mode(settings) == "full"
    except Exception:  # noqa: BLE001
        return False


async def _mirrored_storage_keys(
    store: TelegramStorage, keys: list[str]
) -> set[str]:
    """Return the subset of ``keys`` already mirrored to R2 (guarded).

    Only meaningful in ``full`` mode + R2 configured: the edge Worker only
    serves every segment from R2 in that mode, so skipping origin warm purely
    because a row is mirrored would cause an origin miss in ``early`` mode
    (edge early limit 2 vs backend early limit 10).
    """
    if not keys:
        return set()
    if not _r2_full_serve_enabled(getattr(store, "settings", None)):
        return set()
    clean = list(dict.fromkeys(k for k in keys if k))
    if not clean:
        return set()
    try:
        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(TelegramObject.storage_key).where(
                        TelegramObject.storage_key.in_(clean),
                        TelegramObject.r2_state == "mirrored",
                    )
                )
            ).scalars().all()
        return set(rows)
    except Exception as exc:  # noqa: BLE001 - warm must never fail on lookup
        log.debug("playback.r2_state_lookup_failed", error=_mask_string(str(exc)))
        return set()


async def segment_window_r2_mirrored(
    store: TelegramStorage,
    manifest_key: str,
    target_segment: int,
    window: int = 0,
) -> bool:
    """True when every uploaded segment in ``[target, target+window]`` is on R2.

    Used by ``/seek-hint`` to avoid waking the VPS origin warm path when the
    edge Worker can serve the requested window straight from R2.
    """
    try:
        if not _r2_full_serve_enabled(getattr(store, "settings", None)):
            return False
        prefix = store.prefix_of(manifest_key)
        start_idx = max(0, int(target_segment))
        end_idx = start_idx + max(0, int(window))
        seg_start = f"{prefix}/seg_{start_idx:05d}"
        seg_end = f"{prefix}/seg_{end_idx:05d}z"
        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(TelegramObject.r2_state).where(
                        TelegramObject.storage_key >= seg_start,
                        TelegramObject.storage_key <= seg_end,
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                        TelegramObject.state == "uploaded",
                    )
                )
            ).scalars().all()
        return bool(rows) and all(state == "mirrored" for state in rows)
    except Exception as exc:  # noqa: BLE001
        log.debug("playback.r2_window_lookup_failed", error=_mask_string(str(exc)))
        return False


def _cancel_stale_background_tasks(
    active_prefix: str,
    *,
    cancel_same_prefix_prefetch: bool = False,
    protect_target: tuple[str, int] | None = None,
) -> None:
    """Cancel background work that no active viewer needs (concurrent-safe).

    ``protect_target`` shields an in-flight download of a seek destination from
    being cancelled-and-restarted by its own seek-warm (finding 6).
    """
    if not active_prefix:
        return
    current = asyncio.current_task()

    def _cancel(task: asyncio.Task | None) -> bool:
        if protect_target is not None and _task_owns_target_inflight(
            task, protect_target[0], protect_target[1]
        ):
            return False
        return _cancel_task_if_safe(task, current)

    for pfx in list(_PLAYBACK_WARM_TASKS.keys()):
        if pfx != active_prefix and not _prefix_has_active_viewer(pfx):
            task = _PLAYBACK_WARM_TASKS.pop(pfx, None)
            _PLAYBACK_WARM_TARGETS.pop(pfx, None)
            _cancel(task)
    active_seek_prefix = f"{active_prefix}:seek:"
    for task_key in list(_SEEK_WARM_TASKS.keys()):
        if not task_key.startswith(active_seek_prefix):
            pfx = task_key.split(":seek:", 1)[0]
            if _prefix_has_active_viewer(pfx):
                continue
            task = _SEEK_WARM_TASKS.pop(task_key, None)
            _cancel(task)
    for pfx in list(_AHEAD_WARM_TASKS.keys()):
        if pfx == active_prefix:
            if not cancel_same_prefix_prefetch:
                continue
        elif _prefix_has_active_viewer(pfx):
            continue
        entry = _AHEAD_WARM_TASKS.pop(pfx, None)
        if entry is not None:
            _ahead_idx, ahead_task = entry
            _cancel(ahead_task)
    for pfx in list(_PREFETCH_TASKS_BY_PREFIX.keys()):
        if pfx == active_prefix:
            if not cancel_same_prefix_prefetch:
                continue
        elif _prefix_has_active_viewer(pfx):
            continue
        tasks = list(_PREFETCH_TASKS_BY_PREFIX.pop(pfx, ()))
        for task in tasks:
            _cancel(task)


def _parse_seek_task_index(prefix: str, task_key: str) -> int | None:
    marker = f"{prefix}:seek:"
    if not task_key.startswith(marker):
        return None
    rest = task_key[len(marker):]
    seg_part = rest.split(":", 1)[0]
    if not seg_part.isdigit():
        return None
    return int(seg_part)


def _cancel_distant_same_prefix_tasks(prefix: str, current_seg: int) -> None:
    """Cancel abandoned seek/ahead/prefetch jobs for the same video after a deep jump.

    Even if a client's POST /seek-hint was skipped, delayed, or rate-limited, fetching a
    segment far from older warm targets immediately frees Telegram bandwidth and unblocks
    `_wait_for_active_seeks` for the new playback position.
    """
    current = asyncio.current_task()
    cancelled_distant = False
    for task_key in list(_SEEK_WARM_TASKS.keys()):
        idx = _parse_seek_task_index(prefix, task_key)
        if idx is None:
            continue
        if current_seg < idx or current_seg > idx + 3:
            stale_task = _SEEK_WARM_TASKS.pop(task_key, None)
            if _cancel_task_if_safe(stale_task, current):
                cancelled_distant = True

    ahead_entry = _AHEAD_WARM_TASKS.get(prefix)
    if ahead_entry is not None:
        ahead_idx, ahead_task = ahead_entry
        if current_seg < ahead_idx or current_seg > ahead_idx + 4:
            _AHEAD_WARM_TASKS.pop(prefix, None)
            if _cancel_task_if_safe(ahead_task, current):
                cancelled_distant = True

    if cancelled_distant:
        tasks = list(_PREFETCH_TASKS_BY_PREFIX.pop(prefix, ()))
        for task in tasks:
            _cancel_task_if_safe(task, current)


def _is_public_telegram_api(api_base: str) -> bool:
    clean = (api_base or "").strip().lower()
    return not clean or "api.telegram.org" in clean

_FILE_PATH_MEM_CACHE_MAX = 4096
# Maps (api_base, file_id) -> (resolved_file_path, expires_at_utc).
# Serves concurrent warm/seek/playback/prefetch without slamming SQLite writes.
_FILE_PATH_MEM_CACHE: OrderedDict[tuple[str, str], tuple[str, datetime]] = OrderedDict()
_SESSION_TOKEN_MEM_CACHE_MAX = 512
_SESSION_TOKEN_MEM_CACHE_TTL_SEC = 300.0
_SESSION_TOKEN_MEM_CACHE: OrderedDict[uuid.UUID, tuple[str | None, float]] = OrderedDict()
_VOD_MANIFEST_MEM_CACHE_MAX = 128
# Maps (cache_path, mtime_ns, size_bytes) -> (clean_body, cumulative_ends, seg_indices).
_VOD_MANIFEST_MEM_CACHE: OrderedDict[
    tuple[str, int, int], tuple[str, list[float], list[int]]
] = OrderedDict()
# A-P8: rewritten (+gzipped) VOD manifest payloads. The rewrite embeds the
# caller's signed query (exp/sig/r/m) into every segment line, so the cache key
# MUST carry the exact exp AND sig (plus r/m and a fingerprint of the clean
# body): an entry is only ever returned to a request presenting the identical
# grant, and never after that grant's exp. Bounded for the 256 MB API process:
# <=64 entries, <=4 MiB total, single payloads >512 KiB are never cached.
_REWRITTEN_MANIFEST_CACHE_MAX_ENTRIES = 64
_REWRITTEN_MANIFEST_CACHE_MAX_BYTES = 4 * 1024 * 1024
_REWRITTEN_MANIFEST_CACHE_MAX_ENTRY_BYTES = 512 * 1024
# key -> (payload, is_gzipped, exp_unix); insertion order doubles as LRU order.
_REWRITTEN_MANIFEST_CACHE: OrderedDict[
    tuple[str, str, str, str, str, bytes, bool], tuple[bytes, bool, int]
] = OrderedDict()
_REWRITTEN_MANIFEST_CACHE_BYTES = 0
_TG_OBJ_MEM_CACHE_MAX = 2048
_TG_OBJ_MEM_CACHE_TTL_SEC = 300.0


class _CachedTgObj:
    """Lightweight, session-detached TelegramObject snapshot for zero-DB cold-seek lookups."""

    __slots__ = (
        "id",
        "storage_key",
        "file_id",
        "size_bytes",
        "bot_id",
        "file_path_cache",
        "file_path_expires_at",
    )

    def __init__(
        self,
        *,
        obj_id: object,
        storage_key: str,
        file_id: str,
        size_bytes: int,
        bot_id: str | None,
        file_path_cache: str | None,
        file_path_expires_at: datetime | None,
    ) -> None:
        self.id = obj_id
        self.storage_key = storage_key
        self.file_id = file_id
        self.size_bytes = int(size_bytes or 0)
        self.bot_id = bot_id
        self.file_path_cache = file_path_cache
        self.file_path_expires_at = file_path_expires_at


# Maps (abs_cache_dir, storage_key) -> (_CachedTgObj, expires_mono).
# Keyed by cache_dir so isolated storage roots / tests never cross-pollinate.
_TG_OBJ_MEM_CACHE: OrderedDict[tuple[str, str], tuple[_CachedTgObj, float]] = OrderedDict()


def _tg_obj_cache_key(store: TelegramStorage, storage_key: str) -> tuple[str, str]:
    cache_dir = getattr(store, "cache_dir", "") or ""
    return (os.path.abspath(cache_dir) if cache_dir else "", storage_key)


def _remember_tg_obj(store: TelegramStorage, obj: object) -> None:
    storage_key = getattr(obj, "storage_key", None)
    file_id = getattr(obj, "file_id", None)
    state = getattr(obj, "state", "uploaded")
    if not storage_key or not file_id or state != "uploaded":
        return
    if isinstance(obj, _CachedTgObj):
        snap = obj
    else:
        snap = _CachedTgObj(
            obj_id=getattr(obj, "id", None),
            storage_key=str(storage_key),
            file_id=str(file_id),
            size_bytes=int(getattr(obj, "size_bytes", 0) or 0),
            bot_id=getattr(obj, "bot_id", None),
            file_path_cache=getattr(obj, "file_path_cache", None),
            file_path_expires_at=getattr(obj, "file_path_expires_at", None),
        )
    ck = _tg_obj_cache_key(store, snap.storage_key)
    _TG_OBJ_MEM_CACHE[ck] = (snap, time.monotonic() + _TG_OBJ_MEM_CACHE_TTL_SEC)
    _TG_OBJ_MEM_CACHE.move_to_end(ck)
    while len(_TG_OBJ_MEM_CACHE) > _TG_OBJ_MEM_CACHE_MAX:
        _TG_OBJ_MEM_CACHE.popitem(last=False)


def _get_cached_tg_obj(store: TelegramStorage, storage_key: str) -> _CachedTgObj | None:
    if not storage_key:
        return None
    ck = _tg_obj_cache_key(store, storage_key)
    entry = _TG_OBJ_MEM_CACHE.get(ck)
    if entry is None:
        return None
    snap, exp_mono = entry
    if exp_mono <= time.monotonic():
        _TG_OBJ_MEM_CACHE.pop(ck, None)
        return None
    _TG_OBJ_MEM_CACHE.move_to_end(ck)
    return snap


def _sync_tg_obj_mem_cache_fields(
    storage_key: str,
    *,
    file_path_cache: str | None = None,
    file_path_expires_at: datetime | None = None,
    bot_id: str | None = None,
    size_bytes: int | None = None,
) -> None:
    if not storage_key or not _TG_OBJ_MEM_CACHE:
        return
    for (_dir, key), (snap, _exp) in list(_TG_OBJ_MEM_CACHE.items()):
        if key != storage_key:
            continue
        if file_path_cache is not None:
            snap.file_path_cache = file_path_cache
        if file_path_expires_at is not None:
            snap.file_path_expires_at = file_path_expires_at
        if bot_id:
            snap.bot_id = bot_id
        if size_bytes is not None and size_bytes > 0:
            snap.size_bytes = size_bytes


def invalidate_tg_obj_mem_cache(
    cache_dir: str | None = None,
    keys: list[str] | None = None,
) -> None:
    """Drop stale in-memory TelegramObject metadata (e.g. on recording delete or tests)."""
    if cache_dir is None and keys is None:
        _TG_OBJ_MEM_CACHE.clear()
        return
    norm_dir = os.path.abspath(cache_dir) if cache_dir else None
    key_set = set(keys) if keys is not None else None
    for ck in list(_TG_OBJ_MEM_CACHE.keys()):
        c_dir, c_key = ck
        if (norm_dir is None or c_dir == norm_dir) and (key_set is None or c_key in key_set):
            _TG_OBJ_MEM_CACHE.pop(ck, None)

_foreground_media_inflight = 0
_foreground_idle_events: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Event] = (
    weakref.WeakKeyDictionary()
)


def _get_foreground_idle_event() -> asyncio.Event:
    loop = asyncio.get_running_loop()
    ev = _foreground_idle_events.get(loop)
    if ev is None:
        ev = asyncio.Event()
        if _foreground_media_inflight <= 0:
            ev.set()
        _foreground_idle_events[loop] = ev
    return ev


class _ForegroundMediaGuard:
    """Pause background warm/prefetch/copy work while foreground player requests are active."""

    async def __aenter__(self) -> None:
        global _foreground_media_inflight
        _foreground_media_inflight += 1
        for ev in list(_foreground_idle_events.values()):
            ev.clear()

    async def __aexit__(self, *exc_info: object) -> None:
        global _foreground_media_inflight
        _foreground_media_inflight = max(0, _foreground_media_inflight - 1)
        if _foreground_media_inflight == 0:
            for ev in list(_foreground_idle_events.values()):
                ev.set()


class _GuardedFileResponse(FileResponse):
    """FileResponse that keeps _ForegroundMediaGuard held while streaming bytes."""

    async def __call__(self, scope, receive, send) -> None:  # noqa: ANN001
        async with _ForegroundMediaGuard():
            await super().__call__(scope, receive, send)


async def _wait_for_foreground_idle(timeout: float = 5.0) -> None:
    if _foreground_media_inflight <= 0:
        return
    ev = _get_foreground_idle_event()
    if _foreground_media_inflight <= 0:
        return
    try:
        await asyncio.wait_for(ev.wait(), timeout=timeout)
    except TimeoutError:
        pass


def _active_seek_tasks(prefix: str) -> list[asyncio.Task[None]]:
    # Only explicit non-hover seeks should pause background prefetch/lookahead.
    # Speculative `:hover` probes must never stall active playback lookahead.
    _ = prefix
    return [
        task
        for task_key, task in list(_SEEK_WARM_TASKS.items())
        if not task.done() and not task_key.endswith(":hover")
    ]


def _has_active_seek(prefix: str) -> bool:
    return bool(_active_seek_tasks(prefix))


async def _wait_for_active_seeks(prefix: str) -> None:
    while pending := _active_seek_tasks(prefix):
        await asyncio.wait(pending, return_when=asyncio.ALL_COMPLETED)


class _FilePathResolveError(RuntimeError):
    """Wrap resolution errors inside segment materialization so HTTP detail stays distinct."""

    def __init__(self, orig: Exception) -> None:
        super().__init__(str(orig))
        self.orig = orig


class _SegmentSizeMismatchError(RuntimeError):
    """Raised when a materialized segment size mismatches metadata (e.g. cross-bot path collision)."""


class _ClientDisconnectedError(Exception):
    """Raised when the sole HTTP client waiting on a cold segment disconnects mid-download."""


def _iter_telegram_stream(
    client: TelegramClient,
    file_path: str,
    *,
    chunk_size: int | None = 262144,
    file_id: str | None = None,
    expected_size: int | None = None,
):
    """Invoke TelegramClient.stream_file with file_id/expected_size when unpatched."""
    stream_fn = client.stream_file
    if getattr(stream_fn, "__func__", None) is TelegramClient.stream_file:
        return stream_fn(
            file_path,
            chunk_size=chunk_size if chunk_size is not None else 262144,
            file_id=file_id,
            expected_size=expected_size,
        )
    if chunk_size is None:
        return stream_fn(file_path)
    return stream_fn(file_path, chunk_size=chunk_size)


_HLS_STREAM_CHUNK_BYTES = 131072  # 128 KiB MPEG-TS chunks for fast TTFB on cold seek
_FMP4_STREAM_CHUNK_BYTES = 131072  # 128 KiB for ~1 MB .m4s segments (faster first frame)
_INFLIGHT_LIVE_FLUSH_BYTES = 131072  # 128 KiB flush cadence when live readers are attached
_INFLIGHT_HEAD_BYTES = 512 * 1024  # Flush first 512 KiB rapidly so first keyframe lands fast


def _hls_chunk_size_for_key(key: str) -> int:
    return _FMP4_STREAM_CHUNK_BYTES if key.lower().endswith(".m4s") else _HLS_STREAM_CHUNK_BYTES


class _InFlightSegment:
    """Shared disk-backed state for an in-flight cold HLS segment download.

    Lets a foreground `x-sk-progressive: 1` request tail live bytes from `.partial`
    (hot in OS page cache, ~0 extra Python RAM) instead of blocking on `_KeyLock`
    until a concurrent `warm_seek_cache` / prefetch finishes all 15-18 MB.
    """

    __slots__ = (
        "key",
        "partial_path",
        "cache_path",
        "store",
        "settings",
        "expected_size",
        "bytes_written",
        "first_chunk_ready",
        "cond",
        "writer_done",
        "error",
        "readers",
        "has_bg_owner",
        "owner_task",
        "finalized",
        "cleaned",
        "prefetch_spawned",
    )

    def __init__(
        self,
        *,
        key: str,
        partial_path: str,
        cache_path: str,
        store: TelegramStorage,
        settings: Settings,
        expected_size: int = 0,
        has_bg_owner: bool = False,
        owner_task: asyncio.Task | None = None,
    ) -> None:
        self.key = key
        self.partial_path = partial_path
        self.cache_path = cache_path
        self.store = store
        self.settings = settings
        self.expected_size = int(expected_size or 0)
        self.bytes_written = 0
        self.first_chunk_ready = asyncio.Event()
        self.cond = asyncio.Condition()
        self.writer_done = False
        self.error: BaseException | None = None
        self.readers = 0
        self.has_bg_owner = has_bg_owner
        self.owner_task = owner_task
        self.finalized = False
        self.cleaned = False
        # A-P2: look-ahead prefetch is spawned once, right after the first
        # cut-through chunk, instead of after the whole cold segment lands.
        self.prefetch_spawned = False


_INFLIGHT_SEGMENTS: dict[str, _InFlightSegment] = {}


def _inflight_reader_count(key: str) -> int:
    inflight = _INFLIGHT_SEGMENTS.get(key)
    return inflight.readers if inflight is not None else 0


async def _settle_inflight_partial(inflight: _InFlightSegment) -> None:
    """Finalize/unlink partial; remove inflight entry only AFTER cache exists."""
    if not inflight.writer_done or inflight.readers > 0:
        return
    if inflight.error is None:
        if not (inflight.finalized or inflight.cleaned):
            inflight.finalized = True
            if await asyncio.to_thread(os.path.exists, inflight.partial_path):
                await _finalize_cache_file(
                    inflight.partial_path, inflight.cache_path, inflight.store, inflight.settings
                )
    else:
        if not inflight.cleaned:
            inflight.cleaned = True
            if await asyncio.to_thread(os.path.exists, inflight.partial_path):
                try:
                    await asyncio.to_thread(os.remove, inflight.partial_path)
                except OSError:
                    pass
    if inflight.finalized or inflight.cleaned:
        if _INFLIGHT_SEGMENTS.get(inflight.key) is inflight:
            _INFLIGHT_SEGMENTS.pop(inflight.key, None)


def _write_and_flush_sync(fh, payload: bytes) -> None:  # noqa: ANN001
    fh.write(payload)
    fh.flush()


_prefetch_key_locks: dict[str, tuple[asyncio.Lock, int]] = {}
_prefetch_key_locks_guard = asyncio.Lock()
_file_id_locks: dict[str, tuple[asyncio.Lock, int]] = {}
_file_id_locks_guard = asyncio.Lock()


def _key_lock_waiter_count(key: str) -> int:
    """Return active singleflight ref-count for `key` (0 if unlocked)."""
    entry = _prefetch_key_locks.get(key)
    return entry[1] if entry is not None else 0


class _KeyLock:
    """Serialize prefetches of the same storage key.

    Two concurrent prefetches of one segment used to download into the same
    "<sha>.partial" file; whichever renamed first made the other fail with
    FileNotFoundError and log telegram.prefetch_failed. Entries are reference
    counted so the dict cannot grow without bound across a long session.
    """

    def __init__(self, key: str) -> None:
        self._key = key
        self._lock: asyncio.Lock | None = None

    async def _release_ref(self) -> None:
        async with _prefetch_key_locks_guard:
            entry = _prefetch_key_locks.get(self._key)
            if entry is None:
                return
            lock, refs = entry
            if refs <= 1:
                del _prefetch_key_locks[self._key]
            else:
                _prefetch_key_locks[self._key] = (lock, refs - 1)

    async def __aenter__(self) -> None:
        async with _prefetch_key_locks_guard:
            lock, refs = _prefetch_key_locks.get(self._key, (asyncio.Lock(), 0))
            _prefetch_key_locks[self._key] = (lock, refs + 1)
            self._lock = lock
        try:
            await lock.acquire()
        except BaseException:
            # Cancellation while waiting on lock.acquire() skips __aexit__;
            # decrement refs immediately so _prefetch_key_locks never leaks.
            self._lock = None
            await self._release_ref()
            raise

    async def __aexit__(self, *exc_info: object) -> None:
        if self._lock is None:
            return
        self._lock.release()
        self._lock = None
        await self._release_ref()


async def _finalize_cache_file(partial_path: str, target_path: str, store: TelegramStorage, settings: Settings) -> None:
    try:
        await asyncio.to_thread(os.replace, partial_path, target_path)
    except FileNotFoundError:
        # Another writer already put a complete file in place;
        # that is success, not a prefetch failure.
        if not await asyncio.to_thread(os.path.exists, target_path):
            raise
    # Keep the running byte counter in sync before checking the budget.
    await asyncio.to_thread(cache_accounting.register, target_path)
    if _foreground_media_inflight > 0:
        async def _evict_later() -> None:
            try:
                await _wait_for_foreground_idle()
                await _evict_cache_if_needed(store.cache_dir, settings.telegram_cache_max_gb)
            except Exception as exc:  # noqa: BLE001
                log.warning("telegram.cache_evict_bg_failed", error=str(exc))

        task = asyncio.create_task(_evict_later())
        _DB_PERSIST_TASKS.add(task)
        task.add_done_callback(_DB_PERSIST_TASKS.discard)
    else:
        await _evict_cache_if_needed(store.cache_dir, settings.telegram_cache_max_gb)



def _parse_segment_index(key: str) -> tuple[int, int] | None:
    filename = key.rsplit("/", 1)[-1]
    m = _PREFETCH_RE.match(filename)
    if not m:
        return None
    # returns (segment_index, part_index)
    seg_idx = int(m.group(1))
    part_idx = int(m.group(2)) if m.group(2) is not None else -1
    return (seg_idx, part_idx)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)



def _ensure_vod(body: str) -> str:
    """Turn a still-open live playlist into a finished VOD one.

    Manifests uploaded by edge nodes before the upload-manifest fix lack
    #EXT-X-ENDLIST, and hls.js then treats the finished recording as a
    livestream: no seek bar, stuck at the live edge "loading" forever. The
    stored Telegram object cannot be retroactively edited, so repair at serve
    time -- only when the owning session is no longer recording.
    """
    return ensure_vod_manifest(body)


def _session_uuid_from_key(key: str) -> uuid.UUID | None:
    """Resolve session UUID from either `<uuid>/...` or `platform/user/<uuid>/...`."""
    prefix = key.strip("/").rsplit("/", 1)[0] if "/" in key.strip("/") else ""
    candidates = [prefix.rsplit("/", 1)[-1]] if prefix else []
    first = key.strip("/").split("/", 1)[0]
    if first and first not in candidates:
        candidates.append(first)
    for raw in candidates:
        try:
            return uuid.UUID(raw)
        except ValueError:
            continue
    return None


async def _session_still_recording(key: str) -> bool:
    """True when the manifest's owning session is (possibly) still live.

    The storage key is ``<session_uuid>/index.m3u8`` (or nested
    ``<platform>/<user>/<session_uuid>/index.m3u8``); a missing session row
    (e.g. deleted) is treated as finished -- a dead stream must never pin a
    player at the live edge.
    """
    sid = _session_uuid_from_key(key)
    if sid is None:
        return False
    async with session_scope() as session:
        status = (
            await session.execute(
                select(RecordingSession.status).where(RecordingSession.id == sid)
            )
        ).scalar_one_or_none()
    return status in ("pending", "claimed", "recording", "finalizing", "processing")


def _evict_cache_sync(
    cache_dir: str,
    max_gb: float,
    cancel_event: threading.Event | None = None,
):
    """Evict oldest segments when the running counter says we are over budget.

    A full walk is only performed here (and only when over budget) to read
    atime for LRU victim selection. The byte total itself comes from the
    running counter, so the frequent "am I over budget?" check in
    `_evict_cache_if_needed` costs zero filesystem I/O.
    """
    file_sizes, cache_bytes, ready, baseline_dir = cache_accounting.snapshot()
    if not ready or baseline_dir != cache_dir:
        cache_accounting.scan_baseline(cache_dir, cancel_event)
        file_sizes, cache_bytes, ready, baseline_dir = cache_accounting.snapshot()
        if not ready or baseline_dir != cache_dir:
            return
    limit_bytes = max_gb * 1024 * 1024 * 1024
    if cache_bytes <= limit_bytes:
        return

    # Refresh timestamps from disk for the files we know about; drop vanished ones.
    # Use max(atime, mtime) because read-only gateway mounts / relatime may not
    # bump atime immediately on recent writes. Also clean up orphaned .partial
    # files left behind by hard container restarts (>10 min old).
    now_ts = time.time()
    files = []
    for path, size in list(file_sizes.items()):
        if cancel_event is not None and cancel_event.is_set():
            return
        try:
            st = os.stat(path)
            recency = max(st.st_atime, st.st_mtime)
        except OSError:
            cache_accounting.unregister(path)
            continue
        if path.endswith(".partial") and (now_ts - st.st_mtime) > 600:
            try:
                os.remove(path)
                cache_accounting.unregister(path)
                log.info("telegram.orphan_partial_evicted", path=path, size=size)
                continue
            except OSError:
                pass
        files.append((path, recency, size))

    files.sort(key=lambda x: x[1])  # oldest accessed first
    target_size = limit_bytes * 0.8
    cache_root = os.path.abspath(cache_dir)
    evicted_files = 0
    evicted_bytes = 0

    for path, _atime, size in files:
        if cancel_event is not None and cancel_event.is_set():
            break
        # O(1) running total; snapshot() here copied the whole dict per
        # victim (O(N^2) on a cache with thousands of segments).
        if cache_accounting.total_bytes() <= target_size:
            break
        # Never evict a segment/manifest whose recording prefix currently has
        # an active viewer: deleting the next queued segment causes a cold
        # origin miss and rebuffer right in the middle of playback.
        try:
            rel = os.path.relpath(os.path.abspath(path), cache_root).replace(os.sep, "/")
            if not rel.startswith("../") and "/" in rel:
                prefix = rel.rsplit("/", 1)[0]
                if _prefix_has_active_viewer(prefix):
                    continue
        except ValueError:
            pass
        try:
            os.remove(path)
        except OSError:
            continue
        cache_accounting.unregister(path)
        evicted_files += 1
        evicted_bytes += size

    if evicted_files:
        # One line per eviction pass instead of one per file: a pass can
        # delete thousands of segments, and each log line is a disk write
        # on the same I/O-bound box.
        log.info(
            "telegram.cache_eviction",
            files=evicted_files,
            bytes=evicted_bytes,
            remaining_bytes=cache_accounting.total_bytes(),
            target_bytes=int(target_size),
        )


async def _evict_cache_if_needed(cache_dir: str, max_gb: float):
    global _evict_counter, _last_evict_at, _evict_busy, _last_baseline_at
    async with _evict_lock:
        _evict_counter += 1
        now_mono = time.monotonic()
        if _evict_counter != 1 and now_mono - _last_evict_at < _EVICTION_MIN_INTERVAL_SECONDS:
            return
        if _evict_busy:
            # A startup/lazy baseline walk or eviction pass is already running.
            # Request paths must not wait behind a multi-second directory walk.
            return
        _evict_busy = True
        _last_evict_at = now_mono
        _prune_active_viewers(now_mono)
    cancel_event = threading.Event()
    try:
        # Seed once per cache dir (files left by a previous process are on disk
        # but not yet in the counter), then use ONLY the counter for the check.
        _, _, ready, baseline_dir = cache_accounting.snapshot()
        if (
            not ready
            or baseline_dir != cache_dir
            or time.monotonic() - _last_baseline_at > _BASELINE_REFRESH_SECONDS
        ):
            await asyncio.to_thread(
                cache_accounting.scan_baseline, cache_dir, cancel_event
            )
            _last_baseline_at = time.monotonic()
        _, cache_bytes, ready, _ = cache_accounting.snapshot()
        if not ready or cache_bytes <= max_gb * 1024 * 1024 * 1024:
            return  # common case: no full-tree walk at all
        await asyncio.to_thread(
            _evict_cache_sync, cache_dir, max_gb, cancel_event
        )
    except asyncio.CancelledError:
        # Tell the worker thread to stop walking/evicting so API shutdown
        # does not wait on the default executor past stop_grace_period.
        cancel_event.set()
        raise
    finally:
        _evict_busy = False


class _FileIdLock:
    """Singleflight lock per Telegram file_id so concurrent seek/prefetch/play
    requests share one getFile RPC instead of stampeding Bot API & SQLite."""

    def __init__(self, key: str) -> None:
        self._key = key
        self._lock: asyncio.Lock | None = None

    async def _release_ref(self) -> None:
        async with _file_id_locks_guard:
            entry = _file_id_locks.get(self._key)
            if entry is None:
                return
            lock, refs = entry
            if refs <= 1:
                del _file_id_locks[self._key]
            else:
                _file_id_locks[self._key] = (lock, refs - 1)

    async def __aenter__(self) -> None:
        async with _file_id_locks_guard:
            lock, refs = _file_id_locks.get(self._key, (asyncio.Lock(), 0))
            _file_id_locks[self._key] = (lock, refs + 1)
            self._lock = lock
        try:
            await lock.acquire()
        except BaseException:
            self._lock = None
            await self._release_ref()
            raise

    async def __aexit__(self, *exc_info: object) -> None:
        if self._lock is None:
            return
        self._lock.release()
        self._lock = None
        await self._release_ref()


def _get_mem_file_path(
    api_base: str, obj_id: str, file_id: str | None, now: datetime
) -> str | None:
    if not obj_id or not file_id:
        return None
    cache_key = (f"{api_base}:{obj_id}", file_id)
    entry = _FILE_PATH_MEM_CACHE.get(cache_key)
    if not entry:
        return None
    path, exp = entry
    if exp <= now:
        _FILE_PATH_MEM_CACHE.pop(cache_key, None)
        return None
    _FILE_PATH_MEM_CACHE.move_to_end(cache_key)
    return path


def _set_mem_file_path(
    api_base: str, obj_id: str, file_id: str | None, path: str, exp: datetime
) -> None:
    if not obj_id or not file_id or not path:
        return
    cache_key = (f"{api_base}:{obj_id}", file_id)
    _FILE_PATH_MEM_CACHE[cache_key] = (path, exp)
    _FILE_PATH_MEM_CACHE.move_to_end(cache_key)
    while len(_FILE_PATH_MEM_CACHE) > _FILE_PATH_MEM_CACHE_MAX:
        _FILE_PATH_MEM_CACHE.popitem(last=False)


async def _resolve_session_bot_token(storage_key: str) -> str | None:
    sid = _session_uuid_from_key(storage_key)
    if sid is None:
        return None
    now_mono = time.monotonic()
    cached = _SESSION_TOKEN_MEM_CACHE.get(sid)
    if cached is not None:
        tok, exp_mono = cached
        if exp_mono > now_mono:
            _SESSION_TOKEN_MEM_CACHE.move_to_end(sid)
            return tok
        _SESSION_TOKEN_MEM_CACHE.pop(sid, None)
    try:
        async with session_scope() as session:
            _, tok = await get_session_storage_credentials(session, sid)
    except Exception:  # noqa: BLE001
        return None
    _SESSION_TOKEN_MEM_CACHE[sid] = (tok, now_mono + _SESSION_TOKEN_MEM_CACHE_TTL_SEC)
    _SESSION_TOKEN_MEM_CACHE.move_to_end(sid)
    while len(_SESSION_TOKEN_MEM_CACHE) > _SESSION_TOKEN_MEM_CACHE_MAX:
        _SESSION_TOKEN_MEM_CACHE.popitem(last=False)
    return tok


async def get_or_refresh_file_path(
    obj: TelegramObject,
    client: TelegramClient,
    settings: Settings,
    *,
    force_refresh: bool = False,
) -> str:
    now = _utc_now()
    api_base = getattr(settings, "telegram_api_base", "") or ""
    raw_obj_id = getattr(obj, "id", None)
    obj_id = str(raw_obj_id) if raw_obj_id is not None else ""
    storage_key = getattr(obj, "storage_key", "") or ""
    is_multi_bot_cloud = _is_multi_bot_cloud(settings, client)

    def _has_known_bot(path: str) -> bool:
        if not is_multi_bot_cloud or not hasattr(client, "known_token_for_file"):
            return True
        return client.known_token_for_file(file_id=obj.file_id, file_path=path) is not None

    # SQLite tra ve datetime KHONG co tzinfo, Postgres thi CO. So sanh truc tiep
    # se nem TypeError: can't compare offset-naive and offset-aware datetimes,
    # bi khoi except o duoi bien thanh HTTP 500.
    cached_exp = getattr(obj, "file_path_expires_at", None)
    if cached_exp is not None and cached_exp.tzinfo is None:
        cached_exp = cached_exp.replace(tzinfo=timezone.utc)
    # Rows cached before path normalization may hold a bot-api-relative path;
    # map them onto the shared volume before deciding whether the TTL matters.
    cached_path = _to_local_path(settings, obj.file_path_cache) if obj.file_path_cache else ""
    # An absolute path is ONLY permanent when using a local Bot API server OR
    # when the file actually exists on the shared local volume. On the public
    # Cloud Bot API (https://api.telegram.org), _to_local_path prepends
    # telegram_bot_api_data_dir to relative remote paths ("documents/file_X"),
    # so ignoring cached_exp there caused expired remote URLs to hit 404 storms.
    is_local_path = bool(cached_path) and (
        os.path.isabs(cached_path) or cached_path.startswith("/")
    )
    is_permanent_local = is_local_path and (
        not _is_public_telegram_api(api_base)
        or await asyncio.to_thread(os.path.exists, cached_path)
    )
    if (
        not force_refresh
        and cached_path
        and _has_known_bot(cached_path)
        and (is_permanent_local or (cached_exp is not None and cached_exp > now))
    ):
        if cached_exp is not None and cached_exp > now and obj.file_id and obj_id:
            _set_mem_file_path(api_base, obj_id, obj.file_id, cached_path, cached_exp)
        return cached_path

    if not force_refresh and (not cached_path or cached_exp is not None):
        mem_path = _get_mem_file_path(api_base, obj_id, obj.file_id, now)
        if (
            mem_path
            and _has_known_bot(mem_path)
            and (not cached_path or mem_path != cached_path or (cached_exp is not None and cached_exp > now))
        ):
            return mem_path

    lock_key = obj.file_id or storage_key
    async with _FileIdLock(lock_key):
        now = _utc_now()
        if not force_refresh and (not cached_path or cached_exp is not None):
            mem_path = _get_mem_file_path(api_base, obj_id, obj.file_id, now)
            if (
                mem_path
                and _has_known_bot(mem_path)
                and (not cached_path or mem_path != cached_path or (cached_exp is not None and cached_exp > now))
            ):
                return mem_path

        if force_refresh:
            if obj_id and obj.file_id:
                _FILE_PATH_MEM_CACHE.pop((f"{api_base}:{obj_id}", obj.file_id), None)
            if hasattr(client, "forget_file_path_token"):
                client.forget_file_path_token(obj.file_path_cache, obj.file_id)
        elif hasattr(client, "seed_bot_id"):
            # Even when file_path_cache has expired (>45m) or after a restart,
            # seed the known owning bot_id so get_file_path hits that 1 bot
            # directly instead of fanning out 4 parallel RPCs (3x HTTP 400).
            hint_bot_id = getattr(obj, "bot_id", None)
            if not hint_bot_id and cached_path and hasattr(client, "_bot_id_from_path"):
                hint_bot_id = client._bot_id_from_path(cached_path)
            if hint_bot_id:
                client.seed_bot_id(obj.file_id, hint_bot_id)

        if storage_key:
            preferred_token = await _resolve_session_bot_token(storage_key)
            if preferred_token and hasattr(client, "note_candidate_token"):
                client.note_candidate_token(preferred_token, file_id=obj.file_id)

        _gf_t0 = time.perf_counter()
        try:
            file_path = await client.get_file_path(obj.file_id)
        except Exception as gf_exc:
            log.warning(
                "telegram.get_file_path_failed",
                key=storage_key,
                duration_ms=round((time.perf_counter() - _gf_t0) * 1000.0, 1),
                error_type=type(gf_exc).__name__,
            )
            raise
        log.info(
            "telegram.get_file_path_resolved",
            key=storage_key,
            duration_ms=round((time.perf_counter() - _gf_t0) * 1000.0, 1),
        )
        # Resolve onto the shared volume BEFORE caching: with TELEGRAM_LOCAL=true
        # bot-api returns a path relative to its data dir, and the same volume is
        # mounted here -- reading those bytes from disk skips an entire HTTP hop.
        # On multi-bot Cloud API, also stamp <bot_id>/ into the cached path so
        # cross-bot documents/file_N.ts collisions cannot happen after restarts.
        file_path = _to_local_path_with_bot_id(settings, file_path, client, obj.file_id)
        resolved_bot_id = (
            client.bot_id_for_file(file_id=obj.file_id, file_path=file_path)
            if hasattr(client, "bot_id_for_file")
            else None
        )
        expires_at = now + timedelta(seconds=settings.telegram_file_path_ttl_seconds)
        _set_mem_file_path(api_base, obj_id, obj.file_id, file_path, expires_at)
        obj.file_path_cache = file_path
        obj.file_path_expires_at = expires_at
        if resolved_bot_id and hasattr(obj, "bot_id"):
            obj.bot_id = resolved_bot_id
        _sync_tg_obj_mem_cache_fields(
            storage_key,
            file_path_cache=file_path,
            file_path_expires_at=expires_at,
            bot_id=resolved_bot_id,
        )

        # Fire-and-forget DB persistence: RAM cache already holds the fresh path,
        # so foreground playback never stalls up to 500ms waiting on SQLite locks
        # when the worker or an edge node is writing segments concurrently.
        # Never drop this write. A skipped persist leaves the resolved path only in the
        # bounded RAM cache, so an API restart loses it and every later view of the
        # object pays a fresh ~2.3s getFile round trip (measured: resolve_ms=2292.9 of
        # total_ms=2296.0, lock_wait_ms=0). With a local Bot API server the path is
        # permanent (is_permanent_local), so persisting once removes that cost forever.
        # _get_db_persist_semaphore already serialises these writes, so queueing here
        # cannot overload SQLite.
        if raw_obj_id is not None:
            async def _persist_file_path_bg(
                target_id=raw_obj_id,
                target_key=storage_key,
                target_path=file_path,
                target_exp=expires_at,
                target_bot_id=resolved_bot_id,
            ) -> None:
                async def _do_update() -> None:
                    values: dict[str, object] = {
                        "file_path_cache": target_path,
                        "file_path_expires_at": target_exp,
                    }
                    if target_bot_id:
                        values["bot_id"] = target_bot_id
                    async with session_scope() as session:
                        await session.execute(
                            update(TelegramObject)
                            .where(TelegramObject.id == target_id)
                            .values(**values)
                        )

                # F19a: one 1s attempt dropped the fresh path whenever the worker/edge
                # held the SQLite write lock, forcing a new getFile RPC after every RAM
                # evict/restart. Retry with jittered backoff OUTSIDE the 1-slot gate so
                # sleeping never blocks other persists; still fire-and-forget.
                last_db_exc: Exception | None = None
                for attempt in range(len(_DB_PERSIST_RETRY_DELAYS) + 1):
                    try:
                        async with _get_db_persist_semaphore():
                            await asyncio.wait_for(_do_update(), timeout=1.0)
                        last_db_exc = None
                        break
                    except Exception as db_exc:  # noqa: BLE001
                        last_db_exc = db_exc
                        if attempt < len(_DB_PERSIST_RETRY_DELAYS):
                            await asyncio.sleep(
                                _DB_PERSIST_RETRY_DELAYS[attempt] * random.uniform(0.8, 1.2)
                            )
                if last_db_exc is not None:
                    log.warning(
                        "telegram.file_path_cache_persist_failed",
                        key=target_key,
                        error_type=type(last_db_exc).__name__,
                        attempts=len(_DB_PERSIST_RETRY_DELAYS) + 1,
                    )
                elif attempt > 0:
                    log.info(
                        "telegram.file_path_cache_persist_recovered",
                        key=target_key,
                        attempts=attempt + 1,
                    )

            persist_task = asyncio.create_task(_persist_file_path_bg())
            _DB_PERSIST_TASKS.add(persist_task)
            persist_task.add_done_callback(_DB_PERSIST_TASKS.discard)

        return file_path


def _to_local_path(settings: Settings, file_path: str) -> str:
    """Map a bot-api file path onto the shared data volume when possible."""
    if not file_path or os.path.isabs(file_path):
        return file_path
    return os.path.join(settings.telegram_bot_api_data_dir, file_path)


def _is_multi_bot_cloud(settings: Settings, client: TelegramClient) -> bool:
    api_base = getattr(settings, "telegram_api_base", "") or ""
    tokens = getattr(client, "_tokens", None)
    return (
        _is_public_telegram_api(api_base)
        and isinstance(tokens, (list, tuple))
        and len(tokens) > 1
    )


def _to_local_path_with_bot_id(
    settings: Settings,
    file_path: str,
    client: TelegramClient,
    file_id: str | None,
) -> str:
    """Stamp owning <bot_id>/ into cached Cloud API paths for multi-bot pools."""
    local = _to_local_path(settings, file_path)
    if not local or not _is_multi_bot_cloud(settings, client) or not file_id:
        return local
    known_tok = (
        client.known_token_for_file(file_id=file_id)
        if hasattr(client, "known_token_for_file")
        else None
    )
    if not known_tok or ":" not in known_tok:
        return local
    bot_id = known_tok.split(":", 1)[0].strip()
    if not bot_id.isdigit():
        return local
    data_dir = settings.telegram_bot_api_data_dir.replace("\\", "/").rstrip("/")
    norm_local = local.replace("\\", "/")
    if data_dir and norm_local.startswith(data_dir + "/"):
        rest = norm_local[len(data_dir) + 1:].lstrip("/")
        first_seg = rest.split("/", 1)[0]
        if first_seg.isdigit():
            return local
        return f"{data_dir}/{bot_id}/{rest}"
    return local


def _persist_size_bytes_bg(obj: TelegramObject, actual_size: int) -> None:
    raw_obj_id = getattr(obj, "id", None)
    storage_key = getattr(obj, "storage_key", "") or ""
    if storage_key and actual_size > 0:
        _sync_tg_obj_mem_cache_fields(storage_key, size_bytes=actual_size)
    if raw_obj_id is None or actual_size <= 0 or len(_DB_PERSIST_TASKS) >= _DB_PERSIST_TASKS_MAX:
        return

    async def _do_persist(
        target_id=raw_obj_id,
        target_key=storage_key,
        target_size=actual_size,
    ) -> None:
        async def _do_update() -> None:
            async with session_scope() as session:
                await session.execute(
                    update(TelegramObject)
                    .where(TelegramObject.id == target_id)
                    .values(size_bytes=target_size)
                )

        try:
            async with _get_db_persist_semaphore():
                await asyncio.wait_for(_do_update(), timeout=1.0)
        except Exception as db_exc:  # noqa: BLE001
            log.warning(
                "telegram.size_bytes_reconcile_persist_failed",
                key=target_key,
                error_type=type(db_exc).__name__,
            )

    task = asyncio.create_task(_do_persist())
    _DB_PERSIST_TASKS.add(task)
    task.add_done_callback(_DB_PERSIST_TASKS.discard)


_CACHE_COPY_MAX_BYTES = 32 * 1024 * 1024


def _schedule_cache_copy(key: str, file_path: str, store: TelegramStorage) -> None:
    """Copy a just-served object into the LRU cache in the background.

    The absolute-path branch serves straight from the bot-api volume and used
    to skip the cache entirely, so every request for the same thumbnail repeated
    the whole disk read through Python. After one background copy the object is
    a plain cache hit (and, with Caddy mounted on the same volume, leaves Python
    altogether).

    Cache-on-repeat: the local Bot API volume already serves bytes at disk
    speed, so copying on the very first cold hit wastes cache space and worker
    I/O for one-off thumbnails/previews. Only schedule the background copy
    after ``telegram_cache_copy_on_repeat_min_hits`` cold hits for the same
    ``(cache_dir, key)``. The hit counter resets once a copy is scheduled so a
    failed or later-evicted copy has to earn its slot again.
    """
    try:
        min_hits = max(
            1,
            int(
                getattr(
                    getattr(store, "settings", None),
                    "telegram_cache_copy_on_repeat_min_hits",
                    2,
                )
                or 2
            ),
        )
    except (TypeError, ValueError):
        min_hits = 2
    if min_hits > 1:
        hit_key = (str(store.cache_dir), key)
        hits = _CACHE_COPY_HITS.get(hit_key, 0) + 1
        _CACHE_COPY_HITS[hit_key] = hits
        _CACHE_COPY_HITS.move_to_end(hit_key)
        while len(_CACHE_COPY_HITS) > _CACHE_COPY_HITS_MAX:
            _CACHE_COPY_HITS.popitem(last=False)
        if hits < min_hits:
            return
        _CACHE_COPY_HITS.pop(hit_key, None)
    prefix = store.prefix_of(key)

    async def _copy() -> None:
        cache_path = store.cache_path_for(key)
        bg_sem = _get_bg_media_semaphore()
        try:
            await _wait_for_foreground_idle()
            async with bg_sem, _KeyLock(key):
                if await asyncio.to_thread(os.path.exists, cache_path):
                    return
                await _wait_for_foreground_idle()
                size = await asyncio.to_thread(os.path.getsize, file_path)
                if size > _CACHE_COPY_MAX_BYTES:
                    return
                await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
                partial_path = cache_path + ".partial"
                try:
                    await asyncio.to_thread(shutil.copyfile, file_path, partial_path)
                    await _finalize_cache_file(partial_path, cache_path, store, store.settings)
                    log.info("telegram.cache_copy_done", key=key, size=size)
                finally:
                    if await asyncio.to_thread(os.path.exists, partial_path):
                        try:
                            await asyncio.to_thread(os.remove, partial_path)
                        except OSError:
                            pass
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("telegram.cache_copy_failed", key=key, error=str(exc))

    task = asyncio.create_task(_copy())
    _track_prefetch_task(prefix, task)


_DISK_WRITE_BATCH_BYTES = 1024 * 1024  # 1 MiB batched disk writes cut 2-vCPU threadpool HoL 4x


async def _write_source_to_partial(
    store: TelegramStorage,
    file_path: str,
    partial_path: str,
    *,
    storage_key: str | None = None,
    file_id: str | None = None,
    expected_size: int | None = None,
    should_abort: Callable[[], Awaitable[bool]] | None = None,
    inflight: _InFlightSegment | None = None,
) -> str:
    """Copy a Bot API volume file or stream via HTTP into `partial_path`, returning source label."""
    if os.path.isabs(file_path) and await asyncio.to_thread(os.path.exists, file_path):
        # Stream the local Bot API volume file in small chunks instead of a
        # single blocking shutil.copyfile: background warm/prefetch now
        # publishes first_chunk_ready as soon as chunk 1 is on disk so a
        # foreground `x-sk-progressive` viewer can cut-through tail it without
        # waiting for the full 15-18 MB copy. Also enforces client-disconnect
        # aborts when no reader is attached.
        if inflight is not None:
            try:
                local_size = await asyncio.to_thread(os.path.getsize, file_path)
            except OSError:
                local_size = 0
            if local_size > 0:
                inflight.expected_size = local_size
        await asyncio.to_thread(os.makedirs, os.path.dirname(partial_path), exist_ok=True)
        copy_chunk_bytes = _hls_chunk_size_for_key(storage_key or "")
        src_fh = await asyncio.to_thread(open, file_path, "rb", _DISK_WRITE_BATCH_BYTES)
        dst_fh = await asyncio.to_thread(open, partial_path, "wb", _DISK_WRITE_BATCH_BYTES)
        try:
            while True:
                if (
                    should_abort is not None
                    and (inflight is None or inflight.readers <= 0)
                    and await should_abort()
                ):
                    raise _ClientDisconnectedError("client disconnected during local segment copy")
                chunk = await asyncio.to_thread(src_fh.read, copy_chunk_bytes)
                if not chunk:
                    break
                if inflight is not None:
                    await asyncio.to_thread(_write_and_flush_sync, dst_fh, chunk)
                    async with inflight.cond:
                        inflight.bytes_written += len(chunk)
                        if inflight.bytes_written > 0 and not inflight.first_chunk_ready.is_set():
                            inflight.first_chunk_ready.set()
                        inflight.cond.notify_all()
                else:
                    await asyncio.to_thread(dst_fh.write, chunk)
        finally:
            try:
                await asyncio.to_thread(dst_fh.close)
            finally:
                await asyncio.to_thread(src_fh.close)
        return "local_bot_api"
    if storage_key and hasattr(store.client, "note_candidate_token"):
        preferred_token = await _resolve_session_bot_token(storage_key)
        if preferred_token:
            store.client.note_candidate_token(
                preferred_token, file_id=file_id, file_path=file_path
            )
    fh = await asyncio.to_thread(open, partial_path, "wb", _DISK_WRITE_BATCH_BYTES)
    write_buf = bytearray()
    try:
        async def _flush_write_buf() -> None:
            if not write_buf:
                return
            payload = bytes(write_buf)
            write_buf.clear()
            if inflight is not None:
                await asyncio.to_thread(_write_and_flush_sync, fh, payload)
                async with inflight.cond:
                    inflight.bytes_written += len(payload)
                    if inflight.bytes_written > 0 and not inflight.first_chunk_ready.is_set():
                        inflight.first_chunk_ready.set()
                    inflight.cond.notify_all()
            else:
                await asyncio.to_thread(fh.write, payload)

        stream_chunk_bytes = _hls_chunk_size_for_key(storage_key or "")
        async for chunk in _iter_telegram_stream(
            store.client,
            file_path,
            chunk_size=stream_chunk_bytes,
            file_id=file_id,
            expected_size=expected_size,
        ):
            if (
                should_abort is not None
                and (inflight is None or inflight.readers <= 0)
                and await should_abort()
            ):
                raise _ClientDisconnectedError("client disconnected during cold segment download")
            if chunk:
                write_buf.extend(chunk)
                if inflight is not None:
                    if inflight.bytes_written == 0:
                        known_cl = (
                            store.client.known_file_size(file_id)
                            if file_id and hasattr(store.client, "known_file_size")
                            else None
                        )
                        if known_cl is not None and known_cl > 0:
                            inflight.expected_size = known_cl
                        # Flush chunk 1 immediately so joining cut-through readers start at min TTFB.
                        await _flush_write_buf()
                    else:
                        live_threshold = max(_INFLIGHT_LIVE_FLUSH_BYTES, stream_chunk_bytes)
                        threshold = (
                            live_threshold
                            if (inflight.readers > 0 or inflight.bytes_written < _INFLIGHT_HEAD_BYTES)
                            else _DISK_WRITE_BATCH_BYTES
                        )
                        if len(write_buf) >= threshold:
                            await _flush_write_buf()
                elif len(write_buf) >= _DISK_WRITE_BATCH_BYTES:
                    await _flush_write_buf()
        if write_buf:
            await _flush_write_buf()
    finally:
        await asyncio.to_thread(fh.close)
    return "telegram_http"


async def _prefetch_next(
    key: str,
    n: int,
    store: TelegramStorage,
    settings: Settings,
    *,
    seg_range: tuple[int, int] | str | None = None,
):
    current_idx = _parse_segment_index(key)
    if current_idx is None:
        return

    bounds = _parse_range_bounds(seg_range)
    prefix = store.prefix_of(key)
    async with session_scope() as session:
        stmt = (
            select(TelegramObject.storage_key)
            .where(
                storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                TelegramObject.storage_key > key,
                TelegramObject.state == "uploaded",
            )
            .order_by(TelegramObject.storage_key)
            .limit(n)
        )
        res = await session.execute(stmt)
        raw_next_keys = res.scalars().all()

    if bounds is not None:
        s_lo, s_hi = bounds
        next_keys = [
            k
            for k in raw_next_keys
            if (parsed := _parse_segment_index(k)) is not None and s_lo <= parsed[0] <= s_hi
        ]
    else:
        next_keys = list(raw_next_keys)

    for k in next_keys:
        c_path = store.cache_path_for(k)
        if await asyncio.to_thread(os.path.exists, c_path):
            continue

        async def do_prefetch(target_key: str):
            partial_path: str | None = None
            bg_sem = _get_bg_media_semaphore()
            await _wait_for_active_seeks(prefix)
            await _wait_for_foreground_idle()
            async with bg_sem, _KeyLock(target_key):
                target_c_path = store.cache_path_for(target_key)
                if await asyncio.to_thread(os.path.exists, target_c_path):
                    return
                inflight: _InFlightSegment | None = None
                try:
                    obj = _get_cached_tg_obj(store, target_key)
                    if obj is None:
                        async with session_scope() as session:
                            stmt2 = select(TelegramObject).where(TelegramObject.storage_key == target_key)
                            res2 = await session.execute(stmt2)
                            obj = res2.scalar_one_or_none()
                        if obj is not None:
                            _remember_tg_obj(store, obj)
                    if not obj or not obj.file_id:
                        return

                    await asyncio.to_thread(os.makedirs, os.path.dirname(target_c_path), exist_ok=True)
                    partial_path = f"{target_c_path}.{uuid.uuid4().hex}.partial"
                    inflight = _InFlightSegment(
                        key=target_key,
                        partial_path=partial_path,
                        cache_path=target_c_path,
                        store=store,
                        settings=settings,
                        expected_size=obj.size_bytes,
                        has_bg_owner=True,
                        owner_task=asyncio.current_task(),
                    )
                    _INFLIGHT_SEGMENTS[target_key] = inflight

                    file_path = await get_or_refresh_file_path(obj, store.client, settings)
                    await _write_source_to_partial(
                        store,
                        file_path,
                        partial_path,
                        storage_key=target_key,
                        file_id=obj.file_id,
                        expected_size=obj.size_bytes,
                        inflight=inflight,
                    )
                    if obj.size_bytes > 0:
                        prefetched_size = await asyncio.to_thread(os.path.getsize, partial_path)
                        if prefetched_size != obj.size_bytes:
                            raise _SegmentSizeMismatchError(
                                f"incomplete prefetched segment ({prefetched_size}/{obj.size_bytes} bytes)"
                            )
                    async with inflight.cond:
                        inflight.writer_done = True
                        inflight.first_chunk_ready.set()
                        inflight.cond.notify_all()
                    await _settle_inflight_partial(inflight)
                except asyncio.CancelledError as cancel_exc:
                    if inflight is not None:
                        async with inflight.cond:
                            inflight.error = cancel_exc
                            inflight.writer_done = True
                            inflight.first_chunk_ready.set()
                            inflight.cond.notify_all()
                        await _settle_inflight_partial(inflight)
                    elif partial_path and await asyncio.to_thread(os.path.exists, partial_path):
                        try:
                            await asyncio.to_thread(os.remove, partial_path)
                        except Exception:
                            pass
                    raise
                except Exception as ex:
                    log.warning("telegram.prefetch_failed", key=target_key, error=_mask_string(str(ex)))
                    if inflight is not None:
                        async with inflight.cond:
                            inflight.error = ex
                            inflight.writer_done = True
                            inflight.first_chunk_ready.set()
                            inflight.cond.notify_all()
                        await _settle_inflight_partial(inflight)
                    elif partial_path and await asyncio.to_thread(os.path.exists, partial_path):
                        try:
                            await asyncio.to_thread(os.remove, partial_path)
                        except Exception:
                            pass

        task = asyncio.create_task(do_prefetch(k))
        _track_prefetch_task(prefix, task)


async def _download_key_to_cache(
    store: TelegramStorage,
    key: str,
    settings: Settings,
    prefetched_obj: TelegramObject | None = None,
    *,
    prefetched_file_path: str | None = None,
    refresh_file_path: bool = False,
    should_abort: Callable[[], Awaitable[bool]] | None = None,
) -> None:
    """Download one segment from Telegram into the disk cache if not already present."""
    cache_path = store.cache_path_for(key)
    if await asyncio.to_thread(os.path.exists, cache_path):
        log.debug("playback.cache_fill_skipped", key=key, outcome="already_cached")
        return
    started = time.perf_counter()
    is_thumb_r2 = is_r2_thumbnail_key(key)
    obj = prefetched_obj
    if not is_thumb_r2:
        if obj is None:
            obj = _get_cached_tg_obj(store, key)
        if obj is None:
            async with session_scope() as session:
                obj = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key == key)
                    )
                ).scalar_one_or_none()
            if obj is not None:
                _remember_tg_obj(store, obj)
        if not obj or not obj.file_id:
            return

    async with _KeyLock(key):
        if await asyncio.to_thread(os.path.exists, cache_path):
            log.debug("playback.cache_fill_skipped", key=key, outcome="filled_by_concurrent_request")
            return
        if is_thumb_r2:
            await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
            r2_partial = cache_path + ".r2.partial"
            try:
                if await fetch_r2_thumbnail_to_file(settings, key, r2_partial):
                    await _finalize_cache_file(r2_partial, cache_path, store, settings)
                    log.info("playback.cache_fill_r2_hit", key=key)
                    return
            except Exception as exc:  # noqa: BLE001
                log.debug("playback.cache_fill_r2_fallback", key=key, err=str(exc))
            finally:
                if await asyncio.to_thread(os.path.exists, r2_partial):
                    try:
                        await asyncio.to_thread(os.remove, r2_partial)
                    except OSError:
                        pass
            if obj is None:
                obj = _get_cached_tg_obj(store, key)
            if obj is None:
                async with session_scope() as session:
                    obj = (
                        await session.execute(
                            select(TelegramObject).where(TelegramObject.storage_key == key)
                        )
                    ).scalar_one_or_none()
                if obj is not None:
                    _remember_tg_obj(store, obj)
            if not obj or not obj.file_id:
                return
        is_hls_key = os.path.splitext(key)[1].lower() in _HLS_SEG_EXTS
        partial_path = (
            f"{cache_path}.{uuid.uuid4().hex}.partial" if is_hls_key else (cache_path + ".partial")
        )
        inflight: _InFlightSegment | None = None
        if is_hls_key:
            inflight = _InFlightSegment(
                key=key,
                partial_path=partial_path,
                cache_path=cache_path,
                store=store,
                settings=settings,
                expected_size=obj.size_bytes,
                has_bg_owner=should_abort is None,
                owner_task=asyncio.current_task(),
            )
            _INFLIGHT_SEGMENTS[key] = inflight
        await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)

        try:
            if prefetched_file_path is not None:
                file_path = prefetched_file_path
            else:
                try:
                    file_path = await get_or_refresh_file_path(
                        obj, store.client, settings, force_refresh=refresh_file_path
                    )
                except Exception as exc:
                    raise _FilePathResolveError(exc) from exc
            source = await _write_source_to_partial(
                store,
                file_path,
                partial_path,
                storage_key=key,
                file_id=obj.file_id,
                expected_size=obj.size_bytes,
                should_abort=should_abort,
                inflight=inflight,
            )
            if obj.size_bytes > 0:
                partial_size = await asyncio.to_thread(os.path.getsize, partial_path)
                if partial_size != obj.size_bytes:
                    tg_size = (
                        store.client.known_file_size(obj.file_id)
                        if refresh_file_path and hasattr(store.client, "known_file_size")
                        else None
                    )
                    if tg_size is not None and partial_size == tg_size and partial_size > 0:
                        log.warning(
                            "telegram.segment_size_reconciled",
                            key=key,
                            db_size=obj.size_bytes,
                            telegram_size=partial_size,
                        )
                        obj.size_bytes = partial_size
                        _persist_size_bytes_bg(obj, partial_size)
                    else:
                        raise _SegmentSizeMismatchError(
                            f"incomplete segment ({partial_size}/{obj.size_bytes} bytes)"
                        )
            if inflight is not None:
                async with inflight.cond:
                    inflight.writer_done = True
                    inflight.first_chunk_ready.set()
                    inflight.cond.notify_all()
                await _settle_inflight_partial(inflight)
            else:
                await _finalize_cache_file(partial_path, cache_path, store, settings)
        except BaseException as exc:
            if inflight is not None:
                async with inflight.cond:
                    inflight.error = exc
                    inflight.writer_done = True
                    inflight.first_chunk_ready.set()
                    inflight.cond.notify_all()
                await _settle_inflight_partial(inflight)
            elif await asyncio.to_thread(os.path.exists, partial_path):
                try:
                    await asyncio.to_thread(os.remove, partial_path)
                except OSError:
                    pass
            raise
        final_size = (
            await asyncio.to_thread(os.path.getsize, cache_path)
            if await asyncio.to_thread(os.path.exists, cache_path)
            else (inflight.bytes_written if inflight is not None else 0)
        )
        log.info(
            "playback.cache_fill_complete",
            key=key,
            source=source,
            size_bytes=final_size,
            duration_ms=round((time.perf_counter() - started) * 1000, 1),
        )


async def warm_playback_cache(
    store: TelegramStorage,
    manifest_key: str,
    settings: Settings,
    max_segments: int | None = None,
) -> None:
    """Warm the VOD's opening window so Caddy serves initial playback straight
    from disk while leaving seek/cold segments free from background contention."""
    prefix = store.prefix_of(manifest_key)
    is_hover_prefetch = max_segments is not None and max_segments <= 2
    if max_segments is None:
        try:
            default_prewarm_target = int(
                getattr(settings, "telegram_post_finalize_prewarm_max_segments", 8)
            )
        except (TypeError, ValueError):
            default_prewarm_target = 8
        effective_target = max(0, default_prewarm_target)
    else:
        effective_target = max(0, int(max_segments))

    # Real video open (not a card hover prefetch): ALWAYS drop stale warm/
    # prefetch/seek jobs from previously viewed recordings BEFORE checking if a
    # smaller hover-prefetch task already exists for this prefix.
    if not is_hover_prefetch:
        _cancel_stale_background_tasks(prefix)
    else:
        # Card hover prefetch: cancel stale hover tasks for OTHER cards so moving
        # across a recording grid never queues multiple concurrent Telegram pulls,
        # without disrupting an actively playing recording's warm task.
        current = asyncio.current_task()
        for pfx in list(_PLAYBACK_WARM_TASKS.keys()):
            if pfx != prefix and _PLAYBACK_WARM_TARGETS.get(pfx, 60) <= 2:
                stale = _PLAYBACK_WARM_TASKS.pop(pfx, None)
                _PLAYBACK_WARM_TARGETS.pop(pfx, None)
                _cancel_task_if_safe(stale, current)

    existing = _PLAYBACK_WARM_TASKS.get(prefix)
    if existing and not existing.done():
        prev_target = _PLAYBACK_WARM_TARGETS.get(prefix, 60)
        if not is_hover_prefetch and prev_target < effective_target:
            # Upgrade an in-flight hover prefetch into a full opening warm window.
            _PLAYBACK_WARM_TASKS.pop(prefix, None)
            _PLAYBACK_WARM_TARGETS.pop(prefix, None)
            _cancel_task_if_safe(existing, asyncio.current_task())
        else:
            return

    async def _runner() -> None:
        try:
            async with session_scope() as session:
                # Only the opening window is selected below; fetching every
                # segment row of a multi-hour recording on each open held a
                # pool connection for a thousands-row scan (round-2 audit).
                objects = (
                    await session.execute(
                        select(TelegramObject)
                        .where(
                            storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                            TelegramObject.state == "uploaded",
                        )
                        .order_by(TelegramObject.storage_key)
                        .limit(max(effective_target * 2, effective_target + 8))
                    )
                ).scalars().all()
                init_candidates = (
                    await session.execute(
                        select(TelegramObject)
                        .where(
                            storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/init"),
                            TelegramObject.state == "uploaded",
                        )
                        .order_by(TelegramObject.storage_key)
                        .limit(8)
                    )
                ).scalars().all()
            init_objects = [
                o for o in init_candidates if is_safe_hls_init(os.path.basename(o.storage_key))
            ]

            if not objects:
                return
            for obj in objects:
                _remember_tg_obj(store, obj)
            for init_obj in init_objects:
                _remember_tg_obj(store, init_obj)

            # In full R2 mode the edge Worker serves mirrored segments directly
            # from R2, so warming them onto the VPS cache would compete for
            # origin CPU/bandwidth with zero viewer benefit.
            if _r2_full_serve_enabled(settings):
                mirrored = await _mirrored_storage_keys(
                    store,
                    [o.storage_key for o in objects]
                    + [o.storage_key for o in init_objects],
                )
                if mirrored:
                    objects = [o for o in objects if o.storage_key not in mirrored]
                    init_objects = [o for o in init_objects if o.storage_key not in mirrored]
                    if not objects:
                        return

            if max_segments is not None:
                # Explicit bounded window (tests / callers that need one).
                selected = objects[:max_segments]
                selected_bytes = sum(o.size_bytes or 0 for o in selected)
            else:
                # Warm up to `telegram_post_finalize_prewarm_max_segments`
                # opening segments (default 8, ~80s) without exhausting 60% of
                # disk or contending with user seeks into later hours.
                budget = int(settings.telegram_cache_max_gb * (1024 ** 3) * 0.6)
                selected = []
                selected_bytes = 0
                for obj in objects[:effective_target]:
                    size = obj.size_bytes or 0
                    if selected and selected_bytes + size > budget:
                        break
                    selected.append(obj)
                    selected_bytes += size

            if not selected:
                return

            bg_sem = _get_bg_media_semaphore()

            async def one(target_obj: TelegramObject, *, is_head: bool = False) -> None:
                if not is_head:
                    await _wait_for_active_seeks(prefix)
                    await _wait_for_foreground_idle()
                    async with bg_sem:
                        await _wait_for_active_seeks(prefix)
                        await _wait_for_foreground_idle()
                        try:
                            await _download_key_to_cache(
                                store, target_obj.storage_key, settings, prefetched_obj=target_obj
                            )
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            log.debug("playback.warm_one_failed", key=target_obj.storage_key, error=_mask_string(str(exc)))
                    return
                try:
                    await _download_key_to_cache(
                        store, target_obj.storage_key, settings, prefetched_obj=target_obj
                    )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log.debug("playback.warm_one_failed", key=target_obj.storage_key, error=_mask_string(str(exc)))

            async def _warm_manifest() -> None:
                manifest_cache_path = store.cache_path_for(manifest_key)
                if await asyncio.to_thread(os.path.exists, manifest_cache_path):
                    return
                try:
                    await _load_clean_manifest_body(store, manifest_key, settings)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log.debug("playback.warm_manifest_failed", key=manifest_key, error=_mask_string(str(exc)))

            # Warm manifest first so player gets playlist immediately, then CMAF init.mp4 (if any),
            # then seg_0 alone (yielding to foreground/bg_sem for speculative hover prefetches),
            # then trailing segments sequentially through the global background gate.
            await _warm_manifest()
            for init_obj in init_objects:
                await one(init_obj, is_head=not is_hover_prefetch)
            await one(selected[0], is_head=not is_hover_prefetch)
            for obj in selected[1:]:
                await one(obj, is_head=False)

            log.info(
                "playback.warm_done",
                prefix=prefix,
                segments=len(selected),
                bytes=selected_bytes,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("playback.warm_failed", prefix=prefix, error=_mask_string(str(exc)))
        finally:
            if _PLAYBACK_WARM_TASKS.get(prefix) is asyncio.current_task():
                _PLAYBACK_WARM_TASKS.pop(prefix, None)
                _PLAYBACK_WARM_TARGETS.pop(prefix, None)

    task = asyncio.create_task(_runner())
    _PLAYBACK_WARM_TASKS[prefix] = task
    _PLAYBACK_WARM_TARGETS[prefix] = effective_target


async def warm_seek_cache(
    store: TelegramStorage,
    manifest_key: str,
    settings: Settings,
    target_segment: int,
    window: int = 3,
) -> None:
    """Prioritize the seek destination, then warm the next few segments."""
    window = max(0, int(window))
    prefix = store.prefix_of(manifest_key)
    task_key = (
        f"{prefix}:seek:{target_segment}:hover"
        if window == 0
        else f"{prefix}:seek:{target_segment}"
    )

    existing = _SEEK_WARM_TASKS.get(task_key)
    if existing and not existing.done():
        return

    current_task = asyncio.current_task()
    if window > 0:
        _cancel_stale_background_tasks(
            prefix,
            cancel_same_prefix_prefetch=True,
            protect_target=(prefix, target_segment),
        )
        pb_task = _PLAYBACK_WARM_TASKS.pop(prefix, None)
        _PLAYBACK_WARM_TARGETS.pop(prefix, None)
        if not _task_owns_target_inflight(pb_task, prefix, target_segment):
            _cancel_task_if_safe(pb_task, current_task)
        same_hover = f"{prefix}:seek:{target_segment}:hover"
        for active_key in list(_SEEK_WARM_TASKS.keys()):
            if active_key not in (task_key, same_hover) and active_key.startswith(f"{prefix}:seek:"):
                stale_task = _SEEK_WARM_TASKS.pop(active_key, None)
                if not _task_owns_target_inflight(stale_task, prefix, target_segment):
                    _cancel_task_if_safe(stale_task, current_task)
    else:
        for active_key in list(_SEEK_WARM_TASKS.keys()):
            if (
                active_key != task_key
                and active_key.startswith(f"{prefix}:seek:")
                and active_key.endswith(":hover")
            ):
                stale_task = _SEEK_WARM_TASKS.pop(active_key, None)
                _cancel_task_if_safe(stale_task, current_task)

    async def _runner() -> None:
        try:
            start_idx = target_segment
            end_idx = target_segment + window

            if window == 0:
                await _wait_for_foreground_idle()

            async with session_scope() as session:
                # Lấy segment theo khoảng index: seg_%05d format nên thứ tự
                # từ điển trùng thứ tự số (zero-padded 5 chữ số).
                seg_start = f"{prefix}/seg_{start_idx:05d}"
                seg_end = f"{prefix}/seg_{end_idx:05d}z"
                objects = (
                    await session.execute(
                        select(TelegramObject)
                        .where(
                            TelegramObject.storage_key >= seg_start,
                            TelegramObject.storage_key <= seg_end,
                            storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                            TelegramObject.state == "uploaded",
                        )
                        .order_by(TelegramObject.storage_key)
                        .limit((window + 1) * 2)
                    )
                ).scalars().all()

            # Put the requested destination first so it gets warmed before
            # surrounding look-ahead segments.
            objects.sort(
                key=lambda obj: (
                    0 if (_parse_segment_index(obj.storage_key) or (-1,))[0] == target_segment else 1,
                    0 if (_parse_segment_index(obj.storage_key) or (-1,))[0] >= target_segment else 1,
                    obj.storage_key,
                )
            )

            if not objects:
                return
            for obj in objects:
                _remember_tg_obj(store, obj)

            mirrored: set[str] = set()
            if _r2_full_serve_enabled(settings):
                mirrored = await _mirrored_storage_keys(
                    store, [o.storage_key for o in objects]
                )

            # Lọc ra các segment chưa có trong cache (và chưa có trên R2 khi full mode)
            to_warm = []
            for obj in objects:
                if obj.storage_key in mirrored:
                    continue
                c_path = store.cache_path_for(obj.storage_key)
                if not await asyncio.to_thread(os.path.exists, c_path):
                    to_warm.append(obj)

            if not to_warm:
                log.debug("seek.warm_all_cached", prefix=prefix, target=target_segment)
                return

            seek_sem = _get_seek_warm_semaphore()

            async def one(target_obj: TelegramObject) -> None:
                # Target segment (`to_warm[0]`) runs first (joining or feeding foreground
                # cut-through via `_InFlightSegment` / `_KeyLock`), and look-ahead segments
                # (`to_warm[1:]`) run strictly sequentially AFTER `to_warm[0]` completes,
                # preventing concurrent Telegram bandwidth & 0.75-vCPU TLS contention
                # without stalling when an older foreground stream holds `_ForegroundMediaGuard`.
                try:
                    async with seek_sem:
                        await _download_key_to_cache(
                            store, target_obj.storage_key, settings, prefetched_obj=target_obj
                        )
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    log.debug("seek.warm_one_failed", key=target_obj.storage_key, error=str(exc))

            # Complete the exact target seek segment first so playback resumes
            # immediately, then warm look-ahead segments sequentially (seg_N+1 gets
            # 100% bandwidth first and uses half the peak CPU/RAM on a 2 vCPU / 1 GB VPS).
            await one(to_warm[0])
            for o in to_warm[1:]:
                await one(o)
            log.info("seek.warm_done", prefix=prefix, target=target_segment, warmed=len(to_warm))
        except Exception as exc:  # noqa: BLE001
            log.warning("seek.warm_failed", prefix=prefix, target=target_segment, error=str(exc))
        finally:
            if _SEEK_WARM_TASKS.get(task_key) is asyncio.current_task():
                _SEEK_WARM_TASKS.pop(task_key, None)

    task = asyncio.create_task(_runner())
    _SEEK_WARM_TASKS[task_key] = task


async def warm_ahead_cache(
    store: TelegramStorage,
    manifest_key: str,
    settings: Settings,
    target_segment: int,
    window: int = 3,
) -> None:
    """Non-cancelling continuous playhead lookahead warm.

    Eliminates the prefetch blindspot when Cloudflare R2, Cloudflare Edge Cache,
    or Pingora `tg_cache` serves earlier segments directly (so FastAPI never sees
    those segment requests and `_spawn_prefetch_next` cannot fire). Unlike
    `warm_seek_cache`, this never cancels active opening/seek warm tasks and stays
    strictly bounded by the 1-slot global background gate on a 2 vCPU / 1 GB VPS.
    """
    window = max(0, min(6, int(window)))
    prefix = store.prefix_of(manifest_key)
    start_idx = max(0, int(target_segment))
    end_idx = start_idx + window

    # Drop background warm/seek/prefetch work from previously viewed videos
    # without touching any active opening/seek/prefetch tasks for THIS video.
    _cancel_stale_background_tasks(prefix)

    existing_entry = _AHEAD_WARM_TASKS.get(prefix)
    if existing_entry is not None:
        active_start, active_task = existing_entry
        if not active_task.done():
            if active_start <= start_idx <= active_start + 2:
                return
            if start_idx < active_start or start_idx > active_start + 4:
                _AHEAD_WARM_TASKS.pop(prefix, None)
                _cancel_task_if_safe(active_task, asyncio.current_task())
        else:
            _AHEAD_WARM_TASKS.pop(prefix, None)

    async def _runner() -> None:
        try:
            async with session_scope() as session:
                seg_start = f"{prefix}/seg_{start_idx:05d}"
                seg_end = f"{prefix}/seg_{end_idx:05d}z"
                objects = (
                    await session.execute(
                        select(TelegramObject)
                        .where(
                            TelegramObject.storage_key >= seg_start,
                            TelegramObject.storage_key <= seg_end,
                            storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                            TelegramObject.state == "uploaded",
                        )
                        .order_by(TelegramObject.storage_key)
                        .limit((window + 1) * 2)
                    )
                ).scalars().all()

            if not objects:
                return
            for obj in objects:
                _remember_tg_obj(store, obj)

            mirrored: set[str] = set()
            if _r2_full_serve_enabled(settings):
                mirrored = await _mirrored_storage_keys(
                    store, [o.storage_key for o in objects]
                )

            to_warm = []
            for obj in objects:
                if obj.storage_key in mirrored:
                    continue
                c_path = store.cache_path_for(obj.storage_key)
                if not await asyncio.to_thread(os.path.exists, c_path):
                    to_warm.append(obj)

            if not to_warm:
                return

            bg_sem = _get_bg_media_semaphore()
            for obj in to_warm:
                await _wait_for_active_seeks(prefix)
                await _wait_for_foreground_idle()
                async with bg_sem:
                    await _wait_for_active_seeks(prefix)
                    await _wait_for_foreground_idle()
                    try:
                        await _download_key_to_cache(
                            store, obj.storage_key, settings, prefetched_obj=obj
                        )
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:  # noqa: BLE001
                        log.debug(
                            "playback.ahead_warm_one_failed",
                            key=obj.storage_key,
                            error=_mask_string(str(exc)),
                        )
            log.debug(
                "playback.ahead_warm_done",
                prefix=prefix,
                target=start_idx,
                warmed=len(to_warm),
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.debug("playback.ahead_warm_failed", prefix=prefix, error=_mask_string(str(exc)))
        finally:
            cur = _AHEAD_WARM_TASKS.get(prefix)
            if cur is not None and cur[1] is asyncio.current_task():
                _AHEAD_WARM_TASKS.pop(prefix, None)

    task = asyncio.create_task(_runner())
    _AHEAD_WARM_TASKS[prefix] = (start_idx, task)
    _track_prefetch_task(prefix, task)


async def warm_export_cache(
    store: TelegramStorage,
    manifest_key: str,
    settings: Settings,
    on_progress=None,
    *,
    seg_range: tuple[int, int] | None = None,
) -> tuple[int, int]:
    """Tai truoc TOAN BO segment cua mot ban ghi ve cache, chay song song.

    Truoc day ffmpeg tu keo tung segment qua vong HTTP loopback theo dung
    thu tu playlist: mot segment mot luot, moi luot la mot chuyen di ra
    Telegram va quay ve. Voi ban ghi 40 segment thi do tre mang duoc cong
    don 40 lan, va thanh tien do dung yen o 0% vi ffmpeg chua giai ma duoc
    giay nao. Ham nay keo song song truoc, sau do ffmpeg chi con doc dia.
    """
    prefix = store.prefix_of(manifest_key)
    bounds = _parse_range_bounds(seg_range)
    async with session_scope() as session:
        stmt = (
            select(TelegramObject)
            .where(
                storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                TelegramObject.state == "uploaded",
            )
            .order_by(TelegramObject.storage_key)
        )
        all_objects = (await session.execute(stmt)).scalars().all()
        init_rows = (
            await session.execute(
                select(TelegramObject)
                .where(
                    storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/init"),
                    TelegramObject.state == "uploaded",
                )
                .order_by(TelegramObject.storage_key)
            )
        ).scalars().all()
    init_objects = [
        o for o in init_rows if is_safe_hls_init(os.path.basename(o.storage_key))
    ]
    if bounds is not None:
        s_lo, s_hi = bounds
        objects = [
            obj
            for obj in all_objects
            if (parsed := _parse_segment_index(obj.storage_key)) is not None
            and s_lo <= parsed[0] <= s_hi
        ]
    else:
        objects = list(all_objects)
    if not objects:
        return 0, 0

    for init_obj in init_objects:
        try:
            await _download_key_to_cache(
                store, init_obj.storage_key, settings, prefetched_obj=init_obj
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("export.warm_init_failed", key=init_obj.storage_key, error=str(exc))

    # Khong bao gio keo ve nhieu hon 75% tran cache, neu khong chinh cac
    # segment vua tai se day nhau ra khoi cache truoc khi ffmpeg kip doc.
    budget = int(settings.telegram_cache_max_gb * (1024 ** 3) * 0.75)
    selected: list[TelegramObject] = []
    running = 0
    for obj in objects:
        running += int(obj.size_bytes or 0)
        if selected and running > budget:
            break
        selected.append(obj)

    total = len(selected)
    done = 0
    counter_lock = asyncio.Lock()
    slots = asyncio.Semaphore(max(1, settings.export_prewarm_concurrency))

    async def one(target_obj: TelegramObject) -> None:
        nonlocal done
        async with slots:
            try:
                await _download_key_to_cache(
                    store, target_obj.storage_key, settings, prefetched_obj=target_obj
                )
            except Exception as exc:  # noqa: BLE001
                # Khong dung ca ban export vi mot segment loi: ffmpeg van co
                # the tu keo lai segment do qua duong HTTP cu.
                log.warning("export.warm_failed", key=target_obj.storage_key, error=str(exc))
            finally:
                async with counter_lock:
                    done += 1
                    if on_progress is not None:
                        try:
                            on_progress(done, total)
                        except Exception:  # noqa: BLE001
                            pass

    await asyncio.gather(*(one(o) for o in selected))
    log.info("export.warm_done", prefix=prefix, segments=total)
    return done, total


def _read_text_sync(path: str) -> str:
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def _write_text_sync(path: str, content: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)


async def _synthesize_manifest_body(
    store: TelegramStorage,
    key: str,
    settings: Settings,
    cache_path: str,
    *,
    persist_cache: bool = True,
) -> str:
    """Tự dựng playlist VOD khi object index.m3u8 bị mất (upload lỗi/node chết).

    Chỉ quét các segment (`seg_%`) ngay trong SQL, không kéo thumbnail/part lộn xộn
    về app; duration mỗi segment được suy từ duration của RecordingFile vì giá trị
    #EXTINF thật chỉ tồn tại trong file manifest đã mất.
    """
    prefix = key.rsplit("/", 1)[0]
    basename = key.rsplit("/", 1)[-1]
    async with session_scope() as session:
        rf = (
            await session.execute(
                select(RecordingFile).where(RecordingFile.storage_key == key).limit(1)
            )
        ).scalar_one_or_none()
        if rf is None and not basename.lower().startswith("clip_"):
            sid = _session_uuid_from_key(key)
            if sid is not None:
                rf = (
                    await session.execute(
                        select(RecordingFile)
                        .where(RecordingFile.session_id == sid)
                        .order_by(RecordingFile.start_seg_idx.is_not(None), RecordingFile.created_at.asc())
                        .limit(1)
                    )
                ).scalar_one_or_none()
        if basename.lower().startswith("clip_") and rf is None:
            raise HTTPException(status_code=404, detail="Clip recording manifest not found")

        seg_keys = list(
            (
                await session.execute(
                    select(TelegramObject.storage_key).where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                        TelegramObject.state == "uploaded",
                        TelegramObject.file_id.isnot(None),
                    )
                )
            )
            .scalars()
            .all()
        )
        init_keys = list(
            (
                await session.execute(
                    select(TelegramObject.storage_key)
                    .where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/init"),
                        TelegramObject.state == "uploaded",
                        TelegramObject.file_id.isnot(None),
                    )
                    .order_by(TelegramObject.storage_key)
                )
            )
            .scalars()
            .all()
        )
    if rf is not None and rf.start_seg_idx is not None and rf.end_seg_idx is not None:
        seg_keys = [
            k
            for k in seg_keys
            if (p_idx := _parse_segment_index(k)) is not None
            and rf.start_seg_idx <= p_idx[0] <= rf.end_seg_idx
        ]
    if not seg_keys:
        raise HTTPException(status_code=404, detail="Manifest not found in DB")

    # Tên file dạng seg_%05d.ts (zero-padded) nên thứ tự từ điển trùng thứ tự số;
    # segment bị split (seg_00042_p00.ts) vẫn đứng đúng sau seg_00042.ts.
    def seg_sort_key(storage_key: str):
        parsed = _parse_segment_index(storage_key)
        if parsed:
            return (parsed[0], parsed[1])
        return (0, storage_key)

    seg_keys.sort(key=seg_sort_key)

    target_duration = 10
    duration_per_seg = 6.0
    try:
        if rf and rf.duration_seconds and rf.duration_seconds > 0 and len(seg_keys) > 0:
            duration_per_seg = max(1.0, round(rf.duration_seconds / len(seg_keys), 3))
            target_duration = max(10, int(math.ceil(duration_per_seg)))
    except Exception:  # noqa: BLE001
        pass

    is_fmp4 = any(k.lower().endswith(".m4s") for k in seg_keys)
    init_names = [
        os.path.basename(k) for k in init_keys if is_safe_hls_init(os.path.basename(k))
    ]
    chosen_init = (
        "init.mp4"
        if "init.mp4" in init_names
        else (init_names[0] if init_names else None)
    )
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7" if is_fmp4 else "#EXT-X-VERSION:3",
        f"#EXT-X-TARGETDURATION:{target_duration}",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ]
    if is_fmp4:
        lines.append("#EXT-X-INDEPENDENT-SEGMENTS")
        if chosen_init:
            lines.append(f'#EXT-X-MAP:URI="{chosen_init}"')
    for storage_key in seg_keys:
        lines.append(f"#EXTINF:{duration_per_seg:.3f},")
        lines.append(os.path.basename(storage_key))
    lines.append("#EXT-X-ENDLIST")
    body = "\n".join(lines) + "\n"

    if persist_cache:
        partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
        try:
            await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
            await asyncio.to_thread(_write_text_sync, partial_path, body)
            await asyncio.to_thread(os.replace, partial_path, cache_path)
        except OSError:
            if await asyncio.to_thread(os.path.exists, partial_path):
                try:
                    await asyncio.to_thread(os.remove, partial_path)
                except OSError:
                    pass
    return body


async def _load_manifest_body(store: TelegramStorage, key: str, settings: Settings) -> str:
    """Nội dung thô của manifest: cache đĩa -> _KeyLock -> Telegram/DB (+retry) -> synth fallback.

    Serialized per key with `_KeyLock` so parallel `/media/.../index.m3u8` and
    `/storyboard.vtt` requests share one download instead of racing on `.partial`.
    """
    cache_path = store.cache_path_for(key)
    if await asyncio.to_thread(os.path.exists, cache_path):
        return await asyncio.to_thread(_read_text_sync, cache_path)

    async with _KeyLock(key):
        if await asyncio.to_thread(os.path.exists, cache_path):
            return await asyncio.to_thread(_read_text_sync, cache_path)

        async with session_scope() as session:
            stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
            res = await session.execute(stmt)
            obj = res.scalar_one_or_none()

        if not obj or not obj.file_id:
            if os.path.basename(key) == "master.m3u8":
                # Never synthesize a master playlist from segment rows.
                raise HTTPException(status_code=404, detail="File not found")
            return await _synthesize_manifest_body(store, key, settings, cache_path)

        last_error: Exception | None = None
        refresh_file_path = False
        file_path_refresh_used = False

        for attempt in range(3):
            force_refresh_this_attempt = refresh_file_path
            refresh_file_path = False
            partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
            resolve_failed = False
            try:
                try:
                    file_path = await get_or_refresh_file_path(
                        obj,
                        store.client,
                        settings,
                        force_refresh=force_refresh_this_attempt,
                    )
                except Exception as resolve_exc:  # noqa: BLE001
                    resolve_failed = True
                    raise resolve_exc

                if os.path.isabs(file_path) and await asyncio.to_thread(os.path.exists, file_path):
                    body = await asyncio.to_thread(_read_text_sync, file_path)
                    try:
                        await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
                        await asyncio.to_thread(_write_text_sync, partial_path, body)
                        await asyncio.to_thread(os.replace, partial_path, cache_path)
                    except OSError:
                        if await asyncio.to_thread(os.path.exists, partial_path):
                            try:
                                await asyncio.to_thread(os.remove, partial_path)
                            except OSError:
                                pass
                    return body

                await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
                if hasattr(store.client, "note_candidate_token"):
                    preferred_token = await _resolve_session_bot_token(key)
                    if preferred_token:
                        store.client.note_candidate_token(
                            preferred_token, file_id=obj.file_id, file_path=file_path
                        )

                chunks: list[bytes] = []
                f = await asyncio.to_thread(open, partial_path, "wb")
                try:
                    async for chunk in _iter_telegram_stream(
                        store.client,
                        file_path,
                        chunk_size=None,
                        file_id=obj.file_id,
                        expected_size=obj.size_bytes,
                    ):
                        await asyncio.to_thread(f.write, chunk)
                        chunks.append(chunk)
                finally:
                    await asyncio.to_thread(f.close)
                body = b"".join(chunks).decode("utf-8")
                await asyncio.to_thread(os.replace, partial_path, cache_path)
                return body
            except asyncio.CancelledError:
                if await asyncio.to_thread(os.path.exists, partial_path):
                    try:
                        await asyncio.to_thread(os.remove, partial_path)
                    except OSError:
                        pass
                raise
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                if await asyncio.to_thread(os.path.exists, partial_path):
                    try:
                        await asyncio.to_thread(os.remove, partial_path)
                    except OSError:
                        pass

                upstream_status = (
                    exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
                )
                if (
                    (upstream_status in (403, 404) or isinstance(exc, UnicodeDecodeError))
                    and not file_path_refresh_used
                    and not resolve_failed
                ):
                    refresh_file_path = True
                    file_path_refresh_used = True

                retryable = (
                    not isinstance(exc, TelegramFileTooBigError)
                    and (
                        upstream_status in (403, 404, 408, 425, 429, 500, 502, 503, 504)
                        or isinstance(
                            exc,
                            (httpx.TransportError, OSError, TimeoutError, RuntimeError, UnicodeDecodeError),
                        )
                    )
                )
                retry_delay = min(0.3 * (2**attempt), 1.0)
                log.warning(
                    "telegram.manifest_fetch_retry",
                    key=key,
                    attempt=attempt + 1,
                    stage="resolve" if resolve_failed else "download",
                    upstream_status=upstream_status,
                    force_refreshed_path=force_refresh_this_attempt,
                    retryable=retryable,
                    error_type=type(exc).__name__,
                )
                if attempt < 2 and retryable:
                    await asyncio.sleep(retry_delay)
                elif not retryable:
                    break

        log.warning(
            "telegram.manifest_fetch_failed",
            key=key,
            error_type=type(last_error).__name__ if last_error else "UnknownError",
            error=_mask_string(str(last_error)) if last_error else None,
        )
        if os.path.basename(key) == "master.m3u8":
            raise HTTPException(
                status_code=502,
                detail="Unable to load media manifest",
                headers={"Retry-After": "1"},
            ) from None
        try:
            body = await _synthesize_manifest_body(
                store, key, settings, cache_path, persist_cache=False
            )
            log.info("telegram.manifest_synthesized_fallback", key=key)
            return body
        except HTTPException:
            pass
        except Exception as synth_exc:  # noqa: BLE001
            log.warning(
                "telegram.manifest_synth_fallback_failed",
                key=key,
                error_type=type(synth_exc).__name__,
            )
        raise HTTPException(
            status_code=502,
            detail="Unable to load media manifest",
            headers={"Retry-After": "1"},
        ) from None


def _stat_manifest_key_sync(cache_path: str) -> tuple[str, int, int] | None:
    try:
        st = os.stat(cache_path)
        return (cache_path, st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _build_segment_timeline(body: str) -> tuple[list[float], list[int]]:
    ends: list[float] = []
    indices: list[int] = []
    elapsed = 0.0
    for line_uri, dur in parse_extinf_segments(body):
        filename = line_uri.rsplit("/", 1)[-1].split("?")[0]
        parsed = _parse_segment_index(filename)
        elapsed += dur
        if parsed:
            ends.append(elapsed)
            indices.append(parsed[0])
    return ends, indices


async def _remember_vod_manifest(cache_path: str, body: str) -> None:
    if "#EXT-X-ENDLIST" not in body or manifest_needs_sanitization(body):
        return
    mem_key = await asyncio.to_thread(_stat_manifest_key_sync, cache_path)
    if mem_key is None:
        return
    ends, indices = _build_segment_timeline(body)
    _VOD_MANIFEST_MEM_CACHE[mem_key] = (body, ends, indices)
    _VOD_MANIFEST_MEM_CACHE.move_to_end(mem_key)
    while len(_VOD_MANIFEST_MEM_CACHE) > _VOD_MANIFEST_MEM_CACHE_MAX:
        _VOD_MANIFEST_MEM_CACHE.popitem(last=False)


async def _load_clean_manifest_body(
    store: TelegramStorage, key: str, settings: Settings
) -> str:
    """Load manifest, drop PTS-jump/empty segments, and annotate AV vs audio-only tracks."""
    cache_path = store.cache_path_for(key)
    mem_key = await asyncio.to_thread(_stat_manifest_key_sync, cache_path)
    if mem_key is not None:
        cached_entry = _VOD_MANIFEST_MEM_CACHE.get(mem_key)
        if cached_entry is not None:
            _VOD_MANIFEST_MEM_CACHE.move_to_end(mem_key)
            return cached_entry[0]

    body = await _load_manifest_body(store, key, settings)
    if os.path.basename(key) == "master.m3u8":
        # ABR master playlist: variant lines only. Sanitizer/track-map/
        # duration-sync/synthesize must never touch it.
        return body
    needs_sanitize = manifest_needs_sanitization(body)
    has_endlist = "#EXT-X-ENDLIST" in body
    if not needs_sanitize and (not has_endlist or manifest_has_track_map(body)):
        if has_endlist:
            await _remember_vod_manifest(cache_path, body)
        return body
    if not has_endlist:
        if await _session_still_recording(key):
            return body
        body = ensure_vod_manifest(body)
        has_endlist = True

    prefix = store.prefix_of(key)
    sid = prefix.rsplit("/", 1)[-1]
    rows = []
    try:
        async with session_scope() as session:
            cond = storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_")
            if sid and sid != prefix:
                cond = or_(cond, storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/seg_"))
            rows = (
                await session.execute(
                    select(TelegramObject.storage_key, TelegramObject.size_bytes).where(
                        cond,
                        TelegramObject.state == "uploaded",
                    )
                )
            ).all()
    except Exception:  # noqa: BLE001
        rows = []
    sizes = {
        storage_key.rsplit("/", 1)[-1]: int(size_bytes)
        for storage_key, size_bytes in rows
        if size_bytes is not None
    }
    if not needs_sanitize and not sizes:
        await _remember_vod_manifest(cache_path, body)
        return body
    cleaned = sanitize_vod_manifest(
        body,
        segment_sizes=sizes or None,
        annotate_tracks=has_endlist,
    )
    if cleaned != body:
        before_count = len(parse_extinf_segments(body))
        after_count = len(parse_extinf_segments(cleaned))
        log.info(
            "telegram.manifest_sanitized",
            key=key,
            segments_before=before_count,
            segments_after=after_count,
        )
        if "#EXT-X-ENDLIST" in cleaned:
            repaired_duration = max(1, round(total_hls_duration_seconds(cleaned)))

            async def _sync_manifest_stats() -> None:
                async with session_scope() as session:
                    await session.execute(
                        update(RecordingFile)
                        .where(RecordingFile.storage_key == key)
                        .values(duration_seconds=repaired_duration, segment_count=after_count)
                    )

            try:
                await asyncio.wait_for(_sync_manifest_stats(), timeout=0.5)
            except Exception as exc:  # noqa: BLE001
                log.warning("telegram.manifest_db_sync_failed", key=key, error=str(exc))

            partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
            try:
                await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
                await asyncio.to_thread(_write_text_sync, partial_path, cleaned)
                await asyncio.to_thread(os.replace, partial_path, cache_path)
            except OSError as exc:
                log.warning("telegram.manifest_cache_update_failed", key=key, error=str(exc))
                if await asyncio.to_thread(os.path.exists, partial_path):
                    try:
                        await asyncio.to_thread(os.remove, partial_path)
                    except OSError:
                        pass
    if has_endlist:
        await _remember_vod_manifest(cache_path, cleaned)
    return cleaned


async def segment_index_for_time(
    store: TelegramStorage,
    manifest_key: str,
    settings: Settings,
    time_seconds: float,
    *,
    seg_start: int | None = None,
    seg_end: int | None = None,
) -> int | None:
    """Map player time to segment index; clip-relative time is offset by the
    cumulative duration of segments before seg_start, then clamped to the clip."""
    clip_lo = int(seg_start) if seg_start is not None else None
    clip_hi = int(seg_end) if seg_end is not None else None

    def _clamp(idx):
        if idx is None:
            return None
        if clip_lo is not None:
            idx = max(clip_lo, idx)
        if clip_hi is not None:
            idx = min(clip_hi, idx)
        return idx

    def _clip_offset(ends, indices):
        if clip_lo is None or clip_lo <= 0 or not indices:
            return 0.0
        pos = bisect.bisect_left(indices, clip_lo)
        return ends[pos - 1] if pos > 0 else 0.0

    cache_path = store.cache_path_for(manifest_key)
    mem_key = await asyncio.to_thread(_stat_manifest_key_sync, cache_path)
    if mem_key is not None:
        cached_entry = _VOD_MANIFEST_MEM_CACHE.get(mem_key)
        if cached_entry is not None:
            _VOD_MANIFEST_MEM_CACHE.move_to_end(mem_key)
            _cached_body, ends, indices = cached_entry
            if indices:
                target = time_seconds + _clip_offset(ends, indices)
                pos = bisect.bisect_right(ends, target)
                idx = indices[-1] if pos >= len(indices) else indices[pos]
                return _clamp(idx)

    try:
        body = await _load_clean_manifest_body(store, manifest_key, settings)
    except Exception:  # noqa: BLE001
        return None

    ends = []
    indices = []
    elapsed = 0.0
    last_index = None
    if "#EXTINF:" in body:
        for line_uri, dur in parse_extinf_segments(body):
            filename = line_uri.rsplit("/", 1)[-1].split("?")[0]
            parsed = _parse_segment_index(filename)
            elapsed += dur
            if parsed:
                ends.append(elapsed)
                indices.append(parsed[0])
                last_index = parsed[0]
    if indices:
        target = time_seconds + _clip_offset(ends, indices)
        pos = bisect.bisect_right(ends, target)
        idx = indices[-1] if pos >= len(indices) else indices[pos]
        return _clamp(idx)
    if last_index is not None:
        return _clamp(last_index)

    try:
        prefix = store.prefix_of(manifest_key)
        sid = _session_uuid_from_key(manifest_key)
        async with session_scope() as session:
            rf_row = (
                await session.execute(
                    select(
                        RecordingFile.duration_seconds,
                        RecordingFile.start_seg_idx,
                        RecordingFile.end_seg_idx,
                    )
                    .where(RecordingFile.storage_key == manifest_key)
                    .limit(1)
                )
            ).first()
            if rf_row is None and sid is not None:
                rf_row = (
                    await session.execute(
                        select(
                            RecordingFile.duration_seconds,
                            RecordingFile.start_seg_idx,
                            RecordingFile.end_seg_idx,
                        )
                        .where(RecordingFile.session_id == sid)
                        .limit(1)
                    )
                ).first()
            duration = (rf_row[0] or 0) if rf_row is not None else 0
            seg_lo = rf_row[1] if rf_row is not None else None
            seg_hi = rf_row[2] if rf_row is not None else None
            if seg_lo is not None and seg_hi is not None and seg_hi >= seg_lo:
                n_segs = (seg_hi - seg_lo) + 1
                base_idx = seg_lo
            else:
                n_segs = (
                    await session.execute(
                        select(func.count())
                        .select_from(TelegramObject)
                        .where(
                            storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/seg_"),
                            TelegramObject.state == "uploaded",
                        )
                    )
                ).scalar() or 0
                base_idx = 0
        if n_segs > 0 and duration > 0:
            offset = max(0, min(int(n_segs) - 1, int(time_seconds / duration * n_segs)))
            return _clamp(base_idx + offset)
    except Exception:  # noqa: BLE001
        pass
    return None


def _safe_disposition_filename(key: str) -> str:
    base = os.path.basename(key or "")
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    return cleaned[:128] if cleaned else "recording.bin"


def _signed_cache_control(
    exp: str | None, cap_seconds: int = 604800, *, immutable: bool = True
) -> str:
    """Cache lifetime never outlives the signed URL that authorized it."""
    try:
        remaining = int(exp) - int(time.time()) if exp else 0
    except (TypeError, ValueError):
        remaining = 0
    max_age = max(0, min(cap_seconds, remaining))
    return f"private, max-age={max_age}" + (
        ", immutable" if immutable and max_age > 0 else ""
    )


def _is_plain_mp4_key(key: str) -> bool:
    """True for a downloadable/streamable MP4 (not an fMP4 init segment)."""
    return key.lower().endswith(".mp4") and not is_safe_hls_init(os.path.basename(key))


def _build_media_headers(
    key: str, dl: int, source_label: str, exp: str | None = None
) -> dict[str, str]:
    # A-P9: plain MP4s get a short private cache bounded by the signed exp
    # (same pattern as the local-storage route in media.py), never the 7-day
    # immutable lifetime HLS segments/init/thumbnails use.
    cache_control = (
        _signed_cache_control(exp, 3600, immutable=False)
        if _is_plain_mp4_key(key)
        else _signed_cache_control(exp)
    )
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": cache_control,
        "X-StreamKeeper-Media-Source": source_label,
    }
    if dl:
        headers["Content-Disposition"] = f'attachment; filename="{_safe_disposition_filename(key)}"'
    return headers


def _is_open_ended_zero_range(range_header: str) -> bool:
    """True only for ``Range: bytes=0-`` (whole file, open-ended).

    A-P1: Safari/AVPlayer cold-seek segment fetches use this form; answering
    200 cut-through instead of materializing the whole segment first is legal
    HTTP (a server MAY ignore Range) and the payload is byte-identical to the
    206 body. Bounded (``bytes=0-999``), suffix, offset and multi-range forms
    keep the existing materialize-then-206 path untouched.
    """
    return re.fullmatch(r"bytes\s*=\s*0\s*-\s*", range_header or "", re.IGNORECASE) is not None


def _rewrite_manifest_payload(
    body: str,
    exp: str,
    sig: str,
    seg_range: str | None,
    manifest_name: str | None,
    accept_gzip: bool,
    master: bool = False,
) -> tuple[bytes, bool]:
    """Rewrite + optionally gzip a manifest. Pure CPU work; run via to_thread."""
    rewritten = _rewrite_manifest(
        body, exp, sig, seg_range=seg_range, manifest_name=manifest_name,
        master=master,
    )
    payload = rewritten.encode("utf-8") if isinstance(rewritten, str) else bytes(rewritten)
    if accept_gzip and len(payload) >= 2048:
        return gzip.compress(payload, compresslevel=6), True
    return payload, False


def _rewritten_manifest_cache_get(
    cache_key: tuple[str, str, str, str, str, bytes, bool],
) -> tuple[bytes, bool] | None:
    entry = _REWRITTEN_MANIFEST_CACHE.get(cache_key)
    if entry is None:
        return None
    payload, is_gzipped, exp_unix = entry
    if exp_unix <= int(time.time()):
        _rewritten_manifest_cache_discard(cache_key)
        return None
    _REWRITTEN_MANIFEST_CACHE.move_to_end(cache_key)
    return payload, is_gzipped


def _rewritten_manifest_cache_discard(
    cache_key: tuple[str, str, str, str, str, bytes, bool],
) -> None:
    global _REWRITTEN_MANIFEST_CACHE_BYTES
    entry = _REWRITTEN_MANIFEST_CACHE.pop(cache_key, None)
    if entry is not None:
        _REWRITTEN_MANIFEST_CACHE_BYTES -= len(entry[0])


def _rewritten_manifest_cache_put(
    cache_key: tuple[str, str, str, str, str, bytes, bool],
    payload: bytes,
    is_gzipped: bool,
    exp_unix: int,
) -> None:
    global _REWRITTEN_MANIFEST_CACHE_BYTES
    if (
        exp_unix <= int(time.time())
        or len(payload) > _REWRITTEN_MANIFEST_CACHE_MAX_ENTRY_BYTES
    ):
        return
    _rewritten_manifest_cache_discard(cache_key)
    now = int(time.time())
    # Prune expired grants first so dead entries never crowd out live ones.
    for stale_key in [
        k for k, (_p, _g, stale_exp) in _REWRITTEN_MANIFEST_CACHE.items() if stale_exp <= now
    ]:
        _rewritten_manifest_cache_discard(stale_key)
    _REWRITTEN_MANIFEST_CACHE[cache_key] = (payload, is_gzipped, exp_unix)
    _REWRITTEN_MANIFEST_CACHE_BYTES += len(payload)
    while (
        len(_REWRITTEN_MANIFEST_CACHE) > _REWRITTEN_MANIFEST_CACHE_MAX_ENTRIES
        or _REWRITTEN_MANIFEST_CACHE_BYTES > _REWRITTEN_MANIFEST_CACHE_MAX_BYTES
    ):
        _old_key, (old_payload, _g, _e) = _REWRITTEN_MANIFEST_CACHE.popitem(last=False)
        _REWRITTEN_MANIFEST_CACHE_BYTES -= len(old_payload)


_COLD_SERVE_SLOW_MS = 1500.0


def _log_cold_serve(key: str, source: str, t0: float, **phases: float) -> None:
    """F19: server-side cold-segment TTFB breakdown. total_ms ~= time until the
    response headers are produced (the function awaits first_chunk before returning).
    Logged at WARNING when slow so it stays visible even at LOG_LEVEL=WARNING."""
    total_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    fields = {"key": key, "source": source, "total_ms": total_ms}
    fields.update({name: round(val, 1) for name, val in phases.items()})
    if total_ms >= _COLD_SERVE_SLOW_MS:
        log.warning("playback.cold_serve_slow", **fields)
    else:
        log.info("playback.cold_serve", **fields)


def _spawn_prefetch_next(
    key: str,
    store: TelegramStorage,
    settings: Settings,
    *,
    seg_range: str | tuple[int, int] | None = None,
) -> None:
    if key in _PREFETCH_NEXT_INFLIGHT:
        return
    _PREFETCH_NEXT_INFLIGHT.add(key)
    prefix = store.prefix_of(key)
    bounds = _parse_range_bounds(seg_range)
    if bounds is not None:
        task = asyncio.create_task(
            _prefetch_next(key, settings.telegram_prefetch_segments, store, settings, seg_range=bounds)
        )
    else:
        task = asyncio.create_task(
            _prefetch_next(key, settings.telegram_prefetch_segments, store, settings)
        )
    task.add_done_callback(lambda _t, k=key: _PREFETCH_NEXT_INFLIGHT.discard(k))
    _track_prefetch_task(prefix, task)


async def _serve_cold_hls_cut_through(
    *,
    store: TelegramStorage,
    key: str,
    obj: TelegramObject,
    cache_path: str,
    settings: Settings,
    dl: int,
    media_type: str,
    seg_range: str | None,
    request: Request,
    should_abort: Callable[[], Awaitable[bool]],
    exp: str | None = None,
) -> Response:
    """Stream cold HLS segment bytes to the viewer as soon as chunk 1 arrives from
    Telegram while teeing 1 MiB disk batches into `tg_cache` in parallel.

    Awaits `first_chunk` BEFORE returning HTTP 200 headers so upstream resolve/403/404
    failures still retry cleanly and surface as HTTP 502 instead of truncated 200s.
    """
    _serve_t0 = time.perf_counter()
    _lock_wait_ms = 0.0
    _resolve_ms = 0.0
    _first_chunk_ms = 0.0
    # Fast path: if `warm_seek_cache` / `hover` / prefetch already started downloading
    # this exact segment into `_INFLIGHT_SEGMENTS[key]`, join it as a live tail-reader
    # instead of blocking on `_KeyLock` for the full 15-18 MB store-and-forward download!
    inflight = _INFLIGHT_SEGMENTS.get(key)
    if inflight is not None and not inflight.finalized and not inflight.cleaned:
        inflight.readers += 1
        handed_off_join = False
        try:
            _join_t0 = time.perf_counter()
            await inflight.first_chunk_ready.wait()
            _join_wait_ms = (time.perf_counter() - _join_t0) * 1000.0
            if inflight.bytes_written > 0 and inflight.error is None:
                fg_guard = _ForegroundMediaGuard()
                await fg_guard.__aenter__()
                fh_read = None
                released_join = False
                completed_cleanly = False

                async def _release_join_resources() -> None:
                    nonlocal released_join, fh_read
                    if released_join:
                        return
                    released_join = True

                    async def _cleanup() -> None:
                        nonlocal fh_read
                        try:
                            if fh_read is not None:
                                try:
                                    await asyncio.to_thread(fh_read.close)
                                except Exception:  # noqa: BLE001
                                    pass
                                fh_read = None
                            inflight.readers = max(0, inflight.readers - 1)
                            try:
                                await _settle_inflight_partial(inflight)
                            except Exception as settle_exc:  # noqa: BLE001
                                log.warning(
                                    "telegram.inflight_join_settle_failed",
                                    key=key,
                                    error=str(settle_exc),
                                )
                        finally:
                            await fg_guard.__aexit__(None, None, None)
                            if completed_cleanly and not inflight.prefetch_spawned:
                                inflight.prefetch_spawned = True
                                _spawn_prefetch_next(key, store, settings, seg_range=seg_range)

                    task = asyncio.create_task(_cleanup())
                    _DB_PERSIST_TASKS.add(task)
                    task.add_done_callback(_DB_PERSIST_TASKS.discard)
                    try:
                        await asyncio.shield(task)
                    except asyncio.CancelledError:
                        raise

                last_reader_abort_check = 0.0

                async def _reader_disconnected() -> bool:
                    nonlocal last_reader_abort_check
                    now_mono = time.monotonic()
                    if now_mono - last_reader_abort_check < 0.25:
                        return False
                    last_reader_abort_check = now_mono
                    try:
                        return bool(await request.is_disconnected())
                    except Exception:  # noqa: BLE001
                        return False

                join_chunk_bytes = _hls_chunk_size_for_key(key)

                async def _joined_cut_through_body():
                    nonlocal fh_read, completed_cleanly
                    offset = 0
                    eof_retries = 0
                    try:
                        fh_read = await asyncio.to_thread(open, inflight.partial_path, "rb", 0)
                        while True:
                            available = inflight.bytes_written - offset
                            if available > 0:
                                to_read = min(available, join_chunk_bytes)
                                chunk = await asyncio.to_thread(fh_read.read, to_read)
                                if chunk:
                                    eof_retries = 0
                                    offset += len(chunk)
                                    if not inflight.prefetch_spawned:
                                        # A-P2: start N+1/N+2 look-ahead as soon as
                                        # the first joined chunk flows, not after
                                        # this cold segment finishes downloading.
                                        inflight.prefetch_spawned = True
                                        _spawn_prefetch_next(
                                            key, store, settings, seg_range=seg_range
                                        )
                                    yield chunk
                                    continue
                                eof_retries += 1
                                if eof_retries > 5:
                                    raise OSError(
                                        f"unexpected EOF reading partial segment ({offset}/{inflight.bytes_written})"
                                    )
                                await asyncio.sleep(0.02)
                            if inflight.writer_done:
                                if inflight.bytes_written > offset:
                                    continue
                                if inflight.error is not None:
                                    raise inflight.error
                                if inflight.bytes_written > offset:
                                    raise OSError(
                                        f"incomplete partial segment ({offset}/{inflight.bytes_written})"
                                    )
                                completed_cleanly = True
                                break
                            if await _reader_disconnected():
                                log.debug(
                                    "telegram.segment_cut_through_join_aborted",
                                    key=key,
                                    bytes_sent=offset,
                                )
                                raise _ClientDisconnectedError(
                                    "client disconnected during joined cut-through stream"
                                )
                            async with inflight.cond:
                                if offset >= inflight.bytes_written and not inflight.writer_done:
                                    try:
                                        await asyncio.wait_for(inflight.cond.wait(), timeout=1.0)
                                    except TimeoutError:
                                        pass
                    finally:
                        await _release_join_resources()

                _log_cold_serve(
                    key, "origin-cut-through-join", _serve_t0, join_wait_ms=_join_wait_ms
                )
                handed_off_join = True
                headers = _build_media_headers(key, dl, "origin-cut-through", exp)
                headers.pop("Accept-Ranges", None)
                join_content_length = (
                    inflight.expected_size
                    if inflight.expected_size > 0
                    else (obj.size_bytes or 0)
                )
                if join_content_length > 0:
                    headers["Content-Length"] = str(join_content_length)
                return StreamingResponse(
                    _joined_cut_through_body(),
                    headers=headers,
                    media_type=media_type,
                    background=BackgroundTask(_release_join_resources),
                )
        finally:
            if not handed_off_join:
                inflight.readers = max(0, inflight.readers - 1)
                await _settle_inflight_partial(inflight)

    key_lock = _KeyLock(key)
    _lock_t0 = time.perf_counter()
    await key_lock.__aenter__()
    _lock_wait_ms = (time.perf_counter() - _lock_t0) * 1000.0
    locks_handed_off = False
    try:
        if await asyncio.to_thread(os.path.exists, cache_path):
            _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
            _log_cold_serve(key, "local-cache", _serve_t0, lock_wait_ms=_lock_wait_ms)
            headers = _build_media_headers(key, dl, "local-cache", exp)
            return FileResponse(cache_path, headers=headers, media_type=media_type)

        last_error: Exception | None = None
        refresh_file_path = False
        file_path_refresh_used = False
        stream_iter = None
        first_chunk = b""
        refresh_used_on_win = False

        for attempt in range(3):
            if attempt > 0:
                try:
                    if await request.is_disconnected():
                        log.debug("telegram.segment_client_disconnected", key=key, attempt=attempt + 1)
                        break
                except Exception:  # noqa: BLE001
                    pass
            force_refresh_this_attempt = refresh_file_path
            refresh_file_path = False
            candidate_iter = None
            try:
                try:
                    _resolve_t0 = time.perf_counter()
                    resolved_path = await get_or_refresh_file_path(
                        obj,
                        store.client,
                        settings,
                        force_refresh=force_refresh_this_attempt,
                    )
                    _resolve_ms = (time.perf_counter() - _resolve_t0) * 1000.0
                except Exception as resolve_exc:
                    raise _FilePathResolveError(resolve_exc) from resolve_exc

                if (
                    resolved_path
                    and os.path.isabs(resolved_path)
                    and await asyncio.to_thread(os.path.exists, resolved_path)
                ):
                    if obj.size_bytes > 0:
                        local_size = await asyncio.to_thread(os.path.getsize, resolved_path)
                        if local_size != obj.size_bytes:
                            raise RuntimeError(
                                f"incomplete local segment ({local_size}/{obj.size_bytes} bytes)"
                            )
                    _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
                    _schedule_cache_copy(key, resolved_path, store)
                    _log_cold_serve(
                        key, "origin-volume", _serve_t0,
                        lock_wait_ms=_lock_wait_ms, resolve_ms=_resolve_ms,
                    )
                    headers = _build_media_headers(key, dl, "origin-volume", exp)
                    return FileResponse(resolved_path, headers=headers, media_type=media_type)

                if hasattr(store.client, "note_candidate_token"):
                    preferred_token = await _resolve_session_bot_token(key)
                    if preferred_token:
                        store.client.note_candidate_token(
                            preferred_token, file_id=obj.file_id, file_path=resolved_path
                        )

                candidate_iter = _iter_telegram_stream(
                    store.client,
                    resolved_path,
                    chunk_size=_hls_chunk_size_for_key(key),
                    file_id=obj.file_id,
                    expected_size=obj.size_bytes,
                ).__aiter__()
                _fc_t0 = time.perf_counter()
                first_chunk = await anext(candidate_iter, b"")
                _first_chunk_ms = (time.perf_counter() - _fc_t0) * 1000.0
                if not first_chunk and (obj.size_bytes or 0) > 0:
                    raise _SegmentSizeMismatchError("empty cold segment stream")
                stream_iter = candidate_iter
                refresh_used_on_win = force_refresh_this_attempt
                last_error = None
                break
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                if candidate_iter is not None:
                    aclose = getattr(candidate_iter, "aclose", None)
                    if aclose is not None:
                        try:
                            await aclose()
                        except Exception:  # noqa: BLE001
                            pass
                is_resolve_err = isinstance(exc, _FilePathResolveError)
                raw_exc = exc.orig if is_resolve_err else exc
                upstream_status = (
                    raw_exc.response.status_code
                    if isinstance(raw_exc, httpx.HTTPStatusError)
                    else None
                )
                if (
                    (
                        upstream_status in (403, 404)
                        or isinstance(raw_exc, _SegmentSizeMismatchError)
                    )
                    and not file_path_refresh_used
                    and not is_resolve_err
                ) or (
                    # Resolve-stage 400 ('wrong file_id / temporarily unavailable') is often
                    # transient: force ONE fresh getFile instead of aborting to HTTP 502.
                    is_resolve_err
                    and upstream_status == 400
                    and not file_path_refresh_used
                ):
                    refresh_file_path = True
                    file_path_refresh_used = True
                retryable = (
                    not isinstance(raw_exc, TelegramFileTooBigError)
                    and (
                        upstream_status in (403, 404, 408, 425, 429, 500, 502, 503, 504)
                        or isinstance(
                            raw_exc, (httpx.TransportError, OSError, TimeoutError, RuntimeError)
                        )
                        or refresh_file_path
                    )
                )
                retry_delay = 0.05 if refresh_file_path else min(0.5 * (2**attempt), 2.0)
                log.warning(
                    "telegram.segment_cut_through_retry",
                    key=key,
                    attempt=attempt + 1,
                    stage="resolve" if is_resolve_err else "download",
                    upstream_status=upstream_status,
                    force_refreshed_path=force_refresh_this_attempt,
                    refresh_path_next_attempt=refresh_file_path,
                    retryable=retryable,
                    retry_delay_seconds=retry_delay if retryable and attempt < 2 else 0,
                    error_type=type(raw_exc).__name__,
                )
                if attempt < 2 and retryable:
                    await asyncio.sleep(retry_delay)
                elif not retryable:
                    break

        if stream_iter is None:
            raw_last = last_error.orig if isinstance(last_error, _FilePathResolveError) else last_error
            if isinstance(last_error, _FilePathResolveError):
                log.error(
                    "telegram.file_path_resolve_failed",
                    key=key,
                    error_type=type(raw_last).__name__,
                    upstream_status=(
                        raw_last.response.status_code
                        if isinstance(raw_last, httpx.HTTPStatusError)
                        else None
                    ),
                    error=_mask_string(str(raw_last)),
                )
                raise HTTPException(
                    status_code=502,
                    detail="Unable to resolve media file",
                    headers={"Retry-After": "1"},
                ) from None
            log.error(
                "telegram.segment_materialize_failed",
                key=key,
                error_type=type(raw_last).__name__ if raw_last else "FileNotFoundError",
                upstream_status=(
                    raw_last.response.status_code
                    if isinstance(raw_last, httpx.HTTPStatusError)
                    else None
                ),
                error=_mask_string(str(raw_last)) if raw_last else None,
            )
            raise HTTPException(
                status_code=502,
                detail="Unable to load media segment",
                headers={"Retry-After": "1"},
            ) from None

        fg_guard = _ForegroundMediaGuard()
        await fg_guard.__aenter__()
        partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
        fh = None
        released = False
        # Finding 3: publish this direct download as an _InFlightSegment so a
        # concurrent progressive request for the SAME key tail-reads it live via
        # the join-path above instead of blocking on _KeyLock for the full segment.
        inflight = _InFlightSegment(
            key=key,
            partial_path=partial_path,
            cache_path=cache_path,
            store=store,
            settings=settings,
            expected_size=obj.size_bytes or 0,
            has_bg_owner=False,
            owner_task=asyncio.current_task(),
        )
        _INFLIGHT_SEGMENTS[key] = inflight

        async def _release_stream_resources() -> None:
            nonlocal released, fh
            if released:
                return
            released = True

            async def _cleanup() -> None:
                nonlocal fh
                try:
                    aclose = getattr(stream_iter, "aclose", None)
                    if aclose is not None:
                        try:
                            await aclose()
                        except Exception:  # noqa: BLE001
                            pass
                    if fh is not None:
                        try:
                            await asyncio.to_thread(fh.close)
                        except Exception:  # noqa: BLE001
                            pass
                        fh = None
                    try:
                        await _settle_inflight_partial(inflight)
                    except Exception:  # noqa: BLE001
                        if await asyncio.to_thread(os.path.exists, partial_path):
                            try:
                                await asyncio.to_thread(os.remove, partial_path)
                            except OSError:
                                pass
                    if _INFLIGHT_SEGMENTS.get(key) is inflight and inflight.readers <= 0:
                        _INFLIGHT_SEGMENTS.pop(key, None)
                finally:
                    await key_lock.__aexit__(None, None, None)
                    await fg_guard.__aexit__(None, None, None)

            task = asyncio.create_task(_cleanup())
            _DB_PERSIST_TASKS.add(task)
            task.add_done_callback(_DB_PERSIST_TASKS.discard)
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                raise

        locks_handed_off = True
        headers = _build_media_headers(key, dl, "origin-cut-through", exp)
        headers.pop("Accept-Ranges", None)
        known_upstream_size = (
            store.client.known_file_size(obj.file_id)
            if hasattr(store.client, "known_file_size")
            else None
        )
        direct_content_length = (
            known_upstream_size
            if (known_upstream_size is not None and known_upstream_size > 0)
            else (obj.size_bytes or 0)
        )
        if direct_content_length > 0:
            headers["Content-Length"] = str(direct_content_length)

        async def _cut_through_body():
            nonlocal fh
            started = time.perf_counter()
            write_failed = False
            write_buf = bytearray()
            total_bytes = 0
            completed_cleanly = False
            try:
                try:
                    await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
                    fh = await asyncio.to_thread(open, partial_path, "wb")
                except OSError as err:
                    log.warning("telegram.cache_write_failed_init", path=partial_path, error=str(err))
                    write_failed = True

                async def _flush_buf() -> None:
                    nonlocal write_failed, fh
                    if write_failed or fh is None or not write_buf:
                        write_buf.clear()
                        return
                    payload_batch = bytes(write_buf)
                    write_buf.clear()
                    try:
                        await asyncio.to_thread(_write_and_flush_sync, fh, payload_batch)
                    except OSError as err:
                        log.warning("telegram.cache_write_failed", path=partial_path, error=str(err))
                        write_failed = True
                        try:
                            await asyncio.to_thread(fh.close)
                        except Exception:  # noqa: BLE001
                            pass
                        fh = None
                        return
                    async with inflight.cond:
                        inflight.bytes_written += len(payload_batch)
                        if inflight.bytes_written > 0 and not inflight.first_chunk_ready.is_set():
                            inflight.first_chunk_ready.set()
                        inflight.cond.notify_all()

                if first_chunk:
                    total_bytes += len(first_chunk)
                    if not write_failed and fh is not None:
                        write_buf.extend(first_chunk)
                        await _flush_buf()
                    if not inflight.prefetch_spawned:
                        # A-P2: spawn N+1/N+2 prefetch right after the first
                        # cut-through chunk instead of waiting for this cold
                        # segment to finish downloading (previously the next
                        # segment was still cold when the player reached it).
                        # Singleflight/tee semantics are unchanged: prefetch
                        # still goes through _KeyLock + _InFlightSegment and
                        # yields to foreground via _wait_for_foreground_idle.
                        inflight.prefetch_spawned = True
                        _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
                    yield first_chunk

                async for chunk in stream_iter:
                    if not chunk:
                        continue
                    if await should_abort():
                        log.debug(
                            "telegram.segment_cut_through_aborted_midstream",
                            key=key,
                            bytes_sent=total_bytes,
                        )
                        raise _ClientDisconnectedError(
                            "client disconnected during cut-through stream"
                        )
                    total_bytes += len(chunk)
                    if not write_failed and fh is not None:
                        write_buf.extend(chunk)
                        live_threshold = max(_INFLIGHT_LIVE_FLUSH_BYTES, _hls_chunk_size_for_key(key))
                        threshold = (
                            live_threshold
                            if (inflight.readers > 0 or inflight.bytes_written < _INFLIGHT_HEAD_BYTES)
                            else _DISK_WRITE_BATCH_BYTES
                        )
                        if len(write_buf) >= threshold:
                            await _flush_buf()
                    yield chunk

                await _flush_buf()
                if fh is not None:
                    await asyncio.to_thread(fh.close)
                    fh = None

                if obj.size_bytes > 0 and total_bytes != obj.size_bytes:
                    tg_size = (
                        store.client.known_file_size(obj.file_id)
                        if refresh_used_on_win and hasattr(store.client, "known_file_size")
                        else None
                    )
                    if tg_size is not None and total_bytes == tg_size and total_bytes > 0:
                        log.warning(
                            "telegram.segment_size_reconciled",
                            key=key,
                            db_size=obj.size_bytes,
                            telegram_size=total_bytes,
                        )
                        obj.size_bytes = total_bytes
                        _persist_size_bytes_bg(obj, total_bytes)
                    else:
                        raise _SegmentSizeMismatchError(
                            f"incomplete cut-through segment ({total_bytes}/{obj.size_bytes} bytes)"
                        )

                if not write_failed:
                    log.info(
                        "playback.cache_fill_complete",
                        key=key,
                        source="telegram_cut_through",
                        size_bytes=total_bytes,
                        duration_ms=round((time.perf_counter() - started) * 1000, 1),
                    )
                completed_cleanly = not write_failed
            finally:
                # Finding 3: hand finalization to _settle_inflight_partial so it is
                # deferred until every joining reader closed the partial (avoids a
                # Windows rename race) and the inflight entry is removed cleanly.
                async with inflight.cond:
                    inflight.writer_done = True
                    if not completed_cleanly and inflight.error is None:
                        inflight.error = _ClientDisconnectedError(
                            "direct cut-through ended before completion"
                        )
                    inflight.first_chunk_ready.set()
                    inflight.cond.notify_all()
                await _release_stream_resources()
                if completed_cleanly and not inflight.prefetch_spawned:
                    inflight.prefetch_spawned = True
                    _spawn_prefetch_next(key, store, settings, seg_range=seg_range)

        _log_cold_serve(
            key, "origin-cut-through", _serve_t0,
            lock_wait_ms=_lock_wait_ms, resolve_ms=_resolve_ms,
            first_chunk_ms=_first_chunk_ms,
        )
        return StreamingResponse(
            _cut_through_body(),
            headers=headers,
            media_type=media_type,
            background=BackgroundTask(_release_stream_resources),
        )
    finally:
        if not locks_handed_off:
            await key_lock.__aexit__(None, None, None)


async def _lookup_tg_obj_with_pool_retry(store: TelegramStorage, key: str):
    """Segment metadata lookup with one retry on pool exhaustion.

    A checkout that waits a beat and succeeds beats a 503 frag error,
    which makes hls.js retry and multiply load (round-2 incident).
    """
    for attempt in range(2):
        try:
            async with session_scope() as session:
                obj = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key == key)
                    )
                ).scalar_one_or_none()
            if obj is not None:
                _remember_tg_obj(store, obj)
            return obj
        except Exception as exc:  # noqa: BLE001
            if attempt == 0 and is_pool_timeout_error(exc):
                await asyncio.sleep(0.3)
                continue
            raise
    return None  # pragma: no cover


async def serve_media_telegram(
    store: TelegramStorage, key: str, exp: str, sig: str, dl: int, p: int,
    request: Request | None = None,
    *,
    seg_range: str | None = None,
    manifest_name: str | None = None,
    master: bool = False,
) -> Response:
    settings = store.settings
    ext = os.path.splitext(key)[1].lower()
    media_type = MIME.get(ext)
    prefix = store.prefix_of(key)
    _note_viewer_activity(prefix)

    if ext == ".m3u8":
        _cancel_stale_background_tasks(prefix)
        # A manifest is a few KB, not a byte stream: holding _ForegroundMediaGuard
        # here froze every background warm for the whole (potentially 9s) cold
        # load/retry/DB pass and let hls.js hit manifestLoadTimeOut during a
        # thumbnail burst. Only byte-streaming responses need the guard.
        body = await _load_clean_manifest_body(store, key, settings)
        is_master = os.path.basename(key) == "master.m3u8"
        # ENDLIST có sẵn = manifest đã là VOD chốt, không thể còn phiên nào đang
        # live nữa -> bỏ hẳn DB check. Chỉ tra DB khi ENDLIST còn thiếu.
        # Master playlists never carry ENDLIST and are VOD by construction.
        is_vod = is_master or "#EXT-X-ENDLIST" in body
        if not is_vod and not await _session_still_recording(key):
            body = _ensure_vod(body)
            is_vod = True
        if seg_range and not is_master:
            body = filter_hls_manifest_by_range(body, seg_range)
        manifest_headers = (
            {"Cache-Control": "no-store", "X-StreamKeeper-Vod": "1"}
            if is_vod
            else {"Cache-Control": "no-store"}
        )
        # A 2.5k-segment VOD playlist is ~300 KB of highly repetitive text and there is
        # no GZip middleware, so it crossed the Cloudflare Tunnel uncompressed on every
        # open. Compress manifests only, and only when the caller advertises gzip;
        # media byte-range / 206 responses and header semantics are untouched.
        # A-P8: rewrite+gzip-6 used to run synchronously on the event loop on
        # every open. VOD payloads are now LRU-cached under a key carrying the
        # exact grant (key, exp, sig, r, m) plus a fingerprint of the clean
        # body, so a changed manifest or a different grant can never be served
        # a stale/foreign payload; live (non-VOD) manifests are never cached.
        # Cache misses still rewrite+gzip off-loop via to_thread.
        accept_encoding = (
            request.headers.get("accept-encoding", "") if request is not None else ""
        )
        accept_gzip = "gzip" in accept_encoding.lower()
        try:
            exp_unix = int(exp) if exp else 0
        except (TypeError, ValueError):
            exp_unix = 0
        cache_key = None
        cached_payload: tuple[bytes, bool] | None = None
        if is_vod and exp_unix > int(time.time()) and sig:
            cache_key = (
                key,
                exp,
                sig,
                seg_range or "",
                (manifest_name or "") + ("|v1" if master else ""),
                hashlib.blake2b(body.encode("utf-8"), digest_size=16).digest(),
                accept_gzip,
            )
            cached_payload = _rewritten_manifest_cache_get(cache_key)
        if cached_payload is not None:
            payload, is_gzipped = cached_payload
        else:
            payload, is_gzipped = await asyncio.to_thread(
                _rewrite_manifest_payload,
                body,
                exp,
                sig,
                seg_range,
                manifest_name,
                accept_gzip,
                master,
            )
            if cache_key is not None:
                _rewritten_manifest_cache_put(cache_key, payload, is_gzipped, exp_unix)
        if is_gzipped:
            manifest_headers["Content-Encoding"] = "gzip"
            manifest_headers["Vary"] = "Accept-Encoding"
        manifest_headers["Content-Length"] = str(len(payload))
        return Response(
            content=payload,
            media_type=media_type,
            headers=manifest_headers,
        )

    is_hls_seg = ext in _HLS_SEG_EXTS
    is_init_mp4 = ext == ".mp4" and is_safe_hls_init(os.path.basename(key))

    if is_hls_seg:
        _cancel_stale_background_tasks(prefix)
        seg_pos = _parse_segment_index(key)
        if seg_pos is not None:
            _cancel_distant_same_prefix_tasks(prefix, seg_pos[0])
            if seg_pos[0] > 5:
                # Viewer jumped past the opening warm window; cancel opening seg_0..5
                # warming immediately so it stops competing with deep-seek traffic.
                opening_task = _PLAYBACK_WARM_TASKS.pop(prefix, None)
                _PLAYBACK_WARM_TARGETS.pop(prefix, None)
                _cancel_task_if_safe(opening_task, asyncio.current_task())

    cache_path = store.cache_path_for(key)

    if await asyncio.to_thread(os.path.exists, cache_path):
        try:
            await asyncio.to_thread(os.utime, cache_path, None)
        except OSError:
            pass

        if is_hls_seg:
            _spawn_prefetch_next(key, store, settings, seg_range=seg_range)

        headers = _build_media_headers(key, dl, "local-cache", exp)
        # Serving an already-materialized local disk segment uses zero Telegram
        # bandwidth; return plain FileResponse so background look-ahead warming
        # overlaps cleanly with the WAN transfer to the browser.
        return FileResponse(cache_path, headers=headers, media_type=media_type)

    obj = _get_cached_tg_obj(store, key)
    if obj is None:
        obj = await _lookup_tg_obj_with_pool_retry(store, key)
        if not obj or not obj.file_id:
            raise HTTPException(status_code=404, detail="File not found")

    range_header = ((request.headers.get("range") if request is not None else "") or "").strip()
    if is_hls_seg or is_init_mp4 or (range_header and ext == ".mp4"):
        async with _ForegroundMediaGuard():
            now = _utc_now()
            api_base = getattr(settings, "telegram_api_base", "") or ""
            raw_obj_id = getattr(obj, "id", None)
            obj_id = str(raw_obj_id) if raw_obj_id is not None else ""
            raw_cached = obj.file_path_cache or _get_mem_file_path(api_base, obj_id, obj.file_id, now)
            cached_local = _to_local_path(settings, raw_cached) if raw_cached else ""
            if (
                cached_local
                and os.path.isabs(cached_local)
                and await asyncio.to_thread(os.path.exists, cached_local)
            ):
                if obj.size_bytes <= 0 or (await asyncio.to_thread(os.path.getsize, cached_local)) == obj.size_bytes:
                    if is_hls_seg:
                        _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
                    _schedule_cache_copy(key, cached_local, store)
                    headers = _build_media_headers(key, dl, "origin-volume", exp)
                    # File already resides on local disk; return plain FileResponse so
                    # _ForegroundMediaGuard releases immediately and next-segment
                    # Telegram prefetch overlaps with WAN streaming to the browser.
                    return FileResponse(cached_local, headers=headers, media_type=media_type)

            # Abort mid-download if the sole browser client closed the socket (seek away /
            # switched video). Never abort when another singleflight waiter shares _KeyLock.
            last_disconnect_check = 0.0

            async def _should_abort_cold_download() -> bool:
                nonlocal last_disconnect_check
                if request is None:
                    return False
                now_mono = time.monotonic()
                if now_mono - last_disconnect_check < 0.25:
                    return False
                last_disconnect_check = now_mono
                if _key_lock_waiter_count(key) > 1 or _inflight_reader_count(key) > 0:
                    return False
                try:
                    return bool(await request.is_disconnected())
                except Exception:  # noqa: BLE001
                    return False

            # A-P1: a cold HLS segment requested with `Range: bytes=0-` (the
            # Safari/AVPlayer form; Worker/gateway strip x-sk-progressive when
            # Range is present) also cut-through streams with a plain 200
            # instead of materializing the whole segment before byte 1. Every
            # other Range form keeps the materialize-then-206 path below.
            want_progressive = (
                is_hls_seg
                and not dl
                and request is not None
                and (
                    (
                        not range_header
                        and (request.headers.get("x-sk-progressive") or "").strip() == "1"
                    )
                    or _is_open_ended_zero_range(range_header)
                )
            )
            if want_progressive:
                return await _serve_cold_hls_cut_through(
                    store=store,
                    key=key,
                    obj=obj,
                    cache_path=cache_path,
                    settings=settings,
                    dl=dl,
                    media_type=media_type,
                    seg_range=seg_range,
                    request=request,
                    should_abort=_should_abort_cold_download,
                    exp=exp,
                )

            # Resolve file_path first: if the file lives on the shared local Bot API volume,
            # stream directly via FileResponse without synchronously copying to tg_cache first.
            last_error: Exception | None = None
            refresh_file_path = False
            file_path_refresh_used = False
            for attempt in range(3):
                if attempt > 0 and request is not None:
                    try:
                        if await request.is_disconnected():
                            log.debug("telegram.segment_client_disconnected", key=key, attempt=attempt + 1)
                            break
                    except Exception:  # noqa: BLE001
                        pass
                force_refresh_this_attempt = refresh_file_path
                refresh_file_path = False
                try:
                    try:
                        resolved_path = await get_or_refresh_file_path(
                            obj,
                            store.client,
                            settings,
                            force_refresh=force_refresh_this_attempt,
                        )
                    except Exception as resolve_exc:
                        raise _FilePathResolveError(resolve_exc) from resolve_exc

                    if (
                        resolved_path
                        and os.path.isabs(resolved_path)
                        and await asyncio.to_thread(os.path.exists, resolved_path)
                    ):
                        if obj.size_bytes > 0:
                            local_size = await asyncio.to_thread(os.path.getsize, resolved_path)
                            if local_size != obj.size_bytes:
                                raise RuntimeError(
                                    f"incomplete local segment ({local_size}/{obj.size_bytes} bytes)"
                                )
                        if is_hls_seg:
                            _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
                        _schedule_cache_copy(key, resolved_path, store)
                        headers = _build_media_headers(key, dl, "origin-volume", exp)
                        return FileResponse(resolved_path, headers=headers, media_type=media_type)

                    await _download_key_to_cache(
                        store,
                        key,
                        settings,
                        prefetched_obj=obj,
                        prefetched_file_path=resolved_path,
                        refresh_file_path=force_refresh_this_attempt,
                        should_abort=_should_abort_cold_download if request is not None else None,
                    )
                    if not await asyncio.to_thread(os.path.exists, cache_path):
                        raise FileNotFoundError("segment was not materialized")
                    if obj.size_bytes > 0:
                        actual_size = await asyncio.to_thread(os.path.getsize, cache_path)
                        if actual_size != obj.size_bytes:
                            await asyncio.to_thread(os.remove, cache_path)
                            await asyncio.to_thread(cache_accounting.unregister, cache_path)
                            raise _SegmentSizeMismatchError(
                                f"incomplete segment ({actual_size}/{obj.size_bytes} bytes)"
                            )
                    last_error = None
                    break
                except _ClientDisconnectedError:
                    log.debug("telegram.segment_client_aborted_midstream", key=key, attempt=attempt + 1)
                    return Response(status_code=499)
                except Exception as exc:  # noqa: BLE001
                    last_error = exc
                    is_resolve_err = isinstance(exc, _FilePathResolveError)
                    raw_exc = exc.orig if is_resolve_err else exc
                    upstream_status = (
                        raw_exc.response.status_code
                        if isinstance(raw_exc, httpx.HTTPStatusError)
                        else None
                    )
                    # A Telegram file URL can go stale before our getFile cache TTL,
                    # or collide with another bot's documents/file_N.ts in a multi-bot
                    # pool. Force a fresh getFile resolution once on 403/404 or size mismatch.
                    if (
                        (
                            upstream_status in (403, 404)
                            or isinstance(raw_exc, _SegmentSizeMismatchError)
                        )
                        and not file_path_refresh_used
                        and not is_resolve_err
                    ) or (
                        # Resolve-stage 400 ('wrong file_id / temporarily unavailable') is often
                        # transient: force ONE fresh getFile instead of aborting to HTTP 502.
                        is_resolve_err
                        and upstream_status == 400
                        and not file_path_refresh_used
                    ):
                        refresh_file_path = True
                        file_path_refresh_used = True
                    retryable = (
                        not isinstance(raw_exc, TelegramFileTooBigError)
                        and (
                            upstream_status in (403, 404, 408, 425, 429, 500, 502, 503, 504)
                            or isinstance(
                                raw_exc, (httpx.TransportError, OSError, TimeoutError, RuntimeError)
                            )
                            or refresh_file_path
                        )
                    )
                    retry_delay = 0.05 if refresh_file_path else min(0.5 * (2**attempt), 2.0)
                    log.warning(
                        "telegram.segment_materialize_retry",
                        key=key,
                        attempt=attempt + 1,
                        stage="resolve" if is_resolve_err else "download",
                        upstream_status=upstream_status,
                        force_refreshed_path=force_refresh_this_attempt,
                        refresh_path_next_attempt=refresh_file_path,
                        retryable=retryable,
                        retry_delay_seconds=retry_delay if retryable and attempt < 2 else 0,
                        error_type=type(raw_exc).__name__,
                    )
                    if attempt < 2 and retryable:
                        await asyncio.sleep(retry_delay)
                    elif not retryable:
                        break
            if await asyncio.to_thread(os.path.exists, cache_path):
                if is_hls_seg:
                    _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
                headers = _build_media_headers(key, dl, "origin-fetch", exp)
                return FileResponse(cache_path, headers=headers, media_type=media_type)

            if is_hls_seg or is_init_mp4:
                raw_last = last_error.orig if isinstance(last_error, _FilePathResolveError) else last_error
                if isinstance(last_error, _FilePathResolveError):
                    log.error(
                        "telegram.file_path_resolve_failed",
                        key=key,
                        error_type=type(raw_last).__name__,
                        upstream_status=(
                            raw_last.response.status_code
                            if isinstance(raw_last, httpx.HTTPStatusError)
                            else None
                        ),
                        error=_mask_string(str(raw_last)),
                    )
                    raise HTTPException(
                        status_code=502,
                        detail="Unable to resolve media file",
                        headers={"Retry-After": "1"},
                    ) from None
                log.error(
                    "telegram.segment_materialize_failed",
                    key=key,
                    error_type=type(raw_last).__name__ if raw_last else "FileNotFoundError",
                    upstream_status=(
                        raw_last.response.status_code
                        if isinstance(raw_last, httpx.HTTPStatusError)
                        else None
                    ),
                    error=_mask_string(str(raw_last)) if raw_last else None,
                )
                raise HTTPException(
                    status_code=502,
                    detail="Unable to load media segment",
                    headers={"Retry-After": "1"},
                ) from None

            # MP4 Range request materialization failed. Fall through to streaming fallback.
            if last_error:
                log.warning(
                    "telegram.range_materialize_failed",
                    key=key,
                    error=_mask_string(str(last_error)),
                )

    file_path: str | None = None
    resolve_exc: Exception | None = None
    for attempt in range(2):
        try:
            file_path = await get_or_refresh_file_path(
                obj, store.client, settings, force_refresh=attempt > 0
            )
            resolve_exc = None
            break
        except Exception as e:  # noqa: BLE001
            resolve_exc = e
            if attempt == 0 and not isinstance(e, TelegramFileTooBigError):
                await asyncio.sleep(0.25)

    if file_path is None:
        log.error(
            "telegram.file_path_resolve_failed",
            key=key,
            error_type=type(resolve_exc).__name__ if resolve_exc else "UnknownError",
            upstream_status=(
                resolve_exc.response.status_code
                if isinstance(resolve_exc, httpx.HTTPStatusError)
                else None
            ),
            error=_mask_string(str(resolve_exc)) if resolve_exc else None,
        )
        raise HTTPException(
            status_code=502,
            detail="Unable to resolve media file",
            headers={"Retry-After": "1"},
        ) from None

    # Neu file co san tren local disk (tu volume telegram-bot-api), phuc vu truc tiep
    if os.path.isabs(file_path) and await asyncio.to_thread(os.path.exists, file_path):
        if is_hls_seg:
            _spawn_prefetch_next(key, store, settings, seg_range=seg_range)
        # Park file in tg_cache so Caddy's file_server can serve it directly on next request (0ms, 0% Python CPU)
        _schedule_cache_copy(key, file_path, store)
        headers = _build_media_headers(key, dl, "origin-volume", exp)
        return FileResponse(file_path, headers=headers, media_type=media_type)

    async def response_generator():
        # Kích hoạt prefetch NGAY khi bắt đầu stream segment hiện tại, để trong suốt
        # 2-4 giây người dùng đang xem segment này, các segment tiếp theo đã được tải
        # về cache đĩa sẵn sàng, chấm dứt hoàn toàn tình trạng phát vài giây lại khựng đệm.
        if is_hls_seg:
            _spawn_prefetch_next(key, store, settings, seg_range=seg_range)

        async with _KeyLock(key):
            if await asyncio.to_thread(os.path.exists, cache_path):
                try:
                    f_cache = await asyncio.to_thread(open, cache_path, "rb")
                    try:
                        while True:
                            chunk = await asyncio.to_thread(f_cache.read, 256 * 1024)
                            if not chunk:
                                break
                            yield chunk
                    finally:
                        await asyncio.to_thread(f_cache.close)
                except Exception as e:
                    log.error("telegram.stream_from_cache_failed", key=key, error=str(e))
                return

            await asyncio.to_thread(os.makedirs, os.path.dirname(cache_path), exist_ok=True)
            partial_path = cache_path + ".partial"

            f = None
            write_failed = False
            try:
                # Open file in a separate thread to prevent blocking event loop on disk I/O
                f = await asyncio.to_thread(open, partial_path, "wb")
            except OSError as err:
                log.warning("telegram.cache_write_failed_init", path=partial_path, error=str(err))
                write_failed = True

            try:
                current_file_path = file_path
                yielded_any = False
                refreshed_once = False
                while True:
                    try:
                        if hasattr(store.client, "note_candidate_token"):
                            preferred_token = await _resolve_session_bot_token(key)
                            if preferred_token:
                                store.client.note_candidate_token(
                                    preferred_token, file_id=obj.file_id, file_path=current_file_path
                                )
                        async for chunk in _iter_telegram_stream(
                            store.client,
                            current_file_path,
                            chunk_size=None,
                            file_id=obj.file_id,
                            expected_size=obj.size_bytes,
                        ):
                            yielded_any = True
                            yield chunk
                            if not write_failed and f:
                                try:
                                    await asyncio.to_thread(f.write, chunk)
                                except OSError as err:
                                    log.warning("telegram.cache_write_failed", path=partial_path, error=str(err))
                                    write_failed = True
                                    try:
                                        await asyncio.to_thread(f.close)
                                    except Exception:
                                        pass
                                    f = None
                        break
                    except httpx.HTTPStatusError as http_exc:
                        if (
                            http_exc.response.status_code in (403, 404)
                            and not yielded_any
                            and not refreshed_once
                        ):
                            refreshed_once = True
                            log.warning(
                                "telegram.stream_stale_path_refresh",
                                key=key,
                                status_code=http_exc.response.status_code,
                            )
                            current_file_path = await get_or_refresh_file_path(
                                obj, store.client, settings, force_refresh=True
                            )
                            if not write_failed and f:
                                try:
                                    await asyncio.to_thread(f.close)
                                except Exception:
                                    pass
                                try:
                                    f = await asyncio.to_thread(open, partial_path, "wb")
                                except OSError:
                                    f = None
                                    write_failed = True
                            continue
                        raise

                if f:
                    await asyncio.to_thread(f.close)
                    f = None
                    if not write_failed:
                        await _finalize_cache_file(partial_path, cache_path, store, settings)
                        # Không prefetch lại ở đây: look-ahead đã được xếp từ đầu generator,
                        # chồng với lượt tải segment hiện tại (xem comment ở đầu generator).
            except asyncio.CancelledError:
                # A seek commonly cancels the segment request that is no longer
                # needed. Do not retain a partial file or open descriptor for it.
                raise
            except Exception as e:
                log.error("telegram.streaming_response_failed", key=key, error=str(e))
                raise
            finally:
                if f:
                    try:
                        await asyncio.to_thread(f.close)
                    except Exception:
                        pass
                    f = None
                if await asyncio.to_thread(os.path.exists, partial_path):
                    try:
                        await asyncio.to_thread(os.remove, partial_path)
                    except Exception:
                        pass

    # Do not advertise Accept-Ranges for StreamingResponse (which ignores range headers),
    # but provide Content-Length for proper protocol compliance.
    headers = {}
    if obj.size_bytes > 0:
        headers["Content-Length"] = str(obj.size_bytes)

    if is_hls_seg or is_init_mp4:
        headers["Cache-Control"] = _signed_cache_control(exp)
    elif ext == ".mp4":
        # A-P9: plain MP4 stream previously had no Cache-Control at all.
        headers["Cache-Control"] = _signed_cache_control(exp, 3600, immutable=False)
    elif ext in (".jpg", ".webp"):
        headers["Cache-Control"] = _signed_cache_control(exp, 2592000)

    if dl:
        headers["Content-Disposition"] = f'attachment; filename="{_safe_disposition_filename(key)}"'

    return StreamingResponse(response_generator(), headers=headers, media_type=media_type)

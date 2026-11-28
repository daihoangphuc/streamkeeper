"""Admin-only diagnostics: system status, redacted config, live log stream.

All endpoints require an ``owner``/``admin`` user. The log stream uses the same
short-lived HMAC ticket pattern as ``/api/v1/events`` because ``EventSource``
cannot send an ``Authorization`` header; the raw API key never appears in a URL.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import platform
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import func, select

from apps.api.auth import require_role
from packages.core.alerts import get_recent_alerts, get_recent_errors
from packages.core.log_hub import log_hub
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target, User, WorkerNode
from packages.db.session import session_scope

try:  # psutil is a pinned dependency, but keep the endpoint usable without it.
    import psutil
except ImportError:  # pragma: no cover - exercised only in stripped environments
    psutil = None  # type: ignore[assignment]

router = APIRouter(prefix="/api/v1/system", tags=["system"])
log = get_logger("api.system")
# Local alias so the SSE heartbeat clock can be tested without patching the
# global time module (which would also break asyncio's event-loop clock).
_monotonic = time.monotonic

# --------------------------------------------------------------------------- #
# Response models (also drive frontend OpenAPI codegen)
# --------------------------------------------------------------------------- #


class ConfigItemOut(BaseModel):
    key: str
    label: str
    value: Any = None
    sensitive: bool = False


class ConfigGroupOut(BaseModel):
    name: str
    label: str
    items: list[ConfigItemOut]


class SystemConfigOut(BaseModel):
    generated_at: datetime
    groups: list[ConfigGroupOut]
    total: int


class ProcessOut(BaseModel):
    pid: int
    uptime_seconds: float
    cpu_percent: float
    rss_mb: float
    vms_mb: float
    threads: int


class HostOut(BaseModel):
    platform: str
    python_version: str
    cpu_count: int
    cpu_model: str
    uptime_seconds: float


class CpuOut(BaseModel):
    percent: float
    load_avg_1m: float | None = None
    load_avg_5m: float | None = None
    load_avg_15m: float | None = None
    logical_cores: int


class MemoryOut(BaseModel):
    total_mb: float
    used_mb: float
    available_mb: float
    percent: float


class SwapOut(BaseModel):
    total_mb: float
    used_mb: float
    percent: float


class DiskUsageOut(BaseModel):
    path: str
    total_mb: float
    used_mb: float
    free_mb: float
    percent: float


class CgroupOut(BaseModel):
    available: bool = False
    version: str | None = None
    memory_limit_mb: float | None = None
    memory_used_mb: float | None = None
    cpu_cores_quota: float | None = None


class DatabaseOut(BaseModel):
    ok: bool
    latency_ms: float
    backend: str
    error: str | None = None


class WorkersOut(BaseModel):
    registered: int
    online: int
    last_heartbeat_at: datetime | None = None


class CountsOut(BaseModel):
    users: int
    targets: int
    live_targets: int
    active_sessions: int
    recordings: int


class SystemStatusOut(BaseModel):
    generated_at: datetime
    env: str
    process: ProcessOut
    host: HostOut
    cpu: CpuOut
    memory: MemoryOut
    swap: SwapOut
    disks: list[DiskUsageOut]
    cgroup: CgroupOut
    database: DatabaseOut
    workers: WorkersOut
    counts: CountsOut
    log_buffer: int
    worker_heartbeat_age_seconds: float | None = None
    recent_errors_count: int = 0
    recent_alerts_count: int = 0


class SystemErrorsOut(BaseModel):
    generated_at: datetime
    errors: list[dict[str, Any]]
    alerts: list[dict[str, Any]]


class LogTicketOut(BaseModel):
    url: str
    expires_at: int


class LogEventOut(BaseModel):
    seq: int
    ts: str
    level: str
    event: str
    fields: dict[str, Any]


# --------------------------------------------------------------------------- #
# Config allowlist — nothing outside this table is ever returned.
# Each entry: (settings attribute, UI label, is_secret)
# --------------------------------------------------------------------------- #

_CONFIG_SCHEMA: dict[str, tuple[str, tuple[tuple[str, str, bool], ...]]] = {
    "general": ("General / Chung", (
        ("env", "Environment", False),
        ("default_language", "Default language", False),
        ("api_internal_port", "Internal API port", False),
        ("trusted_hosts", "Trusted hosts", False),
        ("rate_limit_api_requests_per_minute", "Rate limit (req/min)", False),
        ("max_targets_per_user", "Max targets per user", False),
        ("db_pool_size", "DB pool size", False),
        ("db_max_overflow", "DB pool overflow", False),
        ("sqlite_cache_size_kb", "SQLite cache (KB)", False),
        ("secret_key", "Secret key", True),
        ("database_url", "Database URL", True),
    )),
    "storage": ("Storage / Lưu trữ", (
        ("storage_backend", "Storage backend", False),
        ("local_media_root", "Local media root", False),
        ("telegram_api_base", "Telegram API base", False),
        ("telegram_bot_token", "Telegram bot token", True),
        ("telegram_chat_id", "Telegram chat ID", True),
        ("telegram_archive_chat_ids", "Telegram archive chat IDs", True),
        ("telegram_cache_dir", "Playback cache dir", False),
        ("telegram_cache_max_gb", "Playback cache limit (GB)", False),
        ("telegram_early_cache_segments", "Early cache segments", False),
        ("telegram_file_path_ttl_seconds", "filePath TTL (s)", False),
        ("telegram_upload_concurrency", "Upload concurrency", False),
        ("telegram_min_api_interval", "Min API interval (s)", False),
        ("retention_days", "Retention (days)", False),
        ("export_tmp_prefer_shm", "Export tmp on SHM", False),
        ("export_hwaccel", "Hardware acceleration", False),
    )),
    "recorder": ("Recorder / Ghi hình", (
        ("recorder_max_concurrent_sessions", "Max concurrent sessions", False),
        ("recorder_probe_concurrency", "Probe concurrency", False),
        ("recorder_local_scratch_dir", "Scratch dir", False),
        ("recorder_min_free_disk_gb", "Min free disk (GB)", False),
        ("recording_format", "Recording format", False),
        ("hls_segment_seconds", "HLS segment (s)", False),
        ("hls_max_segment_mb", "HLS segment max (MB)", False),
        ("recorder_prefer_quality", "Prefer higher quality", False),
        ("recorder_max_rendition_attempts", "Max rendition attempts", False),
        ("stream_upload_enabled", "Live upload enabled", False),
        ("stream_upload_interval_seconds", "Live upload interval (s)", False),
        ("stream_upload_delete_after", "Delete segment after upload", False),
    )),
    "poller": ("Poller & Discovery", (
        ("poller_max_concurrency", "Poller concurrency", False),
        ("poller_default_interval_seconds", "Default check interval (s)", False),
        ("poller_tick_seconds", "Poller scheduler tick (s)", False),
        ("poller_max_batch_per_tick", "Poller batch limit", False),
        ("poller_tiered_enabled", "Tiered polling enabled", False),
        ("poller_skip_active_sessions", "Skip active sessions", False),
        ("poller_paused_interval_seconds", "Paused check interval (s)", False),
        ("poller_circuit_breaker_threshold", "Circuit breaker threshold", False),
        ("discovery_enabled", "Discovery enabled", False),
        ("discovery_cache_ttl_seconds", "Discovery cache TTL (s)", False),
        ("discovery_live_check_limit", "Discovery live-check limit", False),
        ("edge_node_heartbeat_timeout_seconds", "Edge heartbeat timeout (s)", False),
        ("edge_node_allow_open_registration", "Open edge registration", False),
    )),
    "media": ("Media / Ảnh & Storyboard", (
        ("thumbnail_format", "Thumbnail format", False),
        ("thumbnail_webp_quality", "WebP quality", False),
        ("storyboard_enabled", "Storyboard enabled", False),
        ("storyboard_min_duration_seconds", "Storyboard min duration (s)", False),
        ("storyboard_max_tiles", "Storyboard max tiles", False),
    )),
    "operations": ("Operations / Vận hành", (
        ("sse_idle_interval_seconds", "SSE idle interval (s)", False),
        ("sse_ticket_ttl_seconds", "SSE ticket TTL (s)", False),
        ("postprocess_concurrency", "Postprocess concurrency", False),
        ("finalize_max_attempts", "Finalize max attempts", False),
        ("finalize_retry_delay_seconds", "Finalize retry delay (s)", False),
        ("sqlite_maintenance_interval_seconds", "SQLite maintenance (s)", False),
        ("sqlite_backup_retention_days", "SQLite backup retention (days)", False),
        ("delete_sweep_interval_seconds", "Delete sweep (s)", False),
        ("log_level", "Log level", False),
    )),
}


@router.get("/config", response_model=SystemConfigOut)
async def system_config(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> SystemConfigOut:
    """Return an allowlisted view of effective settings.

    Secret values are never revealed: they are shown only as ``******`` when
    configured (empty when unset). Fields outside ``_CONFIG_SCHEMA`` cannot be
    returned even if new secrets are added to ``Settings`` later.
    """
    settings = get_settings()
    values = settings.model_dump()
    values["log_level"] = (os.environ.get("LOG_LEVEL") or "INFO").strip().upper()

    groups: list[ConfigGroupOut] = []
    total = 0
    for name, (label, fields) in _CONFIG_SCHEMA.items():
        items: list[ConfigItemOut] = []
        for key, item_label, sensitive in fields:
            raw = values.get(key)
            if sensitive:
                value: Any = "******" if raw else "(not set)"
            elif isinstance(raw, (list, tuple, set)):
                value = ", ".join(str(v) for v in raw)
            else:
                value = raw
            items.append(
                ConfigItemOut(key=key, label=item_label, value=value, sensitive=sensitive)
            )
        total += len(items)
        groups.append(ConfigGroupOut(name=name, label=label, items=items))

    return SystemConfigOut(
        generated_at=datetime.now(UTC), groups=groups, total=total
    )


# --------------------------------------------------------------------------- #
# Status
# --------------------------------------------------------------------------- #


def _read_text(path: str) -> str | None:
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return None


def _parse_bytes(raw: str | None) -> float | None:
    if not raw or raw == "max":
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    # cgroup v1 uses a huge sentinel for "unlimited".
    return None if value >= 2**62 else float(value)


def _cgroup_info() -> CgroupOut:
    v2_mem = _read_text("/sys/fs/cgroup/memory.current")
    v2_max = _read_text("/sys/fs/cgroup/memory.max")
    v1_mem = _read_text("/sys/fs/cgroup/memory/memory.usage_in_bytes")
    v1_max = _read_text("/sys/fs/cgroup/memory/memory.limit_in_bytes")

    version = "v2" if (v2_mem or v2_max) else ("v1" if (v1_mem or v1_max) else None)
    mem_used = _parse_bytes(v2_mem if v2_mem is not None else v1_mem)
    mem_limit = _parse_bytes(v2_max if v2_max is not None else v1_max)

    quota: float | None = None
    cpu_v2 = _read_text("/sys/fs/cgroup/cpu.max")
    if cpu_v2:
        parts = cpu_v2.split()
        if len(parts) == 2 and parts[0] != "max":
            try:
                quota = round(int(parts[0]) / int(parts[1]), 2)
            except (ValueError, ZeroDivisionError):
                quota = None
    if quota is None:
        q_raw = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
        p_raw = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
        if q_raw and p_raw:
            try:
                q, p = int(q_raw), int(p_raw)
                if q > 0 and p > 0:
                    quota = round(q / p, 2)
            except ValueError:
                pass

    return CgroupOut(
        available=version is not None,
        version=version,
        memory_limit_mb=round(mem_limit / (1024**2), 1) if mem_limit else None,
        memory_used_mb=round(mem_used / (1024**2), 1) if mem_used else None,
        cpu_cores_quota=quota,
    )


def _cpu_model() -> str:
    raw = _read_text("/proc/cpuinfo")
    if raw:
        for line in raw.splitlines():
            if line.lower().startswith("model name"):
                return line.split(":", 1)[-1].strip()
    return platform.processor() or "Virtual CPU"


def _disks(settings: Any) -> list[DiskUsageOut]:
    paths = {
        "scratch": getattr(settings, "recorder_local_scratch_dir", ""),
        "cache": getattr(settings, "telegram_cache_dir", ""),
        "media": getattr(settings, "local_media_root", ""),
    }
    result: list[DiskUsageOut] = []
    seen: set[str] = set()
    for name, path in paths.items():
        if not path or path in seen:
            continue
        seen.add(path)
        try:
            usage = psutil.disk_usage(path) if psutil else None
            if usage is None:
                import shutil

                usage = shutil.disk_usage(path)
            result.append(
                DiskUsageOut(
                    path=f"{name}:{path}",
                    total_mb=round(usage.total / (1024**2), 1),
                    used_mb=round(usage.used / (1024**2), 1),
                    free_mb=round(usage.free / (1024**2), 1),
                    percent=round(usage.percent, 1),
                )
            )
        except OSError:
            continue
    return result


def _process_info() -> ProcessOut:
    if psutil is None:
        return ProcessOut(pid=os.getpid(), uptime_seconds=0.0, cpu_percent=0.0,
                          rss_mb=0.0, vms_mb=0.0, threads=0)
    proc = psutil.Process()
    with proc.oneshot():
        created = proc.create_time()
        mem = proc.memory_info()
        return ProcessOut(
            pid=proc.pid,
            uptime_seconds=round(max(0.0, time.time() - created), 1),
            cpu_percent=round(proc.cpu_percent(interval=None), 1),
            rss_mb=round(mem.rss / (1024**2), 1),
            vms_mb=round(mem.vms / (1024**2), 1),
            threads=proc.num_threads(),
        )


def _host_info() -> tuple[HostOut, CpuOut, MemoryOut, SwapOut]:
    cores = os.cpu_count() or 1
    if psutil is None:
        host = HostOut(platform=platform.platform(), python_version=platform.python_version(),
                       cpu_count=cores, cpu_model=_cpu_model(), uptime_seconds=0.0)
        cpu = CpuOut(percent=0.0, logical_cores=cores)
        return host, cpu, MemoryOut(total_mb=0, used_mb=0, available_mb=0, percent=0), \
            SwapOut(total_mb=0, used_mb=0, percent=0)

    vm = psutil.virtual_memory()
    sw = psutil.swap_memory()
    load = os.getloadavg() if hasattr(os, "getloadavg") else None
    uptime = round(max(0.0, time.time() - psutil.boot_time()), 1)
    host = HostOut(
        platform=platform.platform(),
        python_version=platform.python_version(),
        cpu_count=cores,
        cpu_model=_cpu_model(),
        uptime_seconds=uptime,
    )
    # interval=0.15 offloads the blocking sample from the event loop and gives
    # a meaningful value even on the very first call; this endpoint is polled
    # by admins only (every ~10s), so the cost is negligible.
    cpu_pct = psutil.cpu_percent(interval=0.15)
    cpu = CpuOut(
        percent=round(cpu_pct, 1),
        load_avg_1m=round(load[0], 2) if load else None,
        load_avg_5m=round(load[1], 2) if load else None,
        load_avg_15m=round(load[2], 2) if load else None,
        logical_cores=cores,
    )
    memory = MemoryOut(
        total_mb=round(vm.total / (1024**2), 1),
        used_mb=round((vm.total - vm.available) / (1024**2), 1),
        available_mb=round(vm.available / (1024**2), 1),
        percent=round(vm.percent, 1),
    )
    swap = SwapOut(
        total_mb=round(sw.total / (1024**2), 1),
        used_mb=round(sw.used / (1024**2), 1),
        percent=round(sw.percent, 1),
    )
    return host, cpu, memory, swap


async def _database_status() -> tuple[DatabaseOut, CountsOut, WorkersOut]:
    settings = get_settings()
    raw_url = settings.database_url or ""
    backend = raw_url.split("+", 1)[0].split(":", 1)[0] if raw_url else "unknown"
    started = time.perf_counter()
    try:
        async with session_scope() as session:
            users = (await session.scalar(select(func.count()).select_from(User))) or 0
            targets = (await session.scalar(select(func.count()).select_from(Target))) or 0
            live = (await session.scalar(
                select(func.count()).select_from(Target).where(Target.is_live.is_(True))
            )) or 0
            active = (await session.scalar(
                select(func.count())
                .select_from(RecordingSession)
                .where(RecordingSession.status.in_(("pending", "claimed", "recording", "finalizing")))
            )) or 0
            recordings = (await session.scalar(select(func.count()).select_from(RecordingFile))) or 0
            nodes = (await session.scalar(select(func.count()).select_from(WorkerNode))) or 0
            online = (await session.scalar(
                select(func.count()).select_from(WorkerNode).where(WorkerNode.status == "online")
            )) or 0
            last_hb = await session.scalar(select(func.max(WorkerNode.last_heartbeat_at)))
        latency = round((time.perf_counter() - started) * 1000, 2)
        db = DatabaseOut(ok=True, latency_ms=latency, backend=backend)
        counts = CountsOut(
            users=int(users), targets=int(targets), live_targets=int(live),
            active_sessions=int(active), recordings=int(recordings),
        )
        workers = WorkersOut(registered=int(nodes), online=int(online), last_heartbeat_at=last_hb)
        return db, counts, workers
    except Exception as exc:  # noqa: BLE001 - diagnostics must report, not crash
        latency = round((time.perf_counter() - started) * 1000, 2)
        db = DatabaseOut(ok=False, latency_ms=latency, backend=backend, error=str(exc)[:200])
        empty = CountsOut(users=0, targets=0, live_targets=0, active_sessions=0, recordings=0)
        return db, empty, WorkersOut(registered=0, online=0)


# Short-lived snapshot cache. Auth is checked by the dependency BEFORE this
# function runs, so nothing leaks between users. Single-flight lock prevents a
# burst of dashboard polls from running psutil.cpu_percent(interval=0.15) N times.
_status_cache: tuple[float, SystemStatusOut] | None = None
_status_cache_lock = asyncio.Lock()


@router.get("/status", response_model=SystemStatusOut)
async def system_status(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> SystemStatusOut:
    """Live process/host/DB snapshot for the dashboard status cards."""
    global _status_cache
    settings = get_settings()
    now = time.monotonic()
    cached = _status_cache
    if cached is not None and cached[0] > now:
        return cached[1]

    async with _status_cache_lock:
        now = time.monotonic()
        cached = _status_cache
        if cached is not None and cached[0] > now:
            return cached[1]

        host, cpu, memory, swap = await asyncio.to_thread(_host_info)
        process = await asyncio.to_thread(_process_info)
        disks = await asyncio.to_thread(_disks, settings)
        cgroup = await asyncio.to_thread(_cgroup_info)
        db, counts, workers = await _database_status()
        worker_hb_age: float | None = None
        hb_path_str = getattr(settings, "worker_heartbeat_path", "/data/tmp/.worker_heartbeat")
        try:
            hb_file = Path(hb_path_str)
            if hb_file.exists():
                hb_data = json.loads(hb_file.read_text(encoding="utf-8"))
                worker_hb_age = round(max(0.0, time.time() - float(hb_data.get("ts", 0.0))), 1)
        except (OSError, ValueError, TypeError):
            worker_hb_age = None

        result = SystemStatusOut(
            generated_at=datetime.now(UTC),
            env=settings.env,
            process=process,
            host=host,
            cpu=cpu,
            memory=memory,
            swap=swap,
            disks=disks,
            cgroup=cgroup,
            database=db,
            workers=workers,
            counts=counts,
            log_buffer=log_hub.current_seq(),
            worker_heartbeat_age_seconds=worker_hb_age,
            recent_errors_count=len(get_recent_errors()),
            recent_alerts_count=len(get_recent_alerts()),
        )
        ttl = float(settings.system_status_cache_ttl_seconds)
        _status_cache = (now + ttl, result) if ttl > 0 else None
        return result


@router.get("/errors", response_model=SystemErrorsOut)
async def system_errors(
    _user: User = Depends(require_role(["admin", "owner"])),
) -> SystemErrorsOut:
    """Return bounded redacted recent runtime errors and operational alerts."""
    return SystemErrorsOut(
        generated_at=datetime.now(UTC),
        errors=get_recent_errors(),
        alerts=get_recent_alerts(),
    )


# --------------------------------------------------------------------------- #
# Live log stream (SSE)
# --------------------------------------------------------------------------- #


def _log_ticket_sign(user_id: str, exp: int) -> str:
    secret = (get_settings().secret_key or "change-me").encode("utf-8")
    return hmac.new(secret, f"logs:{user_id}:{exp}".encode(), hashlib.sha256).hexdigest()


async def _authenticate_log_ticket(uid: str, exp: str, sig: str) -> User | None:
    try:
        import uuid

        exp_i = int(exp)
        ticket_user = uuid.UUID(uid)
    except (TypeError, ValueError):
        return None
    if exp_i < int(time.time()):
        return None
    if not hmac.compare_digest(_log_ticket_sign(str(ticket_user), exp_i), sig or ""):
        return None
    async with session_scope() as session:
        user = await session.get(User, ticket_user)
        if user is None:
            return None
        # Mirror require_role(): owner/admin role OR an admin email.
        email = (user.email or "").strip().lower()
        if user.role not in ("owner", "admin") and email not in get_settings().admin_emails_set:
            return None
        return user


@router.get("/logs/ticket", response_model=LogTicketOut)
async def get_log_ticket(
    user: User = Depends(require_role(["admin", "owner"])),
) -> LogTicketOut:
    """Mint a short-lived HMAC ticket for EventSource (no Authorization header)."""
    exp = int(time.time()) + int(get_settings().sse_ticket_ttl_seconds)
    sig = _log_ticket_sign(str(user.id), exp)
    return LogTicketOut(
        url=f"/api/v1/system/logs/stream?uid={user.id}&exp={exp}&sig={sig}",
        expires_at=exp,
    )


_LEVEL_ORDER = {"DEBUG": 10, "INFO": 20, "WARNING": 30, "ERROR": 40, "CRITICAL": 50}


def _log_matches(entry: Any, min_level: str, query: str) -> bool:
    if _LEVEL_ORDER.get(entry.level.upper(), 20) < _LEVEL_ORDER.get(min_level.upper(), 20):
        return False
    if query:
        haystack = f"{entry.event} {json.dumps(entry.fields, ensure_ascii=False, default=str)}"
        if query.lower() not in haystack.lower():
            return False
    return True


def _log_payload(entry: Any) -> str:
    return "data: " + json.dumps(
        LogEventOut(
            seq=entry.seq, ts=entry.ts, level=entry.level,
            event=entry.event, fields=entry.fields,
        ).model_dump(mode="json")
    ) + "\n\n"


@router.get("/logs/stream")
async def stream_logs(
    request: Request,
    uid: str = Query(...),
    exp: str = Query(...),
    sig: str = Query(...),
    level: str = Query("DEBUG"),
    q: str = Query(""),
) -> StreamingResponse:
    """Tail the in-memory structlog buffer as SSE (API process + admin only)."""
    user = await _authenticate_log_ticket(uid, exp, sig)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")

    async def event_gen():
        # Subscribe FIRST, then take the backlog snapshot. A log published in
        # that window sets this waiter's Event and is picked up by the initial
        # drain below, so it can no longer fall through the cracks.
        waiter = log_hub.subscribe()
        try:
            seq, backlog = log_hub.snapshot(limit=200)
            log.info("system.logs.stream_opened", user_id=str(user.id), backlog=len(backlog))
            cursor = seq

            async def drain():
                nonlocal cursor
                while True:
                    batch = log_hub.since(cursor, limit=100)
                    if not batch:
                        break
                    for entry in batch:
                        cursor = max(cursor, entry.seq)
                        if _log_matches(entry, level, q):
                            yield _log_payload(entry)
                    if len(batch) < 100:
                        break

            yield "data: " + json.dumps({"type": "hello", "seq": seq}) + "\n\n"
            for entry in backlog:
                if _log_matches(entry, level, q):
                    yield _log_payload(entry)
            # Cover publishes racing with subscribe()/snapshot()/backlog streaming.
            async for frame in drain():
                yield frame

            last_beat = _monotonic()
            # Event-driven: no 0.4s busy-poll (2.5 wakeups/s/subscriber idle).
            while True:
                if await request.is_disconnected():
                    break
                try:
                    # 15s timeout doubles as the SSE heartbeat when no logs arrive.
                    await asyncio.wait_for(waiter.event.wait(), timeout=15.0)
                    waiter.event.clear()
                except TimeoutError:
                    pass
                # Drain on EVERY path including timeout: a publish landing between
                # wait() returning and clear() would otherwise be lost.
                async for frame in drain():
                    yield frame
                if _monotonic() - last_beat >= 15.0:
                    yield ": keep-alive\n\n"
                    last_beat = _monotonic()
        finally:
            log_hub.unsubscribe(waiter)
            log.info("system.logs.stream_closed", user_id=str(user.id))

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)

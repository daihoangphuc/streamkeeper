"""Response schemas for system status, redacted config, errors, and live log stream."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel

from apps.api.schemas import UtcDatetime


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
    generated_at: UtcDatetime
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
    last_heartbeat_at: UtcDatetime | None = None


class CountsOut(BaseModel):
    users: int
    targets: int
    live_targets: int
    active_sessions: int
    recordings: int


class SystemStatusOut(BaseModel):
    generated_at: UtcDatetime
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
    generated_at: UtcDatetime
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

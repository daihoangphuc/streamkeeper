"""Pydantic request and response schemas for Edge Worker Nodes API."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from apps.api.schemas import UtcDatetime


class NodeRegisterRequest(BaseModel):
    node_name: str
    hostname: str | None = None
    ip_address: str | None = None
    region: str = "default"
    max_slots: int = 5
    version: str | None = "1.0.0"
    # Admin-pinned scheduling tier (provision only; ignored on node register).
    admin_tier: int | None = Field(default=None, ge=1, le=3)
    auth_token: str | None = None
    system_info: dict[str, Any] | None = None


class NodeHeartbeatRequest(BaseModel):
    node_name: str
    cpu_usage_pct: float = 0.0
    memory_usage_pct: float = 0.0
    disk_free_gb: float = 0.0
    active_slots: int = 0
    active_session_ids: list[str] = Field(default_factory=list)
    # Optional (edge workers older than this field simply omit it): sessions
    # whose unuploaded tail segments are retained on the node's local disk.
    # The master touches their heartbeat_at so orphan recovery cannot steal
    # a finalizing/retrying session away from a live node.
    retained_session_ids: list[str] = Field(default_factory=list)
    system_info: dict[str, Any] | None = None


class ClaimJobRequest(BaseModel):
    node_name: str
    region: str | None = None


class RefreshStreamRequest(BaseModel):
    node_name: str
    session_id: str


class ProgressReportRequest(BaseModel):
    session_id: str
    node_name: str
    phase: str | None = None
    progress_done: int = 0
    progress_total: int = 0
    progress_bytes_done: int = 0
    progress_bytes_total: int = 0


class FinishJobRequest(BaseModel):
    session_id: str
    node_name: str
    status: Literal["finished", "failed"] = "finished"  # finished, failed
    error_message: str | None = None
    file_size_bytes: int | None = None
    duration_seconds: int | None = None
    resolution: str | None = None
    video_codec: str | None = None
    audio_codec: str | None = None
    storage_key: str | None = None
    thumbnail_key: str | None = None
    format: str = "hls"
    segment_count: int = 0


class ExportJobClaimRequest(BaseModel):
    node_name: str


class ExportProgressRequest(BaseModel):
    job_id: str
    percent: float = 0.0
    out_time_seconds: float = 0.0
    phase: str = "remuxing"


class ExportFailRequest(BaseModel):
    job_id: str
    error: str = "export failed on edge worker"


class CompleteExportJobRequest(BaseModel):
    job_id: str
    storage_key: str
    size_bytes: int = Field(ge=1, le=5 * 1024 * 1024 * 1024)


class NodeSchedulerInfo(BaseModel):
    tier: int
    tier_label: str
    hardware_weight: float
    health_multiplier: float
    effective_weight: float
    tier_share_pct: float


class NodeResponse(BaseModel):
    id: str
    node_name: str
    hostname: str | None
    ip_address: str | None
    region: str
    max_slots: int
    active_slots: int
    cpu_usage_pct: float
    memory_usage_pct: float
    disk_free_gb: float
    status: str
    is_online: bool
    version: str | None
    last_heartbeat_at: UtcDatetime | None
    created_at: UtcDatetime
    updated_at: UtcDatetime | None = None
    system_info: dict[str, Any] = Field(default_factory=dict)
    admin_tier: int | None = None
    scheduler: NodeSchedulerInfo | None = None


class NodeActiveSessionItem(BaseModel):
    session_id: str
    target_id: str | None = None
    target_username: str | None = None
    platform_code: str | None = None
    status: str
    phase: str | None = None
    started_at: UtcDatetime | None = None
    duration_seconds: int | None = None
    progress_done: int = 0
    progress_total: int = 0
    progress_bytes_done: int = 0


class NodeDetailResponse(NodeResponse):
    active_sessions: list[NodeActiveSessionItem] = Field(default_factory=list)
    recent_completed_count: int = 0
    system_info: dict[str, Any] = Field(default_factory=dict)
    env_config: dict[str, Any] = Field(default_factory=dict)


class NodeUpdateRequest(BaseModel):
    status: Literal["online", "paused", "draining"] | None = None
    max_slots: int | None = Field(default=None, ge=1, le=100)
    region: str | None = Field(default=None, min_length=1, max_length=32)
    # 1=Primary VPS, 2=Free PaaS, 3=Smol; 0 clears back to name-derived tier.
    admin_tier: int | None = Field(default=None, ge=0, le=3)

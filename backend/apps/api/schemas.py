"""Pydantic v2 request/response schemas for the v1 API."""
from __future__ import annotations

from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, Field, HttpUrl

from packages.core.domain import EventType, QualityPref


class TargetCreate(BaseModel):
    platform: str = "tiktok"
    username: str


class TargetUpdate(BaseModel):
    enabled: bool | None = None
    quality_pref: QualityPref | None = None
    check_interval_seconds: int | None = Field(default=None, ge=5, le=3600)


class TargetOut(BaseModel):
    id: UUID
    platform: str
    username: str
    status: str
    quality_pref: str
    check_interval_seconds: int
    last_checked_at: datetime | None = None
    last_live_at: datetime | None = None
    is_live: bool = False

    @classmethod
    def from_model(cls, target, platform_code: str, is_live: bool = False) -> "TargetOut":
        return cls(
            id=target.id,
            platform=platform_code,
            username=target.external_username,
            status=target.status,
            quality_pref=target.quality_pref,
            check_interval_seconds=target.check_interval_seconds,
            last_checked_at=target.last_checked_at,
            last_live_at=target.last_live_at,
            is_live=is_live,
        )


class SessionOut(BaseModel):
    id: UUID
    target_id: UUID
    status: str
    room_external_id: str | None = None
    worker_id: str | None = None
    started_at: datetime | None = None
    ended_at: datetime | None = None
    heartbeat_at: datetime | None = None
    quality: str | None = None
    error_message: str | None = None
    created_at: datetime

    @classmethod
    def from_model(cls, s) -> "SessionOut":
        return cls(
            id=s.id,
            target_id=s.target_id,
            status=s.status,
            room_external_id=s.room_external_id,
            worker_id=s.worker_id,
            started_at=s.started_at,
            ended_at=s.ended_at,
            heartbeat_at=s.heartbeat_at,
            quality=s.quality,
            error_message=s.error_message,
            created_at=s.created_at,
        )


class RecordingOut(BaseModel):
    id: UUID
    session_id: UUID
    storage_key: str
    thumbnail_key: str | None = None
    file_size_bytes: int | None = None
    duration_seconds: int | None = None
    resolution: str | None = None
    video_codec: str | None = None
    audio_codec: str | None = None
    format: str
    storage_tier: str
    state: str = "active"
    delete_progress_done: int = 0
    delete_progress_total: int = 0
    delete_error: str | None = None
    created_at: datetime

    @classmethod
    def from_model(cls, f) -> "RecordingOut":
        from packages.core.settings import get_settings
        return cls(
            id=f.id,
            session_id=f.session_id,
            storage_key=f.storage_key,
            thumbnail_key=f.thumbnail_key,
            file_size_bytes=f.file_size_bytes,
            duration_seconds=f.duration_seconds,
            resolution=f.resolution,
            video_codec=f.video_codec,
            audio_codec=f.audio_codec,
            format=f.format,
            storage_tier=get_settings().storage_backend,
            state=getattr(f, "state", "active"),
            delete_progress_done=getattr(f, "delete_progress_done", 0),
            delete_progress_total=getattr(f, "delete_progress_total", 0),
            delete_error=getattr(f, "delete_error", None),
            created_at=f.created_at,
        )


class WebhookCreate(BaseModel):
    url: HttpUrl
    event_types: list[EventType]
    target_id: UUID | None = None
    secret: str | None = None


class WebhookOut(BaseModel):
    id: UUID
    url: str
    event_types: list[str]
    target_id: UUID | None = None
    is_enabled: bool

    @classmethod
    def from_model(cls, w) -> "WebhookOut":
        return cls(
            id=w.id,
            url=w.url,
            event_types=list(w.event_types or []),
            target_id=w.target_id,
            is_enabled=w.is_enabled,
        )


class PlatformOut(BaseModel):
    code: str
    display_name: str
    is_enabled: bool

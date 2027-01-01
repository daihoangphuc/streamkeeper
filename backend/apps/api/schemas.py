"""Pydantic v2 request/response schemas for the v1 API."""
from __future__ import annotations

import re
from datetime import datetime
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, BeforeValidator, Field, HttpUrl, field_validator

from packages.core.domain import EventType, QualityPref
from packages.core.net import is_disallowed_ip, is_internal_hostname, parse_ip_literal
from packages.core.timeutil import as_utc

# Use this instead of a bare `datetime` on any response field, so SQLite naive
# timestamps always serialize with an explicit UTC offset.
UtcDatetime = Annotated[datetime, BeforeValidator(as_utc)]

_PUBLIC_STORAGE_REDACT_RE = re.compile(
    r"https?://api\.telegram\.org\S*"
    r"|https?://t\.me/\S*"
    r"|/var/lib/telegram\S*"
    r"|bot\d+:[A-Za-z0-9_-]+"
    r"|telegram[-_ ]?bot[-_ ]?api"
    r"|local[-_ ]?bot[-_ ]?api"
    r"|bot[-_ ]?api"
    r"|telegram|telethon|pyrogram|mtproto|tg_cache"
    r"|FloodWait(?:Error)?|sendDocument|getFile",
    re.IGNORECASE,
)


def public_storage_tier(backend: str | None) -> str:
    """Expose opaque storage tier labels to API clients without revealing backend vendor."""
    clean = (backend or "").strip().lower()
    if clean == "local":
        return "local"
    return "cloud"


def sanitize_public_error_text(text: str | None) -> str | None:
    """Scrub upstream storage vendor tokens/names from client-facing error messages."""
    if not text:
        return text
    return _PUBLIC_STORAGE_REDACT_RE.sub("cloud storage", text)


class TargetCreate(BaseModel):
    platform: str = "tiktok"
    username: str
    quality_pref: QualityPref | None = None
    check_interval_seconds: int | None = Field(default=None, ge=5, le=3600)
    avatar_url: str | None = Field(default=None, max_length=512)
    display_name: str | None = Field(default=None, max_length=120)

    @field_validator("avatar_url")
    @classmethod
    def _validate_avatar_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if len(cleaned) > 512 or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
            raise ValueError("Invalid avatar_url")
        parts = urlsplit(cleaned)
        try:
            _ = parts.port
        except ValueError as exc:
            raise ValueError("Invalid avatar_url port") from exc
        if parts.scheme.lower() != "https" or not parts.hostname:
            raise ValueError("avatar_url must use https://")
        if parts.username or parts.password:
            raise ValueError("avatar_url must not contain credentials")
        if is_internal_hostname(parts.hostname):
            raise ValueError("avatar_url hostname is not allowed")
        ip = parse_ip_literal(parts.hostname)
        if ip is not None and is_disallowed_ip(ip):
            raise ValueError("avatar_url IP address is not allowed")
        return cleaned

    @field_validator("display_name")
    @classmethod
    def _validate_display_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = "".join(ch for ch in value if ord(ch) >= 32 and ord(ch) != 127).strip()
        return cleaned[:120] if cleaned else None


class TargetBulkCreate(BaseModel):
    platform: str = "tiktok"
    usernames: list[str] = Field(min_length=1, max_length=500)
    quality_pref: QualityPref | None = None
    check_interval_seconds: int | None = Field(default=None, ge=5, le=3600)


class TargetUpdate(BaseModel):
    enabled: bool | None = None
    quality_pref: QualityPref | None = None
    check_interval_seconds: int | None = Field(default=None, ge=5, le=3600)
    is_favorite: bool | None = None


class TargetOut(BaseModel):
    id: UUID
    platform: str
    username: str
    status: str
    quality_pref: str
    check_interval_seconds: int
    last_checked_at: UtcDatetime | None = None
    last_live_at: UtcDatetime | None = None
    is_live: bool = False
    is_favorite: bool = False
    # Ho so hien thi. Cot da co san trong bang targets tu lau nhung API chua
    # bao gio tra ve, nen UI buoc phai ve avatar chu cai. Gio expose ra de
    # /targets dung dung avatar that giong trang /discovery.
    display_name: str | None = None
    avatar_url: str | None = None

    @classmethod
    def from_model(
        cls,
        target,
        platform_code: str,
        is_live: bool | None = None,
        user_target=None,
    ) -> "TargetOut":
        live_flag = bool(getattr(target, "is_live", False)) if is_live is None else bool(is_live)
        status = user_target.status if user_target and getattr(user_target, "status", None) else target.status
        quality_pref = user_target.quality_pref if user_target and getattr(user_target, "quality_pref", None) else target.quality_pref
        check_interval_seconds = user_target.check_interval_seconds if user_target and getattr(user_target, "check_interval_seconds", None) else target.check_interval_seconds
        is_favorite = bool(getattr(user_target, "is_favorite", False)) if user_target is not None else False
        return cls(
            id=target.id,
            platform=platform_code,
            username=target.external_username,
            status=status,
            quality_pref=quality_pref,
            check_interval_seconds=check_interval_seconds,
            last_checked_at=target.last_checked_at,
            last_live_at=target.last_live_at,
            is_live=live_flag,
            is_favorite=is_favorite,
            display_name=getattr(target, "display_name", None),
            avatar_url=getattr(target, "avatar_url", None),
        )


class TargetBulkCreateOut(BaseModel):
    created: list[TargetOut] = Field(default_factory=list)
    created_count: int = 0
    existing_count: int = 0
    quota_limit: int = 0


class SessionOut(BaseModel):
    id: UUID
    target_id: UUID
    status: str
    room_external_id: str | None = None
    title: str | None = None
    worker_id: str | None = None
    started_at: UtcDatetime | None = None
    ended_at: UtcDatetime | None = None
    heartbeat_at: UtcDatetime | None = None
    quality: str | None = None
    error_message: str | None = None
    created_at: UtcDatetime

    @classmethod
    def from_model(cls, s, *, include_internal: bool = True) -> "SessionOut":
        return cls(
            id=s.id,
            target_id=s.target_id,
            status=s.status,
            room_external_id=s.room_external_id if include_internal else None,
            title=getattr(s, "title", None),
            worker_id=s.worker_id if include_internal else None,
            started_at=s.started_at,
            ended_at=s.ended_at,
            heartbeat_at=s.heartbeat_at if include_internal else None,
            quality=s.quality,
            error_message=sanitize_public_error_text(s.error_message) if include_internal else None,
            created_at=s.created_at,
        )


class RecordingOut(BaseModel):
    id: UUID
    session_id: UUID
    target_id: UUID | None = None
    session_started_at: UtcDatetime | None = None
    storage_key: str
    title: str | None = None
    thumbnail_key: str | None = None
    thumbnail_url: str | None = None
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
    created_at: UtcDatetime

    @classmethod
    def from_model(
        cls,
        f,
        thumbnail_url: str | None = None,
        title: str | None = None,
        target_id: UUID | None = None,
        session_started_at=None,
        *,
        include_internal: bool = True,
    ) -> "RecordingOut":
        from packages.core.settings import get_settings
        raw_delete_error = getattr(f, "delete_error", None)
        delete_error = (
            sanitize_public_error_text(raw_delete_error)
            if include_internal
            else ("Deletion failed" if raw_delete_error else None)
        )
        return cls(
            id=f.id,
            session_id=f.session_id,
            target_id=target_id,
            session_started_at=session_started_at,
            storage_key=f.storage_key if include_internal else "",
            title=title,
            thumbnail_key=f.thumbnail_key if include_internal else None,
            thumbnail_url=thumbnail_url,
            file_size_bytes=f.file_size_bytes,
            duration_seconds=f.duration_seconds,
            resolution=f.resolution,
            video_codec=f.video_codec,
            audio_codec=f.audio_codec,
            format=f.format,
            storage_tier=public_storage_tier(get_settings().storage_backend),
            state=getattr(f, "state", "active"),
            delete_progress_done=getattr(f, "delete_progress_done", 0),
            delete_progress_total=getattr(f, "delete_progress_total", 0),
            delete_error=delete_error,
            created_at=f.created_at,
        )

    @classmethod
    async def from_model_async(
        cls,
        f,
        title: str | None = None,
        target_id: UUID | None = None,
        session_started_at=None,
        *,
        include_internal: bool = True,
    ) -> "RecordingOut":
        from packages.storage import get_storage
        thumb_url = None
        if f.thumbnail_key:
            try:
                thumb_url = await get_storage().presign_download(f.thumbnail_key)
            except Exception:
                pass
        return cls.from_model(
            f,
            thumbnail_url=thumb_url,
            title=title,
            target_id=target_id,
            session_started_at=session_started_at,
            include_internal=include_internal,
        )


class RecordingDeleteOut(BaseModel):
    """Ket qua DELETE /recordings/{id}: xoa la ASYNC (202), state=deleting."""

    detail: str
    recording_id: UUID


class RecordingBulkDeleteIn(BaseModel):
    """Payload POST /recordings/bulk-delete: xoa hang loat trong 1 transaction."""

    recording_ids: list[UUID] = Field(min_length=1, max_length=500)


class RecordingBulkDeleteOut(BaseModel):
    """Ket qua POST /recordings/bulk-delete (202 Accepted)."""

    detail: str = "deletion_accepted"
    accepted_count: int = 0
    queued_delete_count: int = 0
    unlinked_count: int = 0
    not_found_count: int = 0
    deleting_recordings: list[str] = Field(default_factory=list)


class PlaybackOut(BaseModel):
    """URL cho player + dinh dang de SPA biet dua cho hls.js hay <video src>."""

    url: str
    format: str
    qoe_sample_rate: float = 1.0


def _reject_bool(value):
    if isinstance(value, bool):
        raise ValueError("boolean is not a number")
    return value


_QoeMs = Annotated[float, BeforeValidator(_reject_bool), Field(ge=0, le=180_000)]
_QoeCount = Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=10_000)]


class PlaybackQoeStartup(BaseModel):
    outcome: str = "never_played"
    mount_to_ready_ms: _QoeMs | None = None
    click_to_frame_ms: _QoeMs | None = None
    preloaded: bool = False
    resume: bool = False
    attempts: _QoeCount = 0

    @field_validator("outcome")
    @classmethod
    def _outcome(cls, v: str) -> str:
        return v if v in ("played", "abandoned", "error", "never_played") else "never_played"


class PlaybackQoeSeeks(BaseModel):
    count: _QoeCount = 0
    buffered_count: _QoeCount = 0
    cold_count: _QoeCount = 0
    superseded_count: _QoeCount = 0
    latency_ms: list[_QoeMs] = Field(default_factory=list, max_length=20)
    buffered_latency_ms: list[_QoeMs] = Field(default_factory=list, max_length=20)


class PlaybackQoeStalls(BaseModel):
    count: _QoeCount = 0
    duration_ms: list[_QoeMs] = Field(default_factory=list, max_length=20)


class PlaybackQoeWatch(BaseModel):
    play_ms: Annotated[float, BeforeValidator(_reject_bool), Field(ge=0, le=43_200_000)] = 0
    pause_count: _QoeCount = 0
    ended: bool = False
    position_s: Annotated[float, BeforeValidator(_reject_bool), Field(ge=0, le=86_400)] = 0
    duration_s: Annotated[float, BeforeValidator(_reject_bool), Field(ge=0, le=86_400)] = 0


class PlaybackQoeFrag(BaseModel):
    count: _QoeCount = 0
    bytes: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=100_000_000_000)] = 0
    duration_median_ms: _QoeMs | None = None
    duration_p95_ms: _QoeMs | None = None
    target_duration_s: Annotated[float, BeforeValidator(_reject_bool), Field(ge=0, le=180)] | None = None
    level_bitrate_bps: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=200_000_000)] = 0
    level_width: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=7680)] = 0
    level_height: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=7680)] = 0
    levels_count: _QoeCount = 0
    level_switches: _QoeCount = 0
    bw_estimate_bps: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=200_000_000)] = 0


class PlaybackQoeErrors(BaseModel):
    fatal_count: _QoeCount = 0
    network_count: _QoeCount = 0
    media_count: _QoeCount = 0
    recoveries: _QoeCount = 0


class PlaybackQoeClient(BaseModel):
    browser: str = "other"
    mobile: bool = False
    effective_type: str = ""
    save_data: bool = False

    @field_validator("browser")
    @classmethod
    def _browser(cls, v: str) -> str:
        return v if v in ("chrome", "safari", "firefox", "edge", "other") else "other"

    @field_validator("effective_type")
    @classmethod
    def _eff(cls, v: str) -> str:
        return v if v in ("slow-2g", "2g", "3g", "4g", "") else ""


class PlaybackQoeIn(BaseModel):
    """Client QoE summary. Enums + capped numbers only: no free text, no PII,
    no log-injection surface. Unknown fields are ignored (forward compat)."""

    v: int = 1
    view_id: str = Field(default="", max_length=64)
    seq: _QoeCount = 0
    final: bool = False
    reason: str = "interval"
    engine: str = "hlsjs"
    startup: PlaybackQoeStartup = Field(default_factory=PlaybackQoeStartup)
    seeks: PlaybackQoeSeeks = Field(default_factory=PlaybackQoeSeeks)
    stalls: PlaybackQoeStalls = Field(default_factory=PlaybackQoeStalls)
    watch: PlaybackQoeWatch = Field(default_factory=PlaybackQoeWatch)
    frag: PlaybackQoeFrag = Field(default_factory=PlaybackQoeFrag)
    errors: PlaybackQoeErrors = Field(default_factory=PlaybackQoeErrors)
    client: PlaybackQoeClient = Field(default_factory=PlaybackQoeClient)
    dropped_frames: _QoeCount = 0
    total_frames: Annotated[int, BeforeValidator(_reject_bool), Field(ge=0, le=10_000_000)] = 0

    @field_validator("v")
    @classmethod
    def _version(cls, v: int) -> int:
        if v != 1:
            raise ValueError("unsupported qoe version")
        return v

    @field_validator("engine")
    @classmethod
    def _engine(cls, v: str) -> str:
        return v if v in ("hlsjs", "native", "mp4") else "hlsjs"

    @field_validator("reason")
    @classmethod
    def _reason(cls, v: str) -> str:
        allowed = ("startup", "interval", "hidden", "pagehide", "ended", "error", "unmount")
        return v if v in allowed else "interval"

    @field_validator("view_id")
    @classmethod
    def _view_id(cls, v: str) -> str:
        return v if re.fullmatch(r"[A-Za-z0-9-]{0,64}", v or "") else ""


class MediaUrlOut(BaseModel):
    """URL da ky tra ve dang JSON khi client khong the nhan 302 (fetch)."""

    url: str


class ExportJobOut(BaseModel):
    """Job remux HLS -> MP4. POST tra ve tap con; GET tra ve day du."""

    job_id: str
    state: str
    phase: str | None = None
    percent: float = 0.0
    queue_position: int = 0
    downloaded: int | None = None
    download_total: int | None = None
    out_time_seconds: float | None = None
    duration_seconds: float | None = None
    error: str | None = None
    download_url: str | None = None
    cached: bool = False


class TargetStopOut(BaseModel):
    """Ket qua POST /targets/{id}/stop."""

    detail: str
    stopped_sessions: list[str] = Field(default_factory=list)
    already_stopping: bool = False


class EventsTicketOut(BaseModel):
    """Ticket HMAC ngan han cho EventSource (thay cho api key raw trong URL)."""

    url: str
    expires_at: int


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


class ProfileSuggestionOut(BaseModel):
    """One typeahead suggestion for the Add-a-target form.

    `platform` is the platform code so the UI can render a chip and submit the
    right value straight back to POST /targets without another lookup.
    """

    platform: str
    username: str
    display_name: str | None = None
    avatar_url: str | None = None
    follower_count: int | None = None
    is_live: bool = False
    room_id: str | None = None
    profile_url: str | None = None
    verified: bool = False

    @classmethod
    def from_model(cls, s) -> "ProfileSuggestionOut":
        return cls(
            platform=s.platform_code,
            username=s.username,
            display_name=s.display_name,
            avatar_url=s.avatar_url,
            follower_count=s.follower_count,
            is_live=s.is_live,
            room_id=s.room_id,
            profile_url=s.profile_url,
            verified=s.verified,
        )


class ProfileSearchOut(BaseModel):
    """Envelope for a typeahead answer.

    `supported=False` means "this platform's adapter cannot search" (not an
    error): the form falls back to plain manual entry. `cached=True` means the
    answer came from the short-lived server cache. `degraded=True` means the
    platform search itself failed or timed out — the list may be incomplete and
    was not cached, so the UI should offer a retry instead of claiming the
    profile does not exist.
    """

    query: str
    platform: str
    supported: bool = True
    cached: bool = False
    degraded: bool = False
    results: list[ProfileSuggestionOut] = Field(default_factory=list)


class TargetDeleteOut(BaseModel):
    """Result of DELETE /targets/{id}.

    `purged=True` -> the target row itself was removed (nothing referenced it).
    `purged=False` -> it kept recording history, so the row was archived instead;
    either way it is gone from the API and from the poller, and re-adding the
    same username starts from a clean, active state.
    """

    detail: str
    purged: bool = False
    archived: bool = False
    stopped_sessions: list[str] = Field(default_factory=list)
    # Recordings queued for deletion (files + their Telegram segments).
    deleting_recordings: list[str] = Field(default_factory=list)


class TargetBulkDeleteIn(BaseModel):
    """Payload POST /targets/bulk-delete: xoa nhieu target trong 1 transaction."""

    target_ids: list[UUID] = Field(min_length=1, max_length=200)


class TargetBulkDeleteOut(BaseModel):
    """Ket qua POST /targets/bulk-delete."""

    detail: str
    deleted_count: int = 0
    purged_count: int = 0
    archived_count: int = 0
    not_found_count: int = 0
    stopped_sessions: list[str] = Field(default_factory=list)
    deleting_recordings: list[str] = Field(default_factory=list)

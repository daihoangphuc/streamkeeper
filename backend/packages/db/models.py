"""SQLAlchemy 2.0 ORM models mirroring the schema in README section 8.

Relationships that the async code touches synchronously use lazy="selectin" so
they are eagerly loaded and safe to access outside an await.
"""
from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

from packages.core.ids import uuid7


class Base(DeclarativeBase):
    pass


class Platform(Base):
    __tablename__ = "platforms"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    code: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    display_name: Mapped[str] = mapped_column(Text, nullable=False)
    adapter_class: Mapped[str] = mapped_column(Text, nullable=False)
    is_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    targets: Mapped[list[Target]] = relationship(back_populates="platform")


class Target(Base):
    __tablename__ = "targets"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    platform_id: Mapped[int] = mapped_column(ForeignKey("platforms.id"), nullable=False)
    external_username: Mapped[str] = mapped_column(Text, nullable=False)
    external_user_id: Mapped[str | None] = mapped_column(Text)
    display_name: Mapped[str | None] = mapped_column(Text)
    avatar_url: Mapped[str | None] = mapped_column(Text)
    # Stored as TEXT (not a native PG ENUM). Native enums caused asyncpg bind
    # params to be typed as varchar -> "operator does not exist: target_status =
    # character varying" on every query. Values are validated at the API layer
    # (Pydantic) via packages.core.domain enums. See migration 0002.
    status: Mapped[str] = mapped_column(Text, nullable=False, default="active", server_default="active")
    quality_pref: Mapped[str] = mapped_column(Text, nullable=False, default="source", server_default="source")
    check_interval_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=60)
    last_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_live_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    is_live: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    consecutive_failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    # Mapped to the DB column "metadata" (which is reserved on the SQLAlchemy class).
    metadata_json: Mapped[dict] = mapped_column("metadata", JSON().with_variant(JSONB, "postgresql"), nullable=False, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    platform: Mapped[Platform] = relationship(back_populates="targets", lazy="selectin")

    __table_args__ = (
        UniqueConstraint("platform_id", "external_username", name="uq_target_platform_username"),
        Index("idx_targets_status", "status"),
        Index(
            "idx_targets_is_live",
            "is_live",
            postgresql_where=text("is_live IS TRUE"),
            sqlite_where=text("is_live = 1"),
        ),
    )


class User(Base):
    __tablename__ = "users"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    auth_subject: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True, index=True)
    email: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    name: Mapped[str | None] = mapped_column(Text, nullable=True)
    picture: Mapped[str | None] = mapped_column(Text, nullable=True)
    api_key_hash: Mapped[str | None] = mapped_column(Text, nullable=True)
    role: Mapped[str] = mapped_column(Text, nullable=False, default="member", server_default="member")
    plan_tier: Mapped[str | None] = mapped_column(Text, nullable=True, default=None)
    max_targets_override: Mapped[int | None] = mapped_column(Integer, nullable=True, default=None)
    plan_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, default=None)
    is_suspended: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    suspended_reason: Mapped[str | None] = mapped_column(Text, nullable=True, default=None)
    privacy_consent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True, default=None)
    privacy_policy_version: Mapped[str | None] = mapped_column(Text, nullable=True, default=None)
    telegram_chat_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    telegram_bot_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    s3_endpoint_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    s3_region: Mapped[str | None] = mapped_column(String(64), nullable=True)
    s3_bucket: Mapped[str | None] = mapped_column(String(128), nullable=True)
    s3_access_key_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    s3_secret_access_key: Mapped[str | None] = mapped_column(Text, nullable=True)
    s3_prefix: Mapped[str | None] = mapped_column(String(256), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index("ix_users_api_key_hash", "api_key_hash"),
        Index("ix_users_plan_expires_at", "plan_expires_at"),
    )


class Organization(Base):
    __tablename__ = "organizations"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    slug: Mapped[str] = mapped_column(Text, unique=True, nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class OrganizationMember(Base):
    __tablename__ = "organization_members"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    organization_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(Text, nullable=False, default="member")
    joined_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Role(Base):
    __tablename__ = "roles"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)


class Permission(Base):
    __tablename__ = "permissions"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    code: Mapped[str] = mapped_column(Text, unique=True, nullable=False, index=True)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)


class RolePermission(Base):
    __tablename__ = "role_permissions"

    role_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("roles.id", ondelete="CASCADE"), primary_key=True
    )
    permission_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("permissions.id", ondelete="CASCADE"), primary_key=True
    )


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    action: Mapped[str] = mapped_column(Text, nullable=False, index=True)
    resource_type: Mapped[str] = mapped_column(Text, nullable=False)
    resource_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    payload_json: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    ip_address: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), index=True)

    __table_args__ = (
        Index("ix_audit_logs_user_created", "user_id", "created_at"),
    )


class UserTarget(Base):
    __tablename__ = "user_targets"

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    target_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("targets.id"), primary_key=True)
    status: Mapped[str] = mapped_column(Text, nullable=False, default="active", server_default="active")
    quality_pref: Mapped[str] = mapped_column(Text, nullable=False, default="source", server_default="source")
    check_interval_seconds: Mapped[int] = mapped_column(Integer, nullable=False, default=60, server_default="60")
    is_favorite: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    added_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index("ix_user_targets_target_id", "target_id"),
    )


class UserRecording(Base):
    __tablename__ = "user_recordings"

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), primary_key=True)
    recording_file_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recording_files.id", ondelete="CASCADE"), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index("ix_user_recordings_user_id", "user_id"),
        Index("ix_user_recordings_recording_file_id", "recording_file_id"),
    )


class RecordingSession(Base):
    __tablename__ = "recording_sessions"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    target_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("targets.id"), nullable=False)
    status: Mapped[str] = mapped_column(Text, nullable=False, default="pending", server_default="pending")
    room_external_id: Mapped[str | None] = mapped_column(Text)
    title: Mapped[str | None] = mapped_column(Text)
    worker_id: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    quality: Mapped[str | None] = mapped_column(Text)
    error_message: Mapped[str | None] = mapped_column(Text)
    retry_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    stop_requested: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")
    phase: Mapped[str | None] = mapped_column(Text)
    node_region: Mapped[str | None] = mapped_column(Text)
    # Immutable BYOS routing snapshot captured at session open/claim so a second
    # user joining mid-stream or toggling BYOS settings cannot split segments
    # across Telegram chats/bots and cause permanent playback 502s.
    storage_mode: Mapped[str | None] = mapped_column(Text, nullable=True)
    storage_chat_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    storage_bot_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    progress_done: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    progress_total: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    progress_bytes_done: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    progress_bytes_total: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    progress_updated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Durable finalize retry schedule: set (fenced by retry_count) when a
    # finalize attempt fails/pauses/is cancelled, cleared by claim_finalize
    # and on completion. The backend-agnostic sweeper in reconcile.py
    # re-enqueues finalizing sessions whose next_retry_at has come due, so a
    # restart / queue-full / cancellation no longer loses the retry.
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    # One target can have only one non-terminal recording.  A partial index is
    # supported by both PostgreSQL and SQLite, so concurrent pollers receive a
    # database-level answer instead of relying on an in-memory snapshot.
    __table_args__ = (
        Index(
            "uq_recording_sessions_active_target",
            "target_id",
            unique=True,
            postgresql_where=text("status IN ('pending', 'claimed', 'recording', 'finalizing')"),
            sqlite_where=text("status IN ('pending', 'claimed', 'recording', 'finalizing')"),
        ),
        # Hot lookups by owning worker: node detail active-session list and the
        # per-node finished count in apps/api/routers/nodes.py.
        Index("idx_recording_sessions_worker_id", "worker_id"),
        Index("idx_recording_sessions_worker_status", "worker_id", "status"),
        # The SSE broadcaster orders by created_at DESC LIMIT 300 on every poll
        # (thousands of times/day); keep it indexed so history growth cannot
        # turn that hot query into a full scan + sort on a 1-CPU VPS.
        Index("ix_recording_sessions_created_at", "created_at"),
        Index("idx_recording_sessions_target_id", "target_id"),
        Index("idx_recording_sessions_target_created", "target_id", "created_at"),
        Index("idx_recording_sessions_status", "status"),
        # Finalize retry sweeper: status='finalizing' AND next_retry_at<=now.
        Index(
            "idx_recording_sessions_status_next_retry",
            "status",
            "next_retry_at",
        ),
    )


class RecordingFile(Base):
    __tablename__ = "recording_files"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("recording_sessions.id"), nullable=False)
    owner_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    thumbnail_key: Mapped[str | None] = mapped_column(Text)
    # Sprite sheet storyboard (`<base>/storyboard.jpg`) cho scrubbing preview;
    # NULL voi ban ghi cu hoac khong sinh duoc (see postprocess_worker.storyboard).
    storyboard_key: Mapped[str | None] = mapped_column(Text)
    file_size_bytes: Mapped[int | None] = mapped_column(BigInteger)
    duration_seconds: Mapped[int | None] = mapped_column(Integer)
    resolution: Mapped[str | None] = mapped_column(Text)
    video_codec: Mapped[str | None] = mapped_column(Text)
    audio_codec: Mapped[str | None] = mapped_column(Text)
    # "mp4" (single progressive file) or "hls" (storage_key points at index.m3u8
    # and segment_count .ts files sit next to it in the same prefix).
    format: Mapped[str] = mapped_column(Text, nullable=False, default="mp4")
    segment_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    # Inclusive segment index bounds for per-user virtual clips sliced from a
    # shared RecordingSession. NULL means full-session legacy recording.
    start_seg_idx: Mapped[int | None] = mapped_column(Integer, nullable=True)
    end_seg_idx: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Low ABR rendition: NULL = legacy/not queued, pending/ready/failed/
    # skipped. Only full-session HLS rows; master.m3u8 served when ready.
    low_variant_state: Mapped[str | None] = mapped_column(Text, nullable=True)
    low_variant_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    checksum: Mapped[str | None] = mapped_column(Text)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="active", server_default="active")
    delete_progress_done: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    delete_progress_total: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    delete_error: Mapped[str | None] = mapped_column(Text)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        # One physical RecordingSession can produce multiple per-user RecordingFile
        # clips (each with its own start_seg_idx..end_seg_idx slice and distinct
        # manifest storage_key), while duplicate (session_id, storage_key) rows are
        # rejected at the database level.
        UniqueConstraint("session_id", "storage_key", name="uq_recording_files_session_storage_key"),
        Index("idx_recording_files_session_id", "session_id"),
        Index("idx_recording_files_owner_user_id", "owner_user_id"),
        # Hot query: delete sweeper (WHERE state='deleting') + retention
        # (WHERE state='active') + SSE deleting snapshot.
        Index("idx_recording_files_state", "state"),
        Index("idx_recording_files_created_at", "created_at"),
        Index("idx_recording_files_low_variant_state", "low_variant_state"),
        Index("idx_recording_files_state_created_at", "state", "created_at"),
    )


class UserRecordingWindow(Base):
    """Per-user capture interval on a shared physical RecordingSession.

    Allows N users to share 1 FFmpeg ingest stream & 1 set of uploaded HLS
    segments while giving each user an independent start/pause clip window.
    """

    __tablename__ = "user_recording_windows"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("recording_sessions.id", ondelete="CASCADE"), nullable=False
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False
    )
    target_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("targets.id", ondelete="CASCADE"), nullable=False
    )
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    start_seg_idx: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    end_seg_idx: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # "recording" | "awaiting_session_end" | "finalizing" | "completed" | "empty" | "failed"
    status: Mapped[str] = mapped_column(
        Text, nullable=False, default="recording", server_default="recording"
    )
    recording_file_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("recording_files.id", ondelete="SET NULL"), nullable=True
    )
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    __table_args__ = (
        Index("idx_urw_session_status", "session_id", "status"),
        Index("idx_urw_user_target_status", "user_id", "target_id", "status"),
        Index("idx_urw_status", "status"),
        Index("idx_urw_recording_file_id", "recording_file_id"),
    )


class Webhook(Base):
    __tablename__ = "webhooks"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id"), nullable=False)
    target_id: Mapped[uuid.UUID | None] = mapped_column(ForeignKey("targets.id"))
    url: Mapped[str] = mapped_column(Text, nullable=False)
    event_types: Mapped[list[str]] = mapped_column(JSON().with_variant(ARRAY(Text), "postgresql"), nullable=False)
    secret: Mapped[str] = mapped_column(Text, nullable=False)
    is_enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index("ix_webhooks_user_id", "user_id"),
    )


class TelegramObject(Base):
    __tablename__ = "telegram_objects"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    storage_key: Mapped[str] = mapped_column(Text, nullable=False)
    file_id: Mapped[str | None] = mapped_column(Text)
    message_id: Mapped[int | None] = mapped_column(BigInteger)
    chat_id: Mapped[str | None] = mapped_column(Text)
    bot_id: Mapped[str | None] = mapped_column(Text)
    size_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False, default=0, server_default="0")
    sha256: Mapped[str | None] = mapped_column(Text)
    content_type: Mapped[str] = mapped_column(Text, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="pending", server_default="pending")
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_error: Mapped[str | None] = mapped_column(Text)
    file_path_cache: Mapped[str | None] = mapped_column(Text)
    file_path_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    refcount: Mapped[int] = mapped_column(Integer, nullable=False, default=1, server_default="1")
    # R2 segment mirror lifecycle: None (not eligible/legacy) | pending | mirrored | failed
    r2_state: Mapped[str | None] = mapped_column(Text, nullable=True)
    r2_mirrored_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    r2_last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    r2_attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    __table_args__ = (
        Index("ix_telegram_objects_storage_key", "storage_key", unique=True),
        Index("ix_telegram_objects_sha256", "sha256"),
        Index("ix_telegram_objects_state", "state"),
        Index("ix_telegram_objects_file_id_state", "file_id", "state"),
        Index("ix_telegram_objects_r2_state", "r2_state"),
    )


class WorkerNode(Base):
    __tablename__ = "worker_nodes"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    node_name: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    hostname: Mapped[str | None] = mapped_column(Text)
    ip_address: Mapped[str | None] = mapped_column(Text)
    region: Mapped[str] = mapped_column(Text, nullable=False, default="default", server_default="default")
    max_slots: Mapped[int] = mapped_column(Integer, nullable=False, default=5, server_default="5")
    active_slots: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    cpu_usage_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    memory_usage_pct: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    disk_free_gb: Mapped[float] = mapped_column(Float, nullable=False, default=0.0, server_default="0")
    status: Mapped[str] = mapped_column(Text, nullable=False, default="online", server_default="online")
    auth_token_hash: Mapped[str | None] = mapped_column(Text)
    version: Mapped[str | None] = mapped_column(Text)
    system_info: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # Scheduling tier pinned by an admin (1=Primary VPS, 2=Free PaaS, 3=Smol).
    # NULL = derive from admin-chosen node_name only; node-reported
    # hostname/system_info must never re-tier a node.
    admin_tier: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    __table_args__ = (
        Index("ix_worker_nodes_status", "status"),
        Index("ix_worker_nodes_region", "region"),
    )


class EdgeNodeToken(Base):
    __tablename__ = "edge_node_tokens"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    node_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("worker_nodes.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash: Mapped[str] = mapped_column(Text, nullable=False, unique=True)
    scopes: Mapped[list[str]] = mapped_column(JSON, nullable=False, default=list)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class PaymentOrder(Base):
    __tablename__ = "payment_orders"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    order_code: Mapped[str] = mapped_column(Text, nullable=False, unique=True, index=True)
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    plan_tier: Mapped[str] = mapped_column(Text, nullable=False)
    billing_cycle: Mapped[str] = mapped_column(Text, nullable=False, default="monthly")
    amount_vnd: Mapped[int] = mapped_column(Integer, nullable=False)
    currency: Mapped[str] = mapped_column(Text, nullable=False, default="VND")
    duration_days: Mapped[int] = mapped_column(Integer, nullable=False, default=30)
    status: Mapped[str] = mapped_column(Text, nullable=False, default="pending", index=True)
    provider: Mapped[str] = mapped_column(Text, nullable=False, default="polar")
    provider_tx_id: Mapped[str | None] = mapped_column(Text, nullable=True, unique=True, index=True)
    polar_subscription_id: Mapped[str | None] = mapped_column(Text, nullable=True, index=True)
    checkout_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    note: Mapped[str | None] = mapped_column(Text, nullable=True)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    refunded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    refund_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now(), nullable=False)

    __table_args__ = (
        Index("ix_payment_orders_user_created", "user_id", "created_at"),
        Index("ix_payment_orders_status_expires", "status", "expires_at"),
    )


class ProcessedWebhookEvent(Base):
    """Durable idempotency log preventing webhook replays across 24h queue delivery windows."""

    __tablename__ = "processed_webhook_events"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    provider: Mapped[str] = mapped_column(Text, nullable=False)
    webhook_id: Mapped[str] = mapped_column(Text, nullable=False)
    event_type: Mapped[str | None] = mapped_column(Text, nullable=True)
    received_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    __table_args__ = (
        UniqueConstraint("provider", "webhook_id", name="uq_processed_webhook_provider_id"),
    )


class RevokedIdentity(Base):
    """Zero-PII revocation tombstones preventing stale OIDC tokens from re-creating deleted users."""

    __tablename__ = "revoked_identities"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid7)
    identity_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    revoked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    reason: Mapped[str] = mapped_column(
        Text, nullable=False, default="deleted", server_default="deleted"
    )

    __table_args__ = (
        Index("ix_revoked_identities_identity_hash", "identity_hash", unique=True),
    )


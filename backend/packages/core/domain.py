"""Shared domain enums, mirroring the Postgres ENUM types in the schema."""
from __future__ import annotations

from enum import Enum


class TargetStatus(str, Enum):
    ACTIVE = "active"
    PAUSED = "paused"
    ERROR = "error"
    NOT_FOUND = "not_found"
    # A target nobody watches any more, but whose recording history still
    # references it (FK from recording_sessions). It is invisible in the API and
    # skipped by the poller. Re-adding the same username revives it as ACTIVE
    # with every counter reset -- see apps/api/routers/targets.py.
    ARCHIVED = "archived"


class SessionStatus(str, Enum):
    PENDING = "pending"
    CLAIMED = "claimed"
    RECORDING = "recording"
    FINALIZING = "finalizing"
    COMPLETED = "completed"
    FAILED = "failed"
    ORPHANED = "orphaned"


class QualityPref(str, Enum):
    SOURCE = "source"
    FHD = "fhd"
    HD = "hd"
    SD = "sd"


class EventType(str, Enum):
    RECORDING_STARTED = "recording.started"
    RECORDING_FINISHED = "recording.finished"
    RECORDING_FAILED = "recording.failed"
    TARGET_ERROR = "target.error"

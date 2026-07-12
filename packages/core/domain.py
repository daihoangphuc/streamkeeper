"""Shared domain enums, mirroring the Postgres ENUM types in the schema."""
from __future__ import annotations

from enum import Enum


class TargetStatus(str, Enum):
    ACTIVE = "active"
    PAUSED = "paused"
    ERROR = "error"
    NOT_FOUND = "not_found"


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

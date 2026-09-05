"""Shared domain enums, mirroring the Postgres ENUM types in the schema."""
from __future__ import annotations

from enum import Enum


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

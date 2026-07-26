"""API timestamps must carry an explicit UTC offset.

Regression: the "Last live" column on /targets was hours off. Nothing was wrong
with the recorded value -- SQLite has no timestamp type, so DateTime(timezone=True)
round-trips through TEXT and hands back a *naive* datetime. Pydantic serialized it
without an offset, and JavaScript's `new Date("2026-07-26T12:34:30")` reads an
offset-less ISO string as **local** time, shifting every timestamp by the browser's
UTC offset (7 hours on Asia/Ho_Chi_Minh).

These tests pin the contract at the serialization boundary: whatever the database
layer hands over, the JSON leaving the API is an unambiguous instant.
"""
from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

from apps.api.schemas import RecordingOut, SessionOut, TargetOut


def _target(**overrides):
    base = dict(
        id=uuid4(),
        external_username="chan",
        status="active",
        quality_pref="source",
        check_interval_seconds=30,
        last_checked_at=None,
        last_live_at=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def test_naive_timestamp_is_reported_as_utc() -> None:
    naive = datetime(2026, 7, 26, 12, 34, 30)  # what SQLite gives back
    out = TargetOut.from_model(_target(last_live_at=naive), "tiktok")

    assert out.last_live_at is not None
    assert out.last_live_at.tzinfo is not None
    assert out.last_live_at.utcoffset() == timedelta(0)
    # The offset has to survive into the JSON, since that string is what the
    # browser parses.
    assert "2026-07-26T12:34:30" in out.model_dump_json()
    assert "Z" in out.model_dump_json() or "+00:00" in out.model_dump_json()


def test_aware_timestamp_is_left_alone() -> None:
    """PostgreSQL returns aware values; they must pass through unshifted."""
    aware = datetime(2026, 7, 26, 12, 34, 30, tzinfo=timezone(timedelta(hours=7)))
    out = TargetOut.from_model(_target(last_live_at=aware), "tiktok")

    assert out.last_live_at is not None
    assert out.last_live_at == aware
    # Same instant, i.e. 05:34:30 UTC -- not relabelled as UTC.
    assert out.last_live_at.astimezone(UTC).hour == 5


def test_missing_timestamp_stays_none() -> None:
    out = TargetOut.from_model(_target(), "tiktok")
    assert out.last_live_at is None
    assert out.last_checked_at is None


def test_session_and_recording_timestamps_are_utc() -> None:
    naive = datetime(2026, 7, 26, 1, 2, 3)

    session_out = SessionOut.from_model(
        SimpleNamespace(
            id=uuid4(),
            target_id=uuid4(),
            status="completed",
            room_external_id=None,
            worker_id=None,
            started_at=naive,
            ended_at=naive,
            heartbeat_at=naive,
            quality=None,
            error_message=None,
            created_at=naive,
        )
    )
    for value in (
        session_out.started_at,
        session_out.ended_at,
        session_out.heartbeat_at,
        session_out.created_at,
    ):
        assert value is not None
        assert value.utcoffset() == timedelta(0)

    recording_out = RecordingOut.from_model(
        SimpleNamespace(
            id=uuid4(),
            session_id=uuid4(),
            storage_key="recordings/x/index.m3u8",
            thumbnail_key=None,
            file_size_bytes=None,
            duration_seconds=None,
            resolution=None,
            video_codec=None,
            audio_codec=None,
            format="hls",
            state="active",
            delete_progress_done=0,
            delete_progress_total=0,
            delete_error=None,
            created_at=naive,
        )
    )
    assert recording_out.created_at.utcoffset() == timedelta(0)

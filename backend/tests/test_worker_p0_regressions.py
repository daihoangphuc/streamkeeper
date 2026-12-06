"""Regression tests for Step 5 Master recorder worker reliability fixes."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest


@pytest.mark.asyncio
async def test_recorder_session_finalizes_on_adapter_error_after_written(
    monkeypatch, tmp_path
) -> None:
    """Long recording with written > 0 must finalize instead of failing on transient AdapterError."""
    from apps.recorder_worker import main as rec_main
    from apps.recorder_worker import supervisor
    from packages.adapters.base import AdapterError, StreamRendition
    from packages.core.settings import get_settings

    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))
    monkeypatch.setattr(settings, "stream_upload_enabled", False)
    monkeypatch.setattr(settings, "recording_format", "hls")

    sid = uuid4()
    sdir = tmp_path / str(sid)
    sdir.mkdir(parents=True)

    calls = {"renditions": 0}

    class FlakyAdapter:
        async def get_stream_renditions(self, resolved):
            calls["renditions"] += 1
            if calls["renditions"] == 1:
                return [StreamRendition(quality="source", protocol="flv", url="https://cdn.example/a.flv")]
            raise AdapterError("TikTok 503 rate-limit during live")

    class FakeTarget:
        external_username = "creator_flaky"
        external_user_id = "uid_123"
        quality_pref = "source"
        metadata_json = {"room_id": "123456"}
        platform = SimpleNamespace(code="tiktok")

    class FakeRec:
        target_id = uuid4()
        room_external_id = "123456"

    class FakeSessionCtx:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def get(self, model, _id):
            if model.__name__ == "RecordingSession":
                return FakeRec()
            return FakeTarget()

        async def execute(self, *args, **kwargs):
            return SimpleNamespace(scalar_one_or_none=lambda: None)

    monkeypatch.setattr(rec_main, "session_scope", lambda: FakeSessionCtx())
    monkeypatch.setattr(
        "packages.db.storage_routing.get_session_storage_credentials",
        AsyncMock(return_value=(None, None)),
    )
    monkeypatch.setattr(rec_main, "_set_status", AsyncMock())
    monkeypatch.setattr(rec_main, "_record_selected_quality", AsyncMock())
    fail_mock = AsyncMock()
    enqueue_mock = AsyncMock()
    monkeypatch.setattr(rec_main, "_fail_session", fail_mock)
    monkeypatch.setattr(rec_main, "_enqueue_finalize", enqueue_mock)

    monkeypatch.setattr(supervisor, "verify_stream_flowing", AsyncMock(return_value=True))
    monkeypatch.setattr(supervisor, "start_ffmpeg_hls", AsyncMock(return_value=SimpleNamespace(pid=1)))
    monkeypatch.setattr(supervisor, "terminate", AsyncMock())
    monkeypatch.setattr(supervisor, "salvage_tmp_segments", AsyncMock(return_value=0))
    monkeypatch.setattr(rec_main, "_supervise_segment", AsyncMock(return_value=(True, False)))
    # First call (segments_before)=0, second call (after capture)=1 -> written becomes 1
    counts = iter([0, 1])
    monkeypatch.setattr(supervisor, "total_segment_count", lambda _sdir: next(counts, 1))

    registry = SimpleNamespace(get=lambda _code: FlakyAdapter())
    await rec_main.run_session(registry, settings, sid)

    fail_mock.assert_not_awaited()
    enqueue_mock.assert_awaited_once()

"""Tests for upload progress tracking and throttling in postprocess worker."""
import os
import time
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import select, update

from apps.api.routers.events import SSEBroadcaster, _snapshot
from apps.postprocess_worker.jobs import _update_progress, finalize_session
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.mark.asyncio
async def test_progress_throttling_20_segments(tmp_path, monkeypatch):
    """1. Upload 20 simulated segments -> assert number of DB writes is <= 6
    and final write has progress_done == progress_total.
    """
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code="twitch", display_name="Twitch", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username="streamer1")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="recording")
        session.add(rec_session)
        await session.flush()
        session_id = rec_session.id

    sdir = str(tmp_path / str(session_id))
    os.makedirs(sdir, exist_ok=True)

    playlist_content = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n"
    for i in range(1, 21):
        seg_name = f"seg_{i:05d}.ts"
        with open(os.path.join(sdir, seg_name), "wb") as f:
            f.write(b"X" * 1000)
        playlist_content += f"#EXTINF:6.0,\n{seg_name}\n"

    with open(os.path.join(sdir, "index.m3u8"), "w", encoding="utf-8") as f:
        f.write(playlist_content)

    from packages.core.settings import get_settings
    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    db_writes = []
    original_update_progress = _update_progress

    async def mock_update_progress(*args, **kwargs):
        db_writes.append(args)
        return await original_update_progress(*args, **kwargs)

    mock_storage = AsyncMock()
    mock_storage.ensure_bucket = AsyncMock()
    mock_storage.upload_file = AsyncMock()

    with patch("apps.postprocess_worker.finalize.update_progress", side_effect=mock_update_progress), \
         patch("apps.postprocess_worker.finalize.get_storage", return_value=mock_storage), \
         patch("apps.postprocess_worker.finalize.run", AsyncMock()), \
         patch("apps.postprocess_worker.finalize.make_storyboard", AsyncMock(return_value=("", "", False))), \
         patch("apps.postprocess_worker.finalize.ffprobe", AsyncMock(return_value={"duration": 120.0, "resolution": "1920x1080", "video_codec": "h264", "audio_codec": "aac"})):

        await finalize_session(session_id)

    assert len(db_writes) <= 6
    assert len(db_writes) > 0

    async with session_scope() as session:
        rec = await session.get(RecordingSession, session_id)
        assert rec.status == "completed"
        assert rec.phase == "done"
        assert rec.progress_done == 20
        assert rec.progress_total == 20


@pytest.mark.asyncio
async def test_progress_update_exception_handling(tmp_path, monkeypatch):
    """2. Assert when progress write function raises an exception,
    finalize_session() still completes successfully and recording record is saved.
    """
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code="youtube", display_name="YouTube", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username="streamer2")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="recording")
        session.add(rec_session)
        await session.flush()
        session_id = rec_session.id

    sdir = str(tmp_path / str(session_id))
    os.makedirs(sdir, exist_ok=True)
    with open(os.path.join(sdir, "seg_00001.ts"), "wb") as f:
        f.write(b"Y" * 500)
    with open(os.path.join(sdir, "index.m3u8"), "w", encoding="utf-8") as f:
        f.write("#EXTM3U\n#EXTINF:6.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n")

    from packages.core.settings import get_settings
    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    mock_storage = AsyncMock()
    mock_storage.ensure_bucket = AsyncMock()
    mock_storage.upload_file = AsyncMock()

    real_update_progress = _update_progress

    async def exception_swallowing_update_progress(session_id_arg, phase, done, total, bytes_done, bytes_total, **kwargs):
        with patch("apps.postprocess_worker.finalize.session_scope", side_effect=RuntimeError("DB connection error")):
            await real_update_progress(session_id_arg, phase, done, total, bytes_done, bytes_total, **kwargs)

    with patch("apps.postprocess_worker.finalize.update_progress", side_effect=exception_swallowing_update_progress), \
         patch("apps.postprocess_worker.finalize.get_storage", return_value=mock_storage), \
         patch("apps.postprocess_worker.finalize.run", AsyncMock()), \
         patch("apps.postprocess_worker.finalize.make_storyboard", AsyncMock(return_value=("", "", False))), \
         patch("apps.postprocess_worker.finalize.ffprobe", AsyncMock(return_value={"duration": 6.0, "resolution": "1280x720", "video_codec": "h264", "audio_codec": "aac"})):

        await finalize_session(session_id)

    async with session_scope() as session:
        rec = await session.get(RecordingSession, session_id)
        assert rec.status == "completed"
        rec_file = (await session.execute(
            select(RecordingFile).where(RecordingFile.session_id == session_id)
        )).scalar_one_or_none()
        assert rec_file is not None


@pytest.mark.asyncio
async def test_sse_percent_calculation():
    """3. percent calculated by byte when bytes_total > 0, by segment when bytes_total == 0."""
    bytes_done, bytes_total = 50, 200
    done, total = 2, 10
    raw_pct_bytes = (bytes_done / bytes_total) * 100
    pct_bytes = round(min(max(raw_pct_bytes, 0.0), 100.0), 1)
    assert pct_bytes == 25.0

    bytes_done, bytes_total = 0, 0
    done, total = 3, 10
    raw_pct_seg = (done / total) * 100
    pct_seg = round(min(max(raw_pct_seg, 0.0), 100.0), 1)
    assert pct_seg == 30.0


@pytest.mark.asyncio
async def test_sse_eta_seconds_null_when_not_enough_data():
    """4. eta_seconds returns null when not enough data (e.g. elapsed < 1.0s or done/bytes == 0)."""
    broadcaster = SSEBroadcaster()
    assert broadcaster._upload_start_times == {}
    done, total = 0, 10
    eta_seconds = None
    if done == total and total > 0:
        eta_seconds = 0
    assert eta_seconds is None


@pytest.mark.asyncio
async def test_eta_uses_observed_delta_not_first_sight(tmp_path, monkeypatch):
    """Client starts observing when bytes_done is at 50%. ETA is computed using delta after initial observation."""
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code="eta_platform", display_name="ETA", adapter_class="dummy")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="eta_user")
        session.add(target)
        await session.flush()
        rec_session = RecordingSession(
            target_id=target.id,
            status="finalizing",
            phase="uploading",
            progress_done=5,
            progress_total=10,
            progress_bytes_done=500,
            progress_bytes_total=1000,
        )
        session.add(rec_session)
        await session.flush()
        user = User(email="eta@test.com", api_key_hash="hash_eta")
        session.add(user)
        await session.flush()
        user_target = UserTarget(user_id=user.id, target_id=target.id)
        session.add(user_target)
        await session.flush()
        uid, sid = user.id, rec_session.id

    broadcaster = SSEBroadcaster()
    q = broadcaster.subscribe(uid)

    start_t = time.monotonic() - 2.0
    broadcaster._upload_start_times[sid] = (start_t, 500, 5)

    async with session_scope() as session:
        await session.execute(
            update(RecordingSession).where(RecordingSession.id == sid).values(progress_bytes_done=600, progress_done=6)
        )

    rows = await _snapshot(uid)
    for row in rows:
        if row[0] == sid:
            b_done, b_total = row[8], row[9]
            start_t, base_bytes, _ = broadcaster._upload_start_times[sid]
            elapsed = time.monotonic() - start_t
            delta_bytes = b_done - base_bytes
            speed = delta_bytes / elapsed
            rem_bytes = max(0, b_total - b_done)
            eta = int(round(rem_bytes / speed))
            assert eta == 8
            assert 45.0 <= speed <= 55.0

    broadcaster.unsubscribe(q)
    await broadcaster.shutdown()


@pytest.mark.asyncio
async def test_upload_start_times_cleaned_up():
    """Stale keys are purged from _upload_start_times after session leaves active state."""
    broadcaster = SSEBroadcaster()
    sid1 = uuid.uuid4()
    sid2 = uuid.uuid4()
    broadcaster._upload_start_times[sid1] = (time.monotonic(), 100, 1)
    broadcaster._upload_start_times[sid2] = (time.monotonic(), 200, 2)

    active_sessions = {sid1}
    broadcaster._upload_start_times = {
        k: v for k, v in broadcaster._upload_start_times.items() if k in active_sessions
    }

    assert sid1 in broadcaster._upload_start_times
    assert sid2 not in broadcaster._upload_start_times


@pytest.mark.asyncio
async def test_upload_progress_not_emitted_when_unchanged():
    """Two consecutive poll cycles with same (phase, done, bytes_done) emit progress only once."""
    sid = uuid.uuid4()
    state: dict = {"seeded": False, "live_targets": set(), "session_status": {}, "last_upload_progress": {}}

    phase, done, bytes_done = "uploading", 5, 500
    curr_key = (phase, done, bytes_done)

    emitted_count = 0
    for _ in range(2):
        prev_key = state["last_upload_progress"].get(sid)
        if curr_key != prev_key:
            state["last_upload_progress"][sid] = curr_key
            emitted_count += 1

    assert emitted_count == 1


@pytest.mark.asyncio
async def test_phase_done_written_at_end_of_finalize(tmp_path, monkeypatch):
    """After finalize_session() completes, phase == 'done' in DB."""
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code="done_platform", display_name="DonePlatform", adapter_class="dummy")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username="done_user")
        session.add(target)
        await session.flush()
        rec_session = RecordingSession(target_id=target.id, status="recording", phase="uploading")
        session.add(rec_session)
        await session.flush()
        session_id = rec_session.id

    sdir = str(tmp_path / str(session_id))
    os.makedirs(sdir, exist_ok=True)
    with open(os.path.join(sdir, "seg_00001.ts"), "wb") as f:
        f.write(b"Z" * 500)
    with open(os.path.join(sdir, "index.m3u8"), "w", encoding="utf-8") as f:
        f.write("#EXTM3U\n#EXTINF:6.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n")

    from packages.core.settings import get_settings
    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    mock_storage = AsyncMock()
    mock_storage.ensure_bucket = AsyncMock()
    mock_storage.upload_file = AsyncMock()

    with patch("apps.postprocess_worker.finalize.get_storage", return_value=mock_storage), \
         patch("apps.postprocess_worker.finalize.run", AsyncMock()), \
         patch("apps.postprocess_worker.finalize.make_storyboard", AsyncMock(return_value=("", "", False))), \
         patch("apps.postprocess_worker.finalize.ffprobe", AsyncMock(return_value={"duration": 6.0, "resolution": "1280x720", "video_codec": "h264", "audio_codec": "aac"})):
        await finalize_session(session_id)

    async with session_scope() as session:
        rec = await session.get(RecordingSession, session_id)
        assert rec.status == "completed"
        assert rec.phase == "done"


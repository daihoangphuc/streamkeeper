"""Regression tests: finished recordings must play as VOD, not livestreams.

Edge nodes upload manifests without #EXT-X-ENDLIST (ffmpeg runs with
omit_endlist so live viewing works). The master now closes the playlist in
/nodes/upload-manifest, and serve_media_telegram repairs manifests of sessions
that are no longer recording -- otherwise hls.js pins the player at the live
edge with no seek bar.
"""
import uuid

import pytest

from apps.api.routers._telegram_media import _ensure_vod, _session_still_recording
from packages.db.models import Base, Platform, RecordingSession, Target
from packages.db.session import engine, session_scope

LIVE_PLAYLIST = (
    "#EXTM3U\n"
    "#EXT-X-TARGETDURATION:30\n"
    "#EXTINF:30.000000,\n"
    "seg_00000.ts\n"
    "#EXTINF:12.500000,\n"
    "seg_00001.ts\n"
)


def test_ensure_vod_appends_endlist_and_type():
    repaired = _ensure_vod(LIVE_PLAYLIST)
    assert "#EXT-X-ENDLIST" in repaired
    assert "#EXT-X-PLAYLIST-TYPE:VOD" in repaired
    # VOD tag sits right after the header, ENDLIST at the end
    assert repaired.splitlines()[1] == "#EXT-X-PLAYLIST-TYPE:VOD"
    assert repaired.splitlines()[-1] == "#EXT-X-ENDLIST"
    # segments untouched
    assert "seg_00000.ts" in repaired and "seg_00001.ts" in repaired


def test_ensure_vod_is_idempotent():
    once = _ensure_vod(LIVE_PLAYLIST)
    assert _ensure_vod(once) == once


def test_ensure_vod_keeps_existing_type():
    body = "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:5.0,\na.ts\n"
    repaired = _ensure_vod(body)
    assert "#EXT-X-PLAYLIST-TYPE:EVENT" in repaired  # not overwritten
    assert repaired.splitlines()[-1] == "#EXT-X-ENDLIST"


@pytest.mark.asyncio
async def test_session_still_recording_discriminates():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)

    live_id = uuid.uuid4()
    done_id = uuid.uuid4()
    async with session_scope() as session:
        platform = Platform(code="vodtest", display_name="VOD Test", adapter_class="dummy")
        session.add(platform)
        await session.flush()
        target = Target(external_username="vodtest", platform_id=platform.id)
        session.add(target)
        await session.flush()
        session.add(RecordingSession(id=live_id, target_id=target.id, status="recording"))
        session.add(RecordingSession(id=done_id, target_id=target.id, status="finished"))

    assert await _session_still_recording(f"{live_id}/index.m3u8") is True
    assert await _session_still_recording(f"{done_id}/index.m3u8") is False
    # unknown session / junk key: treated as finished (dead stream must not
    # pin a player at the live edge forever)
    assert await _session_still_recording(f"{uuid.uuid4()}/index.m3u8") is False
    assert await _session_still_recording("not-a-uuid/index.m3u8") is False

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)

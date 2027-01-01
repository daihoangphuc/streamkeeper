"""Playback QoE beacon: auth/ownership, validation caps, dedupe, rate tier."""
from __future__ import annotations

import json
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.middleware import RateLimitMiddleware
from packages.core.settings import get_settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


def _payload(view_id: str, seq: int = 1, **overrides):
    payload = {
        "v": 1,
        "view_id": view_id,
        "seq": seq,
        "final": True,
        "reason": "pagehide",
        "engine": "hlsjs",
        "startup": {
            "outcome": "played",
            "mount_to_ready_ms": 900,
            "click_to_frame_ms": 240,
            "preloaded": True,
            "resume": False,
            "attempts": 1,
        },
        "seeks": {
            "count": 2,
            "buffered_count": 1,
            "cold_count": 1,
            "superseded_count": 0,
            "latency_ms": [2300],
            "buffered_latency_ms": [80],
        },
        "stalls": {"count": 1, "duration_ms": [1500]},
        "watch": {"play_ms": 60000, "pause_count": 1, "ended": False,
                  "position_s": 42.0, "duration_s": 3600.0},
        "frag": {
            "count": 10, "bytes": 60_000_000, "duration_median_ms": 8000,
            "duration_p95_ms": 8100, "target_duration_s": 8.0,
            "level_bitrate_bps": 6_000_000, "level_width": 1080,
            "level_height": 1920, "levels_count": 1, "level_switches": 0,
            "bw_estimate_bps": 9_000_000,
        },
        "errors": {"fatal_count": 0, "network_count": 1, "media_count": 0,
                   "recoveries": 0},
        "client": {"browser": "chrome", "mobile": False,
                   "effective_type": "4g", "save_data": False},
        "dropped_frames": 3,
        "total_frames": 1800,
    }
    payload.update(overrides)
    return payload


async def _seed() -> tuple[int, str, str]:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()
    suffix = uuid4().hex[:6]
    owner_key, other_key = generate_api_key(), generate_api_key()
    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            plat = Platform(
                code="tiktok", display_name="TikTok",
                adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                is_enabled=True,
            )
            session.add(plat)
            await session.flush()
        owner = User(email=f"qoe_o_{suffix}@ex.com", role="member",
                     api_key_hash=hash_api_key(owner_key))
        other = User(email=f"qoe_x_{suffix}@ex.com", role="member",
                     api_key_hash=hash_api_key(other_key))
        tgt = Target(platform_id=plat.id, external_username=f"qoe_{suffix}",
                     status="active")
        session.add_all([owner, other, tgt])
        await session.flush()
        session.add(UserTarget(user_id=owner.id, target_id=tgt.id, status="active"))
        sess = RecordingSession(target_id=tgt.id, status="completed")
        session.add(sess)
        await session.flush()
        rf = RecordingFile(
            session_id=sess.id, owner_user_id=owner.id,
            storage_key=f"tiktok/qoe_{suffix}/{sess.id}/index.m3u8",
            file_size_bytes=1024, duration_seconds=3600, format="hls",
            segment_count=450, state="active",
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=owner.id, recording_file_id=rf.id))
        await session.commit()
        return rf.id, owner_key, other_key


@pytest.mark.asyncio
async def test_qoe_beacon_auth_ownership_validation_dedupe(monkeypatch) -> None:
    rec_id, owner_key, other_key = await _seed()
    url = f"/api/v1/recordings/{rec_id}/playback-qoe"
    view = f"view-{uuid4().hex[:8]}"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # No auth -> 401; other user's recording -> 404 (no existence leak).
        assert (await client.post(url, json=_payload(view))).status_code == 401
        r = await client.post(url, json=_payload(view),
                              headers={"Authorization": f"Bearer {other_key}"})
        assert r.status_code == 404
        auth = {"Authorization": f"Bearer {owner_key}"}
        # Valid payload -> 204; exact replay (same view+seq) deduped -> 204.
        assert (await client.post(url, json=_payload(view), headers=auth)).status_code == 204
        assert (await client.post(url, json=_payload(view), headers=auth)).status_code == 204
        # Unknown fields are stripped, not stored.
        assert (await client.post(
            url, json=_payload(view, 2, evil="<script>"), headers=auth)).status_code == 204
        # Unknown enums / malformed view_id are coerced to safe values
        # (forward compat, no log injection), never stored verbatim.
        assert (await client.post(
            url, json=_payload(view, 3, engine="flash"), headers=auth)).status_code == 204
        # Version / bool-as-int / negative / over-cap -> 422.
        for bad in (
            _payload(view, 4, v=2),
            _payload(view, 4, seeks={"count": True}),
            _payload(view, 4, stalls={"count": -1}),
            _payload(view, 4, watch={"play_ms": 10**12}),
        ):
            assert (await client.post(url, json=bad, headers=auth)).status_code == 422, bad
        # Non-JSON content type -> 415; oversized body -> 413.
        r = await client.post(url, content=b"{}", headers={**auth, "Content-Type": "text/plain"})
        assert r.status_code == 415
        big = json.dumps(_payload(view, 5, pad="x" * 20000)).encode()
        r = await client.post(url, content=big,
                              headers={**auth, "Content-Type": "application/json"})
        assert r.status_code == 413
        # Kill switch: silent 204.
        monkeypatch.setattr(get_settings(), "playback_qoe_enabled", False)
        assert (await client.post(url, json=_payload(view, 9), headers=auth)).status_code == 204


def test_qoe_rate_limit_tier_is_isolated() -> None:
    settings = get_settings()
    tier, per_client, per_ip = RateLimitMiddleware._classify_route(
        "POST", "/api/v1/recordings/123/playback-qoe", {}, settings, 180)
    assert tier == "playback_qoe"
    assert per_client == 30
    assert per_ip >= 120
    # General API traffic keeps its own tier.
    assert RateLimitMiddleware._classify_route(
        "GET", "/api/v1/recordings", {}, settings, 180)[0] != "playback_qoe"

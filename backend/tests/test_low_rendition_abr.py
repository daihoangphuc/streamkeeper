"""Low ABR rendition: master grant parity scope, alignment, master playlist,
gate decisions, manifest rewrite, and job failure isolation (local storage)."""
from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.api.routers.media import _rewrite_manifest
from apps.postprocess_worker.low_rendition import (
    build_master_playlist,
    ffmpeg_low_args,
    gate_decision,
    peak_bitrate_bps,
    process_one_low_rendition,
    validate_alignment,
)
from packages.core.settings import Settings, get_settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope
from packages.storage.signing import SignedUrlMixin


class _Signer(SignedUrlMixin):
    _secret = b"test-secret-32-chars-long-enough!!"
    _expiry = 3600


def test_master_grant_scope() -> None:
    signer = _Signer()
    url = asyncio.run(signer.presign_master("tiktok/u/sess/master.m3u8"))
    assert "p=1&v=1&m=master.m3u8" in url
    q = dict(part.split("=", 1) for part in url.split("?", 1)[1].split("&"))
    ok = [
        "tiktok/u/sess/master.m3u8",
        "tiktok/u/sess/index.m3u8",
        "tiktok/u/sess/seg_00001.ts",
        "tiktok/u/sess/init.mp4",
        "tiktok/u/sess/low/index.m3u8",
        "tiktok/u/sess/low/seg_00001.ts",
        "tiktok/u/sess/low/init_00001.mp4",
    ]
    denied = [
        "tiktok/u/sess/storyboard.jpg",
        "tiktok/u/sess/thumb.webp",
        "tiktok/u/sess/clip_abc.m3u8",
        "tiktok/u/other/seg_00001.ts",
        "tiktok/u/sess/low/evil/seg_00001.ts",
        "tiktok/u/sess/low/storyboard.jpg",
    ]
    for key in ok:
        assert signer.verify_prefix(
            key, q["exp"], q["sig"], manifest_name="master.m3u8", master=True
        ), key
    for key in denied:
        assert not signer.verify_prefix(
            key, q["exp"], q["sig"], manifest_name="master.m3u8", master=True
        ), key
    # Master grant with a clip range is never valid; clip grant cannot open low/.
    assert not signer.verify_prefix(
        "tiktok/u/sess/low/seg_00001.ts", q["exp"], q["sig"],
        seg_range="0-9", master=True,
    )
    clip_url = asyncio.run(
        signer.presign_prefix("tiktok/u/sess/clip_abc.m3u8", seg_range=(0, 9))
    )
    cq = dict(part.split("=", 1) for part in clip_url.split("?", 1)[1].split("&"))
    assert not signer.verify_prefix(
        "tiktok/u/sess/low/seg_00001.ts", cq["exp"], cq["sig"],
        seg_range="0-9", manifest_name="clip_abc.m3u8",
    )


def test_alignment_and_master_playlist() -> None:
    assert validate_alignment([8.0] * 10, [8.0] * 10) is None
    assert validate_alignment([8.0] * 10, [8.0] * 9 + [7.5]) is None
    assert validate_alignment([8.0] * 10, [4.0] * 20) is not None  # count
    assert validate_alignment([8.0, 8.0], [9.5, 6.5]) is not None  # drift
    assert peak_bitrate_bps([1_000_000, 500_000], [8.0, 8.0]) == 1_000_000
    master = build_master_playlist(
        source_bandwidth=9_000_000, source_average=6_000_000,
        source_resolution="1080x1920", low_bandwidth=1_100_000,
        low_average=950_000, low_resolution="480x854",
    )
    assert "#EXT-X-INDEPENDENT-SEGMENTS" in master
    assert master.index("low/index.m3u8") < master.index("\nindex.m3u8")
    assert "BANDWIDTH=1100000" in master and "RESOLUTION=480x854" in master
    # Rewrite rides the master grant onto variant lines, not STREAM-INF.
    rewritten = _rewrite_manifest(
        master, "9999999999", "abc123", manifest_name="master.m3u8", master=True
    )
    assert "low/index.m3u8?exp=9999999999&sig=abc123&p=1&m=master.m3u8&v=1" in rewritten
    assert "#EXT-X-STREAM-INF:" in rewritten and "STREAM-INF:" in rewritten
    for line in rewritten.splitlines():
        if line.startswith("#EXT-X-STREAM-INF"):
            assert "?" not in line


def test_gate_decision_and_ffmpeg_args() -> None:
    settings = Settings()
    base = dict(format="hls", start_seg_idx=None, duration_seconds=3600,
                video_codec="h264", resolution="1080x1920")
    assert gate_decision(SimpleNamespace(**base), settings) is None
    assert gate_decision(SimpleNamespace(**{**base, "start_seg_idx": 3}), settings) == "skipped"
    assert gate_decision(SimpleNamespace(**{**base, "duration_seconds": 30}), settings) == "skipped"
    assert gate_decision(SimpleNamespace(**{**base, "resolution": "360x640"}), settings) == "skipped"
    assert gate_decision(SimpleNamespace(**{**base, "video_codec": "vp9"}), settings) == "skipped"
    args = ffmpeg_low_args("/tmp/in.m3u8", "/tmp/out", segment_seconds=8,
                           maxrate_kbps=850, audio_copy=True)
    assert args[:3] == ["nice", "-n", "10"]
    assert "-threads" in args and "libx264" in args and "850k" in args
    assert "expr:gte(t,n_forced*8)" in args


@pytest.mark.asyncio
async def test_job_disabled_and_failure_isolation(tmp_path, monkeypatch) -> None:
    # Disabled by default: no work, no state change.
    assert await process_one_low_rendition(Settings(low_rendition_enabled=False)) == "disabled"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()
    suffix = uuid4().hex[:6]
    # Local storage with a source playlist whose segments do not exist:
    # ffmpeg fails -> state failed, source playlist untouched, no master.
    media_root = tmp_path / "media"
    base_dir = media_root / "tiktok" / f"low_{suffix}" / "sess1"
    base_dir.mkdir(parents=True)
    (base_dir / "index.m3u8").write_text(
        "#EXTM3U\n#EXT-X-TARGETDURATION:8\n"
        + "".join(f"#EXTINF:8.0,\nseg_{i:05d}.ts\n" for i in range(20))
        + "#EXT-X-ENDLIST\n"
    )
    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            plat = Platform(code="tiktok", display_name="TikTok",
                            adapter_class="x", is_enabled=True)
            session.add(plat)
            await session.flush()
        user = User(email=f"low_{suffix}@ex.com", role="member")
        tgt = Target(platform_id=plat.id, external_username=f"low_{suffix}", status="active")
        session.add_all([user, tgt])
        await session.flush()
        sess = RecordingSession(target_id=tgt.id, status="completed")
        session.add(sess)
        await session.flush()
        rf = RecordingFile(
            session_id=sess.id, owner_user_id=user.id,
            storage_key=f"tiktok/low_{suffix}/sess1/index.m3u8",
            file_size_bytes=10_000_000, duration_seconds=160, format="hls",
            segment_count=20, state="active", resolution="1080x1920",
            video_codec="h264", audio_codec="aac",
            low_variant_state="pending",
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=user.id, recording_file_id=rf.id))
        await session.commit()
        rec_id = rf.id

    settings = Settings(
        low_rendition_enabled=True,
        low_rendition_require_idle=False,
        storage_backend="local",
        local_media_root=str(media_root),
        recorder_local_scratch_dir=str(tmp_path),
    )
    monkeypatch.setattr(
        "apps.postprocess_worker.low_rendition.get_storage",
        lambda s=None: __import__(
            "packages.storage.local", fromlist=["LocalStorage"]
        ).LocalStorage(settings),
    )
    outcome = await process_one_low_rendition(settings)
    assert outcome == "failed"
    assert (base_dir / "index.m3u8").exists()  # source untouched
    assert not (base_dir / "master.m3u8").exists()
    async with session_scope() as session:
        row = await session.get(RecordingFile, rec_id)
        assert row.low_variant_state == "failed"
        assert row.state == "active"
    assert get_settings().low_rendition_enabled is False  # default stays off
    assert os.path.isdir(str(media_root))


@pytest.mark.asyncio
async def test_job_transcodes_real_hls_and_publishes_master(tmp_path, monkeypatch) -> None:
    """End-to-end: real ffmpeg HLS source -> low rung + master, aligned."""
    import shutil as _shutil
    import subprocess

    if not _shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not available")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()
    suffix = uuid4().hex[:6]
    media_root = tmp_path / "media"
    base_dir = media_root / "tiktok" / f"e2e_{suffix}" / "sess1"
    base_dir.mkdir(parents=True)
    subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
         "-f", "lavfi", "-i", "testsrc2=size=720x1280:rate=30:duration=70",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=70",
         "-c:v", "libx264", "-preset", "ultrafast", "-g", "240",
         "-sc_threshold", "0", "-force_key_frames", "expr:gte(t,n_forced*8)",
         "-c:a", "aac", "-shortest", "-f", "hls", "-hls_time", "8",
         "-hls_segment_filename", str(base_dir / "seg_%05d.ts"),
         str(base_dir / "index.m3u8")],
        check=True, timeout=180,
    )
    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            plat = Platform(code="tiktok", display_name="TikTok",
                            adapter_class="x", is_enabled=True)
            session.add(plat)
            await session.flush()
        user = User(email=f"e2e_{suffix}@ex.com", role="member")
        tgt = Target(platform_id=plat.id, external_username=f"e2e_{suffix}", status="active")
        session.add_all([user, tgt])
        await session.flush()
        sess = RecordingSession(target_id=tgt.id, status="completed")
        session.add(sess)
        await session.flush()
        rf = RecordingFile(
            session_id=sess.id, owner_user_id=user.id,
            storage_key=f"tiktok/e2e_{suffix}/sess1/index.m3u8",
            file_size_bytes=5_000_000, duration_seconds=70, format="hls",
            segment_count=9, state="active", resolution="720x1280",
            video_codec="h264", audio_codec="aac", low_variant_state="pending",
        )
        session.add(rf)
        await session.flush()
        await session.commit()
        rec_id = rf.id
    settings = Settings(
        low_rendition_enabled=True, low_rendition_require_idle=False,
        storage_backend="local", local_media_root=str(media_root),
        recorder_local_scratch_dir=str(tmp_path),
    )
    monkeypatch.setattr(
        "apps.postprocess_worker.low_rendition.get_storage",
        lambda s=None: __import__(
            "packages.storage.local", fromlist=["LocalStorage"]
        ).LocalStorage(settings),
    )
    assert await process_one_low_rendition(settings) == "ready"
    assert (base_dir / "master.m3u8").exists()
    assert (base_dir / "low" / "index.m3u8").exists()
    assert list((base_dir / "low").glob("seg_*.ts"))
    master = (base_dir / "master.m3u8").read_text()
    assert "low/index.m3u8" in master and "RESOLUTION=480x854" in master
    async with session_scope() as session:
        row = await session.get(RecordingFile, rec_id)
        assert row.low_variant_state == "ready"
        assert (row.low_variant_bytes or 0) > 0

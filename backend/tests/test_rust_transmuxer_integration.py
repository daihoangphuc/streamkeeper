"""Integration & contract tests for the native Rust FLV/HLS -> MPEG-TS transmuxer."""
from __future__ import annotations

import asyncio
import functools
import http.server
import os
import shutil
import subprocess
import threading
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from apps.postprocess_worker.finalize import close_playlist
from apps.recorder_worker import supervisor, transmuxer
from packages.core.hls import (
    inspect_mpegts_stream_mode,
    manifest_needs_sanitization,
    validate_safe_hls_manifest,
)
from packages.core.settings import Settings, get_settings

ROOT = Path(__file__).resolve().parents[2]


def _find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    win = Path("C:/ffmpeg/bin/ffmpeg.exe")
    return str(win) if win.is_file() else None


def _find_local_transmuxer() -> Path | None:
    exe = "streamkeeper-transmuxer.exe" if os.name == "nt" else "streamkeeper-transmuxer"
    candidates = [
        ROOT / "transmuxer" / "target" / "release" / exe,
        ROOT / "transmuxer" / "target" / "debug" / exe,
    ]
    existing = [p for p in candidates if p.is_file()]
    return max(existing, key=lambda p: p.stat().st_mtime) if existing else None


def test_recorder_engine_settings_and_rollback_contract() -> None:
    s_auto = Settings(env="development", secret_key="dev-secret-long-enough")
    assert s_auto.recorder_engine == "auto"
    assert s_auto.recorder_transmuxer_daemon is True

    s_ff = Settings(env="development", secret_key="dev-secret-long-enough", recorder_engine="ffmpeg")
    assert s_ff.recorder_engine == "ffmpeg"
    assert transmuxer.should_use_rust_transmuxer(s_ff) is False

    with pytest.raises(ValueError, match="RECORDER_ENGINE"):
        Settings(env="development", secret_key="dev-secret-long-enough", recorder_engine="invalid")


def test_dockerfile_compose_and_ci_wire_rust_transmuxer() -> None:
    df = (ROOT / "docker/backend.Dockerfile").read_text(encoding="utf-8")
    assert "AS transmuxer-builder" in df
    assert "cargo build --release --locked" in df
    assert "/usr/local/bin/streamkeeper-transmuxer --version" in df

    compose = (ROOT / "docker/docker-compose.sqlite.yml").read_text(encoding="utf-8")
    assert "RECORDER_ENGINE: ${RECORDER_ENGINE:-auto}" in compose
    assert "RECORDER_TRANSMUXER_DAEMON: ${RECORDER_TRANSMUXER_DAEMON:-true}" in compose

    ci = (ROOT / ".github/workflows/deploy.yml").read_text(encoding="utf-8")
    assert "cargo clippy --manifest-path transmuxer/Cargo.toml --locked" in ci
    assert "cargo test --manifest-path transmuxer/Cargo.toml --locked" in ci
    assert "cargo audit --file transmuxer/Cargo.lock" in ci


@pytest.mark.asyncio
async def test_python_daemon_records_real_flv_passing_streamkeeper_hls_validators(
    tmp_path: Path, monkeypatch
) -> None:
    ffmpeg_bin = _find_ffmpeg()
    tx_bin = _find_local_transmuxer()
    if not ffmpeg_bin or not tx_bin:
        pytest.skip("ffmpeg or compiled streamkeeper-transmuxer binary unavailable")

    # 1. Generate a real 5s H.264 (with B-frames) + AAC FLV source and an encrypted HLS fixture
    flv_file = tmp_path / "live.flv"
    subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100",
            "-t",
            "5",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-bf",
            "2",
            "-g",
            "25",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-f",
            "flv",
            str(flv_file),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    (tmp_path / "encrypted.m3u8").write_text(
        '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/k"\n#EXTINF:2.0,\ns0.ts\n',
        encoding="utf-8",
    )

    class _SilentHandler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

    httpd = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0),
        functools.partial(_SilentHandler, directory=str(tmp_path)),
    )
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    settings = Settings(
        env="development",
        secret_key="rust-tx-test-secret-long-enough",
        recorder_engine="rust",
        recorder_transmuxer_bin=str(tx_bin),
        recorder_transmuxer_daemon=True,
    )
    monkeypatch.setattr("packages.core.settings.get_settings", lambda: settings)
    out_dir = tmp_path / "recorded_session"

    try:
        # 2. Verify zero-ffprobe stream probe works via Rust daemon
        flowing = await supervisor.verify_stream_flowing(
            f"http://127.0.0.1:{port}/live.flv",
            headers={"User-Agent": "StreamKeeperPyTest/1.0"},
            protocol="flv",
        )
        assert flowing is True

        # 3. Verify encrypted HLS reports unsupported=True for transparent FFmpeg fallback
        has_vid, unsupported = await transmuxer.probe_stream_rust(
            settings=settings,
            url=f"http://127.0.0.1:{port}/encrypted.m3u8",
            protocol="hls",
        )
        assert has_vid is False
        assert unsupported is True

        # 4. Record live FLV via Rust daemon and validate every output artifact
        handle = await supervisor.start_hls_recording(
            url=f"http://127.0.0.1:{port}/live.flv",
            out_dir=str(out_dir),
            start_number=0,
            discontinuity=False,
            segment_seconds=2,
            headers={"User-Agent": "StreamKeeperPyTest/1.0"},
            input_protocol="flv",
            settings=settings,
        )
        assert getattr(handle, "engine", None) == "rust"
        rc = await asyncio.wait_for(handle.wait(), timeout=15.0)
        assert rc == 0

        segs = supervisor.segment_names(str(out_dir))
        assert len(segs) >= 2
        for seg_name in segs:
            mode = inspect_mpegts_stream_mode(str(out_dir / seg_name))
            assert mode == "av", f"segment {seg_name} expected av mode, got {mode}"

        playlist_file = out_dir / "index.m3u8"
        raw_m3u8 = playlist_file.read_text(encoding="utf-8")
        assert validate_safe_hls_manifest(raw_m3u8) is True
        assert manifest_needs_sanitization(raw_m3u8) is False
        assert "#EXT-X-ENDLIST" not in raw_m3u8

        # Finalize VOD manifest via production close_playlist()
        total_dur = close_playlist(str(playlist_file))
        assert 4.0 <= total_dur <= 6.0, f"unexpected VOD total duration: {total_dur}"

        # 5. Encrypted HLS record returns exit code 42 (EXIT_CODE_UNSUPPORTED)
        enc_dir = tmp_path / "encrypted_session"
        enc_handle = await supervisor.start_hls_recording(
            url=f"http://127.0.0.1:{port}/encrypted.m3u8",
            out_dir=str(enc_dir),
            start_number=0,
            discontinuity=False,
            segment_seconds=2,
            input_protocol="hls",
            settings=settings,
        )
        enc_rc = await asyncio.wait_for(enc_handle.wait(), timeout=10.0)
        assert enc_rc == transmuxer.EXIT_CODE_UNSUPPORTED
    finally:
        await transmuxer.shutdown_daemon()
        get_settings.cache_clear()
        httpd.shutdown()
        httpd.server_close()


@pytest.mark.asyncio
async def test_supervisor_terminate_calls_stop_graceful_on_transmuxer_handle() -> None:
    fake_handle = AsyncMock()
    fake_handle.stop_graceful = AsyncMock()
    await supervisor.terminate(fake_handle, timeout=2.5)
    fake_handle.stop_graceful.assert_awaited_once_with(timeout=2.5)

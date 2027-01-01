"""Regression tests for Ubuntu 2 vCPU / 1 GB RAM performance & memory optimizations."""
from __future__ import annotations

import os
import uuid
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from sqlalchemy import text

from apps.api.export_engine import export_ffmpeg_args, export_reencode_args
from apps.api.middleware import _decode_header_map
from apps.postprocess_worker import thumbnail as thumb_mod
from packages.core.ids import uuid7
from packages.core.logging import _json_dumps_fast, _mask_string
from packages.db.models import AuditLog, RecordingFile, RecordingSession, TelegramObject
from packages.db.session import engine
from packages.storage.r2_offload import R2OffloadClient

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.asyncio
async def test_sqlite_pool_is_strictly_bounded_and_wal_autocheckpoint_tuned():
    """Guard against SQLAlchemy 2.1's default pool_size=5 + max_overflow=10 (15 threads/process)."""
    pool = engine.sync_engine.pool
    assert pool.size() <= 4
    assert getattr(pool, "_max_overflow", 0) <= 4
    async with engine.begin() as conn:
        autockpt = (await conn.execute(text("PRAGMA wal_autocheckpoint"))).scalar()
    assert autockpt == 2000


def test_uuid7_is_monotonic_rfc9562_and_wired_to_hot_tables():
    ids = [uuid7() for _ in range(256)]
    assert all(isinstance(v, uuid.UUID) and v.version == 7 for v in ids)
    assert all(ids[i] < ids[i + 1] for i in range(len(ids) - 1))

    for model in (RecordingSession, RecordingFile, TelegramObject, AuditLog):
        default = model.__table__.c.id.default
        assert default is not None
        generated = default.arg(None)
        assert isinstance(generated, uuid.UUID) and generated.version == 7


def test_export_ffmpeg_caps_threads_and_queue_for_256m_api_container():
    copy_argv = export_ffmpeg_args("dummy.m3u8", "out.mp4")
    reencode_argv = export_reencode_args("dummy.m3u8", "out.mp4")
    assert copy_argv[copy_argv.index("-threads") + 1] == "1"
    # Audit phase 2: re-encode is single-threaded superfast inside the
    # 256m API container (was -threads 0 = host-sized x264 pool).
    assert reencode_argv[reencode_argv.index("-threads") + 1] == "1"
    assert reencode_argv[reencode_argv.index("-preset") + 1] == "superfast"
    for argv in (copy_argv, reencode_argv):
        assert argv[argv.index("-max_muxing_queue_size") + 1] == "1024"


@pytest.mark.asyncio
async def test_thumbnail_uses_single_thread_and_keyframe_only_decode(monkeypatch, tmp_path):
    captured: list[list[str]] = []

    async def fake_run(cmd, *, timeout=None):
        captured.append(list(cmd))
        Path(cmd[-1]).write_bytes(b"RIFFwebp")
        return ""

    monkeypatch.setattr(thumb_mod, "run", fake_run)
    settings = SimpleNamespace(
        thumbnail_format="webp",
        thumbnail_webp_quality=80,
        thumbnail_webp_compression_level=4,
    )
    _path, _key, _mime, ok = await thumb_mod.make_thumbnail(
        str(tmp_path), "base", "seg_00000.ts", settings
    )
    assert ok is True
    assert captured
    cmd = captured[0]
    i_idx = cmd.index("-i")
    assert "-threads" in cmd[:i_idx] and cmd[cmd.index("-threads") + 1] == "1"
    assert "-skip_frame" in cmd[:i_idx] and cmd[cmd.index("-skip_frame") + 1] == "nokey"


@pytest.mark.asyncio
async def test_r2_offload_streams_large_files_without_full_ram_buffer(tmp_path):
    large_file = tmp_path / "seg_00000.ts"
    # Exceed 256 KiB streaming threshold
    payload = os.urandom(300 * 1024)
    large_file.write_bytes(payload)

    received: list[tuple[bytes, str | None]] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        body = await request.aread()
        received.append((body, request.headers.get("content-length")))
        return httpx.Response(200)

    client = R2OffloadClient(
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        access_key_id="AK_TEST",
        secret_access_key="SK_TEST",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        ok = await client.put_file(str(large_file), "hot/s1/seg_00000.ts", "video/mp2t", client=http)
    assert ok is True
    assert len(received) == 1
    assert received[0][0] == payload
    assert received[0][1] == str(len(payload))


@pytest.mark.asyncio
async def test_r2_streaming_upload_uses_unsigned_payload_over_https(tmp_path):
    """Avoid double-reading multi-MB files for SHA-256 over HTTPS on 2 vCPU VPS."""
    large_file = tmp_path / "seg_00001.ts"
    large_file.write_bytes(os.urandom(300 * 1024))
    seen_sha_headers: list[str | None] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        await request.aread()
        seen_sha_headers.append(request.headers.get("x-amz-content-sha256"))
        return httpx.Response(200)

    client = R2OffloadClient(
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        access_key_id="AK_TEST",
        secret_access_key="SK_TEST",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        ok = await client.put_file(str(large_file), "hot/s1/seg_00001.ts", "video/mp2t", client=http)
    assert ok is True
    assert seen_sha_headers == ["UNSIGNED-PAYLOAD"]


@pytest.mark.asyncio
async def test_telegram_client_isolates_download_pool_and_compose_profiles_bot_api():
    from packages.core.settings import Settings
    from packages.storage.telegram_client import TelegramClient

    cfg = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    tg = TelegramClient(cfg)
    try:
        assert tg._get_download_client() is tg._download_client
        assert tg._download_client is not tg._client
    finally:
        await tg.close()
    assert tg._client.is_closed
    assert tg._download_client.is_closed

    compose = (ROOT / "docker/docker-compose.sqlite.yml").read_text(encoding="utf-8")
    assert 'profiles: ["local-bot-api"]' in compose


def test_orjson_logging_middleware_header_cache_and_mask_fastpath():
    dumped = _json_dumps_fast({"event": "ok", "id": uuid7()})
    assert '"event":"ok"' in dumped

    scope = {"headers": [(b"Host", b"localhost"), (b"X-Test", b"1")]}
    first = _decode_header_map(scope)
    second = _decode_header_map(scope)
    assert first is second
    assert first["host"] == "localhost"

    # Clean strings hit fast path unchanged; secret patterns remain redacted.
    assert _mask_string("recording_completed_ok") == "recording_completed_ok"
    assert "[REDACTED]" in _mask_string("Authorization: Bearer abcdef123456789012345")
    assert "bot[REDACTED]" in _mask_string("https://api.telegram.org/bot123456:ABCDEF12345/getMe")
    assert "sk_[REDACTED]" in _mask_string("key sk_abcdefghijklmnopqrstuvwxyz")


def test_runtime_docker_and_kernel_1gb_optimizations_present():
    df = (ROOT / "docker/backend.Dockerfile").read_text(encoding="utf-8")
    assert "libmimalloc3" in df
    assert "LD_PRELOAD=/usr/local/lib/libmimalloc.so" in df
    assert '"--loop", "uvloop", "--http", "httptools"' in df

    prod = (ROOT / "docker/docker-compose.sqlite.prod.yml").read_text(encoding="utf-8")
    assert "python -m apps.worker.healthcheck" not in prod
    assert "apps[.]worker[.]main" in prod

    swap_script = (ROOT / "scripts/setup_vps_swap.sh").read_text(encoding="utf-8")
    assert "shrinker_enabled" in swap_script
    assert "lru_gen/enabled" in swap_script
    assert "vm.page-cluster 0" in swap_script
    assert "net.ipv4.tcp_notsent_lowat 16384" in swap_script
    assert "net.ipv4.tcp_mem" in swap_script
    assert "dev-zram0.swap" in swap_script


def test_stream_rendition_normalizes_worker_audio_and_aliases():
    from packages.adapters.base import StreamRendition

    assert (
        StreamRendition(quality="audio", protocol="flv", url="https://cdn.test/a.flv").quality
        == "audio_only"
    )
    assert (
        StreamRendition(quality="origin", protocol="HLS", url="https://cdn.test/s.m3u8").quality
        == "source"
    )
    assert (
        StreamRendition(quality="full_hd1", protocol="flv", url="https://cdn.test/f.flv").quality
        == "fhd"
    )
    assert (
        StreamRendition(quality="unknown_tier", protocol="flv", url="https://cdn.test/x.flv").quality
        == "sd"
    )


def test_node_upload_and_auth_do_not_hold_depends_get_session_across_io():
    """Guard against AB-BA SQLite QueuePool self-deadlock when upload_segment/upload_manifest
    calls storage.upload_file (which opens its own session_scope) or claim_job resolves HTTP."""
    import inspect

    from apps.api.routers import nodes

    for fn in (
        nodes.require_node_auth,
        nodes.claim_job_for_node,
        nodes.refresh_stream_for_node,
        nodes.upload_segment,
        nodes.upload_manifest,
    ):
        sig = inspect.signature(fn)
        assert "db" not in sig.parameters, (
            f"{fn.__name__} must not hold Depends(get_session) across external I/O"
        )

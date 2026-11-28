"""Regression tests for Step 5 worker P0 security, data-loss, and isolation fixes."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest


def test_edge_worker_imports_without_secret_key_or_database_url() -> None:
    """Edge nodes run on lightweight VPS hosts with no master DB/SECRET_KEY env."""
    backend_dir = Path(__file__).resolve().parents[1]
    env = dict(os.environ)
    env["SECRET_KEY"] = ""
    env["DATABASE_URL"] = ""
    proc = subprocess.run(
        [sys.executable, "-c", "import apps.edge_worker.main; assert apps.edge_worker.main.EdgeWorkerNode"],
        cwd=str(backend_dir),
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr


@pytest.mark.asyncio
async def test_tiktok_resolver_never_sends_x_node_auth() -> None:
    """External TikTok & Cloudflare resolver calls must never include master `x-node-auth`."""
    from apps.edge_worker.tiktok_resolver import resolve_tiktok_direct, resolve_via_worker_url

    seen_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append({k.lower(): v for k, v in request.headers.items()})
        if "webcast.tiktok.com" in str(request.url):
            return httpx.Response(
                200,
                json={"data": {"stream_url": {"flv_pull_url": {"FULL_HD1": "https://cdn.example/stream.flv"}}}},
            )
        return httpx.Response(200, json={"stream_url": "https://cdn.example/worker.flv"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as clean_client:
        cands, rid = await resolve_tiktok_direct("some_creator", "999000111", http_client=clean_client)
        worker_cand = await resolve_via_worker_url(
            "https://resolver.example.workers.dev", "some_creator", http_client=clean_client
        )

    assert rid == "999000111"
    assert cands and cands[0]["quality"] == "source"
    assert worker_cand and worker_cand["url"] == "https://cdn.example/worker.flv"
    assert seen_headers
    for hdrs in seen_headers:
        assert "x-node-auth" not in hdrs
        assert "authorization" not in hdrs


@pytest.mark.asyncio
async def test_edge_worker_retains_unuploaded_segments_after_partial_upload(
    monkeypatch, tmp_path
) -> None:
    """If seg_00000 uploads but seg_00001 hits 429, never rmtree or finish as completed."""
    from apps.edge_worker import config as ew_config
    from apps.edge_worker import recorder as ew_recorder
    from apps.edge_worker import retained as ew_retained
    from apps.edge_worker.node import EdgeWorkerNode

    monkeypatch.setattr(ew_config, "SCRATCH_DIR", str(tmp_path))
    monkeypatch.setattr(ew_recorder, "SCRATCH_DIR", str(tmp_path))
    monkeypatch.setattr(ew_retained, "SCRATCH_DIR", str(tmp_path))

    sid = str(uuid4())
    finish_calls: list[dict] = []

    def master_handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path.endswith("/report-progress"):
            return httpx.Response(200, json={"should_stop": False})
        if path.endswith("/upload-segment"):
            body = request.content
            if b"seg_00001.ts" in body:
                return httpx.Response(429, json={"detail": {"retry_after": 120}})
            return httpx.Response(200, json={"status": "ok"})
        if path.endswith("/finish-job"):
            finish_calls.append(json.loads(request.content.decode()))
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(200, json={})

    node = EdgeWorkerNode()
    node.node_name = "edge-test"
    node.token = "edge-secret"
    node._client = httpx.AsyncClient(
        base_url="http://master.local",
        headers={"x-node-auth": "edge-secret"},
        transport=httpx.MockTransport(master_handler),
    )

    class FakeFFmpegProc:
        def __init__(self) -> None:
            self.pid = 4242
            self.returncode = 0

        async def wait(self) -> int:
            return 0

    async def fake_create_subprocess(*args, **kwargs):
        sdir = tmp_path / sid
        (sdir / "seg_00000.ts").write_bytes(b"ts0" * 50)
        (sdir / "seg_00001.ts").write_bytes(b"ts1" * 60)
        (sdir / "index.m3u8").write_text(
            "#EXTM3U\n#EXTINF:5.0,\nseg_00000.ts\n#EXTINF:5.0,\nseg_00001.ts\n",
            encoding="utf-8",
        )
        return FakeFFmpegProc()

    async def fast_sleep(_delay: float) -> None:
        return None

    async def noop_thumb(*args, **kwargs):
        return None

    monkeypatch.setattr(asyncio, "create_subprocess_exec", fake_create_subprocess)
    monkeypatch.setattr(ew_recorder.asyncio, "sleep", fast_sleep)
    monkeypatch.setattr(ew_recorder, "_extract_and_upload_thumbnail", noop_thumb)

    await node.run_recording_job(
        {
            "id": sid,
            "external_username": "creator_loss_guard",
            "platform": "tiktok",
            "stream_urls": [{"url": "https://cdn.example/live.flv", "protocol": "flv"}],
        }
    )

    sdir = tmp_path / sid
    assert sdir.exists()
    assert (sdir / "seg_00001.ts").exists()
    assert not (sdir / "seg_00000.ts").exists()
    assert (sdir / "index.m3u8").exists()
    marker = ew_retained._load_retained_marker(str(sdir))
    assert marker is not None
    assert "seg_00000.ts" in marker["segments"]
    assert node._sweeper_flood_until > 0
    assert finish_calls and finish_calls[-1]["status"] == "failed"

    await node._client.aclose()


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

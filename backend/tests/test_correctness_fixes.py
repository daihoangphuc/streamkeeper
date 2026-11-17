"""Regression tests for correctness fixes found in the post-cleanup audit.

Covers: per-user credentials during streaming upload, idempotent edge
finish-job (incl. failover with worker_id=None), S3 HLS prefix deletion, and
per-user scoped export-cache lookup.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from uuid import uuid4

import pytest

from apps.api.export_jobs import ExportJob, ExportJobRegistry
from apps.api.main import app
from apps.recorder_worker import main as recorder_main
from packages.core.settings import Settings
from packages.db.models import RecordingFile, RecordingSession, Target
from packages.db.session import session_scope
from packages.storage.local import LocalStorage
from packages.storage.s3 import ObjectStorage
from tests.test_edge_nodes_api import NodeAuthTestClient, setup_db  # noqa: F401

# --- streaming upload credentials -------------------------------------------

class _StopLoop(asyncio.CancelledError):
    pass


class _FakeAsyncio:
    CancelledError = asyncio.CancelledError

    def __init__(self) -> None:
        self.sleeps = 0

    async def sleep(self, _seconds) -> None:
        self.sleeps += 1
        if self.sleeps >= 2:
            raise _StopLoop


class _FakeStorage:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    async def ensure_bucket(self) -> None:
        pass

    async def upload_file(self, path, key, content_type, **kwargs) -> None:
        self.calls.append((key, kwargs))


@pytest.mark.asyncio
async def test_stream_upload_uses_per_user_credentials(monkeypatch, tmp_path) -> None:
    from packages.core.settings import get_settings

    settings = get_settings()
    monkeypatch.setattr(settings, "stream_upload_interval_seconds", 0)
    monkeypatch.setattr(settings, "stream_upload_keep_tail", 0)
    monkeypatch.setattr(settings, "stream_upload_delete_after", False)

    segment = tmp_path / "seg_00000.ts"
    segment.write_bytes(b"data")
    monkeypatch.setattr(recorder_main.supervisor, "segment_names", lambda _sdir: [segment.name])

    storage = _FakeStorage()
    monkeypatch.setattr("packages.storage.get_storage", lambda _settings: storage)
    monkeypatch.setattr(recorder_main, "asyncio", _FakeAsyncio())

    with pytest.raises(_StopLoop):
        await recorder_main._stream_upload_loop(
            settings, str(tmp_path), "base", uuid4(), chat_id="chat-42", bot_token="token-42"
        )

    assert len(storage.calls) == 1
    assert storage.calls[0][1] == {"chat_id": "chat-42", "bot_token": "token-42"}


# --- S3 HLS deletion ---------------------------------------------------------

@pytest.mark.asyncio
async def test_s3_delete_removes_whole_hls_prefix() -> None:
    class _Paginator:
        def paginate(self, **kwargs):
            assert kwargs["Prefix"] == "tiktok/creator/session-1/"
            yield {
                "Contents": [
                    {"Key": "tiktok/creator/session-1/index.m3u8"},
                    {"Key": "tiktok/creator/session-1/seg_00000.ts"},
                ]
            }

    class _Client:
        def __init__(self) -> None:
            self.deleted_objects: list[dict] = []
            self.deleted_keys: list[str] = []

        def get_paginator(self, _name):
            return _Paginator()

        def delete_objects(self, Bucket, Delete):  # noqa: N803 - boto3 kwarg shape
            self.deleted_objects.extend(Delete["Objects"])

        def delete_object(self, Bucket, Key):  # noqa: N803
            self.deleted_keys.append(Key)

    storage = ObjectStorage.__new__(ObjectStorage)
    storage.bucket = "bucket"
    storage._client = _Client()

    await storage.delete("tiktok/creator/session-1/index.m3u8")

    assert storage._client.deleted_objects == [
        {"Key": "tiktok/creator/session-1/index.m3u8"},
        {"Key": "tiktok/creator/session-1/seg_00000.ts"},
    ]
    assert storage._client.deleted_keys == ["tiktok/creator/session-1/index.m3u8"]


# --- export cache scoping ----------------------------------------------------

def test_find_cached_is_scoped_to_requesting_user(tmp_path) -> None:
    mp4 = tmp_path / "export.mp4"
    mp4.write_bytes(b"mp4")
    recording_id, owner = uuid4(), uuid4()
    other = uuid4()
    now = time.monotonic()

    registry = ExportJobRegistry()
    registry.jobs["job-1"] = ExportJob(
        job_id="job-1",
        recording_id=recording_id,
        user_id=owner,
        state="done",
        percent=100.0,
        out_time_seconds=60.0,
        duration_seconds=60.0,
        file_path=str(mp4),
        file_size_bytes=4,
        error=None,
        created_at=now,
        updated_at=now,
    )

    assert registry.find_cached(recording_id, owner).job_id == "job-1"
    assert registry.find_cached(recording_id, other) is None
    # Legacy unscoped lookup (used by older unit tests) still works.
    assert registry.find_cached(recording_id).job_id == "job-1"


# --- edge finish-job idempotency & failover ----------------------------------

@pytest.fixture
def node_client():
    client = NodeAuthTestClient(app)
    with client:
        yield client


def _make_unowned_session() -> str:
    """Session after auto-failover: status=pending, worker_id=None."""
    async def _create() -> str:
        async with session_scope() as session:
            target = Target(
                external_username=f"failover_{uuid.uuid4().hex[:6]}",
                platform_id=1,
                status="active",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(target_id=target.id, status="pending", worker_id=None)
            session.add(sess)
            await session.flush()
            return str(sess.id)

    return asyncio.run(_create())


def test_finish_job_after_failover_is_accepted_and_idempotent(node_client) -> None:
    from tests.test_edge_nodes_api import _provision_node

    node_name = f"edge-{uuid.uuid4().hex[:6]}"
    provisioned, headers = _provision_node(node_client, node_name)
    assert provisioned["node_name"] == node_name

    session_id = _make_unowned_session()
    body = {
        "session_id": session_id,
        "node_name": node_name,
        "status": "finished",
        "file_size_bytes": 2048,
        "duration_seconds": 60,
        "storage_key": f"{session_id}/index.m3u8",
        "format": "hls",
        "segment_count": 2,
    }

    first = node_client.post("/api/v1/nodes/finish-job", json=body, headers=headers)
    assert first.status_code == 200, first.text
    second = node_client.post("/api/v1/nodes/finish-job", json=body, headers=headers)
    assert second.status_code == 200, second.text

    async def _count() -> int:
        from sqlalchemy import func, select

        async with session_scope() as session:
            result = await session.execute(
                select(func.count()).select_from(RecordingFile)
                .where(RecordingFile.session_id == uuid.UUID(session_id))
            )
            return int(result.scalar_one())

    assert asyncio.run(_count()) == 1


# --- uniform upload_file contract --------------------------------------------

@pytest.mark.asyncio
async def test_non_telegram_backends_accept_routing_kwargs(tmp_path) -> None:
    """Streaming upload passes Telegram routing kwargs on every backend.

    Local/S3 must ignore them instead of raising TypeError (which _stream_upload_loop
    swallows, silently disabling streaming upload on those backends).
    """
    settings = Settings(
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        s3_presign_expiry_seconds=3600,
        local_media_root=str(tmp_path),
    )
    source = tmp_path / "source.mp4"
    source.write_bytes(b"mp4")

    storage = LocalStorage(settings)
    result = await storage.upload_file(
        str(source), "recordings/test/source.mp4", "video/mp4",
        chat_id="chat-1", bot_token="token-1",
    )
    assert result.key == "recordings/test/source.mp4"
    assert result.size_bytes == 3

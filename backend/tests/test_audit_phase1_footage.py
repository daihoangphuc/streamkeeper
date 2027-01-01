"""Phase-1 audit fixes: stop silent footage loss from race conditions.

Covers retained-session protection, heartbeat dropped predicate, salvage
lease, finish-job idempotency/repair, finalize fencing, and segment
completeness.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import func, select

from apps.api.main import app
from apps.postprocess_worker import edge_salvage
from apps.postprocess_worker import finalize as finalize_module
from apps.postprocess_worker.finalize import claim_finalize, release_finalize_lease
from apps.postprocess_worker.progress import fail_session
from apps.recorder_worker import main as recorder_main
from packages.core.settings import get_settings
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    WorkerNode,
)
from packages.db.session import session_scope
from tests.test_edge_nodes_api import NodeAuthTestClient, _provision_node, setup_db  # noqa: F401


async def _make_target() -> uuid.UUID:
    async with session_scope() as db:
        plat = (
            await db.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one()
        target = Target(
            platform_id=plat.id,
            external_username=f"phase1_{uuid.uuid4().hex[:8]}",
            status="active",
        )
        db.add(target)
        await db.flush()
        return target.id


_CREATED_SESSION_IDS: list[uuid.UUID] = []


async def _make_session(target_id: uuid.UUID, **values) -> uuid.UUID:
    async with session_scope() as db:
        sess = RecordingSession(target_id=target_id, **values)
        db.add(sess)
        await db.flush()
        _CREATED_SESSION_IDS.append(sess.id)
        return sess.id


@pytest.fixture(autouse=True)
def _close_created_sessions():
    """Tests share one DB: a leftover pending/recording session here would be
    claimed by later claim-job tests, so park every session this module
    created in a terminal state after each test."""
    yield
    if not _CREATED_SESSION_IDS:
        return
    ids = list(_CREATED_SESSION_IDS)
    _CREATED_SESSION_IDS.clear()

    async def _park() -> None:
        async with session_scope() as db:
            rows = (
                await db.execute(
                    select(RecordingSession).where(RecordingSession.id.in_(ids))
                )
            ).scalars().all()
            for row in rows:
                if row.status in ("pending", "claimed", "recording", "finalizing"):
                    row.status = "failed"
                    row.phase = "failed"
                    row.worker_id = None

    asyncio.run(_park())


async def _get_session(session_id: uuid.UUID) -> RecordingSession:
    async with session_scope() as db:
        row = await db.get(RecordingSession, session_id)
        assert row is not None
        db.expunge(row)
        return row


def test_heartbeat_omitted_session_with_fresh_heartbeat_is_not_dropped() -> None:
    """started_at age alone must not mark a live session dropped."""
    client = NodeAuthTestClient(app)
    with client:
        node_name = f"edge-hb-fresh-{uuid.uuid4().hex[:6]}"
        _, headers = _provision_node(client, node_name)

        async def _setup() -> tuple[uuid.UUID, uuid.UUID]:
            target_id = await _make_target()
            now = datetime.now(UTC)
            recording_id = await _make_session(
                target_id,
                status="recording",
                phase="recording",
                worker_id=node_name,
                started_at=now - timedelta(hours=2),
                heartbeat_at=now,
            )
            retained_id = await _make_session(
                await _make_target(),
                status="finalizing",
                phase="retrying",
                worker_id=node_name,
                started_at=now - timedelta(hours=2),
                heartbeat_at=now - timedelta(seconds=300),
            )
            return recording_id, retained_id

        recording_id, retained_id = asyncio.run(_setup())
        res = client.post(
            "/api/v1/nodes/heartbeat",
            json={
                "node_name": node_name,
                "active_slots": 0,
                "active_session_ids": [],
                "retained_session_ids": [str(retained_id)],
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text

        async def _verify() -> None:
            recording = await _get_session(recording_id)
            assert recording.status == "recording"
            assert recording.worker_id == node_name
            retained = await _get_session(retained_id)
            assert retained.status == "finalizing"
            assert retained.phase == "retrying"
            # Retained heartbeat touch refreshed the session heartbeat.
            assert retained.heartbeat_at is not None
            age = datetime.now(UTC) - retained.heartbeat_at.replace(tzinfo=UTC)
            assert age < timedelta(seconds=60)

        asyncio.run(_verify())


def test_recover_orphans_protects_retained_session_of_live_node(tmp_path) -> None:
    async def _setup() -> tuple[uuid.UUID, str]:
        target_id = await _make_target()
        node_name = f"edge-retained-{uuid.uuid4().hex[:6]}"
        now = datetime.now(UTC)
        async with session_scope() as db:
            db.add(
                WorkerNode(
                    node_name=node_name,
                    status="online",
                    last_heartbeat_at=now,
                )
            )
        session_id = await _make_session(
            target_id,
            status="finalizing",
            phase="retrying",
            worker_id=node_name,
            started_at=now - timedelta(hours=1),
            heartbeat_at=now - timedelta(seconds=300),
        )
        async with session_scope() as db:
            db.add(
                TelegramObject(
                    storage_key=f"{session_id}/seg_00001.ts",
                    chat_id="-100123",
                    message_id=301,
                    file_id="fid-retained-1",
                    size_bytes=512_000,
                    content_type="video/mp2t",
                    state="uploaded",
                )
            )
        return session_id, node_name

    session_id, node_name = asyncio.run(_setup())
    settings = get_settings()
    original_scratch = settings.recorder_local_scratch_dir
    settings.recorder_local_scratch_dir = str(tmp_path)
    try:
        asyncio.run(recorder_main.recover_orphans(settings))
    finally:
        settings.recorder_local_scratch_dir = original_scratch

    async def _verify() -> None:
        row = await _get_session(session_id)
        assert row.status == "finalizing"
        assert row.phase == "retrying"
        assert row.worker_id == node_name
        async with session_scope() as db:
            files = (
                await db.execute(
                    select(func.count())
                    .select_from(RecordingFile)
                    .where(RecordingFile.session_id == session_id)
                )
            ).scalar_one()
            assert files == 0

    asyncio.run(_verify())


def test_salvage_lease_rejected_and_no_segments_restores_state() -> None:
    async def _run() -> None:
        target_id = await _make_target()
        now = datetime.now(UTC)
        # Another salvage attempt already owns the lease.
        leased_id = await _make_session(
            target_id,
            status="finalizing",
            phase="salvaging",
            worker_id="edge-lease-node",
            heartbeat_at=now - timedelta(seconds=300),
            progress_updated_at=now,
        )
        assert await edge_salvage.salvage_edge_session(leased_id) is True
        leased = await _get_session(leased_id)
        assert leased.status == "finalizing"
        assert leased.phase == "salvaging"

        # No uploaded segments: lease is handed back exactly as found.
        empty_id = await _make_session(
            await _make_target(),
            status="recording",
            phase="recording",
            worker_id="edge-empty-node",
            heartbeat_at=now - timedelta(seconds=300),
        )
        assert await edge_salvage.salvage_edge_session(empty_id) is False
        empty = await _get_session(empty_id)
        assert empty.status == "recording"
        assert empty.phase == "recording"
        assert empty.worker_id == "edge-empty-node"

    asyncio.run(_run())


def test_finish_job_terminal_retry_repairs_missing_recording_file() -> None:
    client = NodeAuthTestClient(app)
    with client:
        node_name = f"edge-finish-{uuid.uuid4().hex[:6]}"
        _, headers = _provision_node(client, node_name)

        async def _setup() -> uuid.UUID:
            target_id = await _make_target()
            return await _make_session(
                target_id,
                status="finished",
                phase="finished",
                worker_id=node_name,
                ended_at=datetime.now(UTC),
            )

        session_id = asyncio.run(_setup())
        body = {
            "session_id": str(session_id),
            "node_name": node_name,
            "status": "finished",
            "file_size_bytes": 2048,
            "duration_seconds": 60,
            "storage_key": f"{session_id}/index.m3u8",
            "format": "hls",
            "segment_count": 2,
        }
        first = client.post("/api/v1/nodes/finish-job", json=body, headers=headers)
        assert first.status_code == 200, first.text
        second = client.post("/api/v1/nodes/finish-job", json=body, headers=headers)
        assert second.status_code == 200, second.text

        async def _count() -> int:
            async with session_scope() as db:
                return int(
                    (
                        await db.execute(
                            select(func.count())
                            .select_from(RecordingFile)
                            .where(RecordingFile.session_id == session_id)
                        )
                    ).scalar_one()
                )

        assert asyncio.run(_count()) == 1


def test_finish_job_delayed_failed_cannot_kill_fresh_pending() -> None:
    client = NodeAuthTestClient(app)
    with client:
        node_name = f"edge-delayed-{uuid.uuid4().hex[:6]}"
        _, headers = _provision_node(client, node_name)

        async def _setup() -> tuple[uuid.UUID, uuid.UUID]:
            target_id = await _make_target()
            fresh_id = await _make_session(
                target_id, status="pending", worker_id=None, phase=None
            )
            failover_id = await _make_session(
                await _make_target(),
                status="pending",
                worker_id=None,
                phase="failover_reassigned",
            )
            return fresh_id, failover_id

        fresh_id, failover_id = asyncio.run(_setup())
        rejected = client.post(
            "/api/v1/nodes/finish-job",
            json={
                "session_id": str(fresh_id),
                "node_name": node_name,
                "status": "failed",
                "error_message": "delayed failure from previous owner",
            },
            headers=headers,
        )
        assert rejected.status_code == 403, rejected.text
        assert asyncio.run(_get_session(fresh_id)).status == "pending"

        accepted = client.post(
            "/api/v1/nodes/finish-job",
            json={
                "session_id": str(failover_id),
                "node_name": node_name,
                "status": "failed",
                "error_message": "retained flush failed after failover",
            },
            headers=headers,
        )
        assert accepted.status_code == 200, accepted.text
        assert asyncio.run(_get_session(failover_id)).status == "failed"


@pytest.mark.asyncio
async def test_finalize_claim_whitelist_and_attempt_fencing() -> None:
    target_id = await _make_target()
    completed_id = await _make_session(target_id, status="completed", phase="done")
    failed_id = await _make_session(target_id, status="failed", phase="failed")
    assert await claim_finalize(completed_id) == 0
    assert await claim_finalize(failed_id) == 0

    session_id = await _make_session(target_id, status="finalizing", phase="uploading")
    attempt = await claim_finalize(session_id)
    assert attempt == 1

    # Simulate a newer attempt taking over the lease.
    async with session_scope() as db:
        row = await db.get(RecordingSession, session_id)
        assert row is not None
        row.retry_count = 2
        row.phase = "uploading"
        row.progress_updated_at = datetime.now(UTC)

    # Stale attempt must not release the lease or fail the session.
    await release_finalize_lease(session_id, "stale boom", attempt=attempt)
    row = await _get_session(session_id)
    assert row.phase == "uploading"
    assert row.progress_updated_at is not None
    assert await fail_session(session_id, "stale boom", attempt=attempt) is False
    assert (await _get_session(session_id)).status == "finalizing"

    # Completed recordings can never be flipped back to failed.
    assert await fail_session(completed_id, "late error") is False
    assert (await _get_session(completed_id)).status == "completed"


@pytest.mark.asyncio
async def test_finalize_missing_segment_never_completes(monkeypatch, tmp_path) -> None:
    target_id = await _make_target()
    session_id = await _make_session(
        target_id, status="finalizing", phase="uploading", worker_id="master"
    )
    sdir = tmp_path / str(session_id)
    sdir.mkdir(parents=True)
    (sdir / "seg_00001.ts").write_bytes(b"\x47" + b"\x00" * 187)
    (sdir / "index.m3u8").write_text(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXTINF:6.000000,\nseg_00001.ts\n"
        "#EXTINF:6.000000,\nseg_00002.ts\n"
        "#EXT-X-ENDLIST\n",
        encoding="utf-8",
    )
    # seg_00002 claims uploaded but has no file_id: not proof of storage.
    async with session_scope() as db:
        db.add(
            TelegramObject(
                storage_key=f"{session_id}/seg_00002.ts",
                chat_id="-100123",
                message_id=401,
                file_id=None,
                size_bytes=188,
                content_type="video/mp2t",
                state="uploaded",
            )
        )

    uploads: list[str] = []

    class _DummyStorage:
        supports_local_path = False

        async def ensure_bucket(self) -> None:
            return None

        async def upload_file(self, local_path, key, content_type="application/octet-stream", **kw):
            uploads.append(key)
            return SimpleNamespace(key=key, size_bytes=188)

    async def _fake_thumbnail(*args, **kwargs):
        return (
            "",
            "",
            "",
            False,
            {"duration": 12.0, "resolution": None, "video_codec": None, "audio_codec": None},
        )

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))
    monkeypatch.setattr(finalize_module, "get_storage", lambda _settings=None: _DummyStorage())
    monkeypatch.setattr(finalize_module, "make_thumbnail", _fake_thumbnail)
    monkeypatch.setattr(finalize_module, "schedule_finalize_retry", lambda *a, **kw: None)

    await finalize_module.finalize_session(session_id)

    row = await _get_session(session_id)
    assert row.status == "finalizing"
    assert row.phase == "retrying"
    assert "incomplete" in (row.error_message or "")
    assert not any(key.endswith("/index.m3u8") for key in uploads)
    async with session_scope() as db:
        files = (
            await db.execute(
                select(func.count())
                .select_from(RecordingFile)
                .where(RecordingFile.session_id == session_id)
            )
        ).scalar_one()
        assert files == 0

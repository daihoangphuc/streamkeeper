"""Tests for Edge Node crash salvage, split-session failover, and heartbeat recovery."""
from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from sqlalchemy import select

from apps.api.main import app
from apps.recorder_worker import main as recorder_main
from packages.core.settings import get_settings
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserTarget,
)
from packages.db.session import session_scope
from tests.test_edge_nodes_api import NodeAuthTestClient, _provision_node, setup_db  # noqa: F401


class _DummyStorage:
    def __init__(self) -> None:
        self.uploads: list[tuple[str, str]] = []

    async def upload_file(
        self,
        local_path: str,
        key: str,
        content_type: str = "application/octet-stream",
        *,
        chat_id: str | None = None,
        bot_token: str | None = None,
    ):
        with open(local_path, encoding="utf-8", errors="ignore") as fh:
            body = fh.read()
        self.uploads.append((key, body))
        return SimpleNamespace(key=key, size_bytes=len(body.encode("utf-8")))


def test_recover_orphans_salvages_uploaded_edge_segments_and_splits_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    dummy_storage = _DummyStorage()
    monkeypatch.setattr(
        "apps.postprocess_worker.edge_salvage.get_storage",
        lambda _settings=None: dummy_storage,
    )

    async def _run() -> tuple[uuid.UUID, uuid.UUID]:
        async with session_scope() as db:
            plat = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            user = User(
                email=f"salvage_{uuid.uuid4().hex[:6]}@example.com",
                api_key_hash=f"hash-{uuid.uuid4().hex}",
                role="member",
            )
            db.add(user)
            await db.flush()
            target = Target(
                platform_id=plat.id,
                external_username=f"edge_dead_{uuid.uuid4().hex[:6]}",
                status="active",
            )
            db.add(target)
            await db.flush()
            db.add(UserTarget(user_id=user.id, target_id=target.id, status="active"))

            stale_at = datetime.now(UTC) - timedelta(seconds=65)
            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                phase="recording",
                worker_id="edge-dead-node",
                heartbeat_at=stale_at,
                started_at=stale_at - timedelta(minutes=10),
            )
            db.add(sess)
            await db.flush()
            sid = sess.id
            tid = target.id

            for idx in range(1, 4):
                db.add(
                    TelegramObject(
                        storage_key=f"{sid}/seg_{idx:05d}.ts",
                        chat_id="-100123",
                        message_id=100 + idx,
                        file_id=f"fid-{idx}",
                        size_bytes=512_000,
                        content_type="video/mp2t",
                        state="uploaded",
                    )
                )
            await db.commit()

        settings = get_settings()
        monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))
        await recorder_main.recover_orphans(settings)
        return sid, tid

    old_sid, target_id = asyncio.run(_run())

    async def _verify() -> None:
        async with session_scope() as db:
            old_sess = await db.get(RecordingSession, old_sid)
            assert old_sess is not None
            assert old_sess.status == "finished"
            assert "recovered after edge node" in (old_sess.error_message or "")

            rec_files = (
                await db.execute(
                    select(RecordingFile).where(RecordingFile.session_id == old_sid)
                )
            ).scalars().all()
            assert len(rec_files) >= 1
            assert rec_files[0].storage_key == f"{old_sid}/index.m3u8"
            assert rec_files[0].segment_count == 3

            cont_sessions = (
                await db.execute(
                    select(RecordingSession).where(
                        RecordingSession.target_id == target_id,
                        RecordingSession.id != old_sid,
                    )
                )
            ).scalars().all()
            assert len(cont_sessions) == 1
            assert cont_sessions[0].status == "pending"
            assert cont_sessions[0].phase == "failover_split"
            assert cont_sessions[0].worker_id is None
            # Clean up continuation pending session so subsequent tests see an empty queue
            cont_sessions[0].status = "failed"
            await db.commit()

    asyncio.run(_verify())
    assert len(dummy_storage.uploads) == 1
    uploaded_key, manifest_body = dummy_storage.uploads[0]
    assert uploaded_key == f"{old_sid}/index.m3u8"
    assert "seg_00001.ts" in manifest_body
    assert "seg_00003.ts" in manifest_body
    assert "#EXT-X-ENDLIST" in manifest_body


def test_recover_orphans_redispatches_when_edge_has_zero_segments(
    monkeypatch: pytest.MonkeyPatch, tmp_path
) -> None:
    async def _run() -> uuid.UUID:
        async with session_scope() as db:
            plat = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            target = Target(
                platform_id=plat.id,
                external_username=f"edge_zero_{uuid.uuid4().hex[:6]}",
                status="active",
            )
            db.add(target)
            await db.flush()
            stale_at = datetime.now(UTC) - timedelta(seconds=65)
            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                phase="recording",
                worker_id="edge-zero-node",
                heartbeat_at=stale_at,
                started_at=stale_at,
            )
            db.add(sess)
            await db.commit()
            sid = sess.id

        settings = get_settings()
        monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))
        await recorder_main.recover_orphans(settings)
        return sid

    sid = asyncio.run(_run())

    async def _verify() -> None:
        async with session_scope() as db:
            row = await db.get(RecordingSession, sid)
            assert row is not None
            assert row.status == "pending"
            assert row.worker_id is None
            assert row.phase == "failover_reassigned"
            # Clean up pending session so subsequent tests see an empty queue
            row.status = "failed"
            await db.commit()

    asyncio.run(_verify())


def test_heartbeat_reconcile_salvages_dropped_session_instead_of_failing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dummy_storage = _DummyStorage()
    monkeypatch.setattr(
        "apps.postprocess_worker.edge_salvage.get_storage",
        lambda _settings=None: dummy_storage,
    )

    client = NodeAuthTestClient(app)
    with client:
        node_name = f"edge-hb-{uuid.uuid4().hex[:6]}"
        _, headers = _provision_node(client, node_name)

        async def _setup() -> uuid.UUID:
            async with session_scope() as db:
                plat = (
                    await db.execute(select(Platform).where(Platform.code == "tiktok"))
                ).scalar_one()
                target = Target(
                    platform_id=plat.id,
                    external_username=f"hb_salvage_{uuid.uuid4().hex[:6]}",
                    status="active",
                )
                db.add(target)
                await db.flush()
                old_at = datetime.now(UTC) - timedelta(seconds=90)
                sess = RecordingSession(
                    target_id=target.id,
                    status="recording",
                    phase="recording",
                    worker_id=node_name,
                    started_at=old_at,
                    heartbeat_at=old_at,
                )
                db.add(sess)
                await db.flush()
                sid = sess.id
                db.add(
                    TelegramObject(
                        storage_key=f"{sid}/seg_00001.ts",
                        chat_id="-100123",
                        message_id=201,
                        file_id="fid-hb-1",
                        size_bytes=256_000,
                        content_type="video/mp2t",
                        state="uploaded",
                    )
                )
                await db.commit()
                return sid

        sid = asyncio.run(_setup())

        res = client.post(
            "/api/v1/nodes/heartbeat",
            json={
                "node_name": node_name,
                "cpu_usage_pct": 5.0,
                "memory_usage_pct": 20.0,
                "disk_free_gb": 20.0,
                "active_slots": 0,
                "active_session_ids": [],
            },
            headers=headers,
        )
        assert res.status_code == 200, res.text

        async def _verify() -> None:
            async with session_scope() as db:
                row = await db.get(RecordingSession, sid)
                assert row is not None
                assert row.status == "finished"
                # Clean up continuation pending session if spawned
                cont = (
                    await db.execute(
                        select(RecordingSession).where(
                            RecordingSession.target_id == row.target_id,
                            RecordingSession.status == "pending",
                        )
                    )
                ).scalars().all()
                for c in cont:
                    c.status = "failed"
                await db.commit()

        asyncio.run(_verify())

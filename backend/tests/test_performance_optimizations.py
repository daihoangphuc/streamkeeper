"""Regression tests for production performance optimizations (P1 + P2)."""
from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import uuid
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import event, select, text

from apps.api import sse_broadcaster
from apps.api.auth import generate_api_key, hash_api_key
from apps.api.routers import recordings as recordings_router
from apps.api.routers.nodes import _create_upload_tempfile
from apps.api.sse_broadcaster import (
    SSEBroadcaster,
    fetch_shared_poll_snapshot,
    format_sse,
    slice_snapshot_for_user,
)
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


async def _ensure_schema() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()
    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            session.add(
                Platform(
                    code="tiktok",
                    display_name="TikTok",
                    adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                    is_enabled=True,
                )
            )


@pytest.mark.asyncio
async def test_sse_shared_snapshot_is_o1_and_preserves_tenant_isolation():
    """Shared SSE poll fetches once for N users and slices strictly by tenant ownership."""
    await _ensure_schema()

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()

        admin = User(
            email=f"perf_admin_{uuid.uuid4().hex[:6]}@ex.com",
            role="owner",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        u1 = User(
            email=f"perf_u1_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        u2 = User(
            email=f"perf_u2_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        u_empty = User(
            email=f"perf_u3_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add_all([admin, u1, u2, u_empty])
        await session.flush()

        t1 = Target(platform_id=plat.id, external_username=f"perf_t1_{uuid.uuid4().hex[:6]}", is_live=True)
        t2 = Target(platform_id=plat.id, external_username=f"perf_t2_{uuid.uuid4().hex[:6]}", is_live=False)
        session.add_all([t1, t2])
        await session.flush()

        session.add_all([UserTarget(user_id=u1.id, target_id=t1.id), UserTarget(user_id=u2.id, target_id=t2.id)])

        s1 = RecordingSession(target_id=t1.id, status="recording")
        s2 = RecordingSession(target_id=t2.id, status="completed")
        session.add_all([s1, s2])
        await session.flush()

        rf2 = RecordingFile(
            session_id=s2.id,
            storage_key=f"{s2.id}/index.m3u8",
            state="deleting",
            delete_progress_done=2,
            delete_progress_total=10,
        )
        session.add(rf2)
        await session.commit()

        admin_id, u1_id, u2_id, u3_id = admin.id, u1.id, u2.id, u_empty.id
        t1_id, t2_id = t1.id, t2.id
        s1_id, s2_id, rf2_id = s1.id, s2.id, rf2.id

    # Measure exact SQL query count for 4 concurrent users (must be O(1) <= 6 SELECTs)
    queries: list[str] = []

    def _count_queries(_conn, _cursor, statement, *_args):
        if statement.lstrip().upper().startswith("SELECT"):
            queries.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", _count_queries)
    try:
        shared = await fetch_shared_poll_snapshot({admin_id, u1_id, u2_id, u3_id})
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _count_queries)

    assert len(queries) <= 6, f"Expected O(1) <=6 SELECT queries for 4 users, got {len(queries)}"

    # Constant, not per-user: 1 user costs exactly as many SELECTs as 4
    # (users+links outer join, recent, active, live, deleting, and the
    # owner-exclusive watcher query that keeps legacy targets hidden).
    single_queries: list[str] = []

    def _count_single(_conn, _cursor, statement, *_args):
        if statement.lstrip().upper().startswith("SELECT"):
            single_queries.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", _count_single)
    try:
        await fetch_shared_poll_snapshot({u1_id})
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _count_single)
    assert len(single_queries) == len(queries), (
        f"Query count must not grow with user count: 1 user={len(single_queries)}, "
        f"4 users={len(queries)}"
    )

    # Tenant U1 sees only t1/s1 and does NOT see u2's s2 or deleting rf2
    u1_rows, u1_live, u1_del = slice_snapshot_for_user(shared, u1_id)
    assert {r[0] for r in u1_rows} == {s1_id}
    assert t1_id in u1_live and t2_id not in u1_live
    assert u1_del == []

    # Tenant U2 sees only t2/s2 and rf2 deleting progress
    u2_rows, u2_live, u2_del = slice_snapshot_for_user(shared, u2_id)
    assert {r[0] for r in u2_rows} == {s2_id}
    assert t1_id not in u2_live
    assert [d[0] for d in u2_del] == [rf2_id]

    # Tenant with no targets sees empty slices
    assert slice_snapshot_for_user(shared, u3_id) == ([], set(), [])

    # Admin sees all active/recent sessions, live targets, and deleting files
    adm_rows, adm_live, adm_del = slice_snapshot_for_user(shared, admin_id)
    assert {s1_id, s2_id}.issubset({r[0] for r in adm_rows})
    assert t1_id in adm_live
    assert rf2_id in {d[0] for d in adm_del}

    # Broadcaster _process_user works cleanly with shared snapshot
    bc = SSEBroadcaster()
    active_sessions: set[uuid.UUID] = set()
    active, _events = await bc._process_user(u1_id, active_sessions, shared=shared)
    assert active is True
    assert s1_id in active_sessions


@pytest.mark.asyncio
async def test_composite_and_partial_perf_indexes_exist_and_migration_0027_roundtrips():
    """Verify 3 performance indexes exist in schema and Alembic 0027 upgrades/downgrades cleanly."""
    await _ensure_schema()

    async with engine.begin() as conn:
        idx_names = {
            row[0]
            for row in (
                await conn.execute(text("SELECT name FROM sqlite_master WHERE type='index'"))
            ).all()
        }
    assert "idx_recording_files_state_created_at" in idx_names
    assert "idx_recording_sessions_worker_status" in idx_names
    assert "idx_targets_is_live" in idx_names

    # Verify Alembic migration 0027 upgrade (idempotent) -> downgrade -> upgrade on SQLite
    migration_path = (
        Path(__file__).resolve().parents[1]
        / "packages"
        / "db"
        / "migrations"
        / "versions"
        / "0027_perf_composite_indexes.py"
    )
    spec = importlib.util.spec_from_file_location("migration_0027", migration_path)
    assert spec and spec.loader
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)

    mem_engine = sa.create_engine("sqlite:///:memory:")
    try:
        with mem_engine.begin() as connection:
            Base.metadata.create_all(connection)
            context = MigrationContext.configure(connection)
            with Operations.context(context):
                migration.upgrade()
                migration.upgrade()
                names_up = {
                    r[0]
                    for r in connection.execute(
                        sa.text("SELECT name FROM sqlite_master WHERE type='index'")
                    )
                }
                assert "idx_recording_files_state_created_at" in names_up
                assert "idx_recording_sessions_worker_status" in names_up
                assert "idx_targets_is_live" in names_up

                migration.downgrade()
                names_down = {
                    r[0]
                    for r in connection.execute(
                        sa.text("SELECT name FROM sqlite_master WHERE type='index'")
                    )
                }
                assert "idx_recording_files_state_created_at" not in names_down
                assert "idx_recording_sessions_worker_status" not in names_down
                assert "idx_targets_is_live" not in names_down

                migration.upgrade()
                names_reup = {
                    r[0]
                    for r in connection.execute(
                        sa.text("SELECT name FROM sqlite_master WHERE type='index'")
                    )
                }
                assert "idx_recording_files_state_created_at" in names_reup
                assert "idx_recording_sessions_worker_status" in names_reup
                assert "idx_targets_is_live" in names_reup
    finally:
        mem_engine.dispose()


@pytest.mark.asyncio
async def test_thumbnail_prewarm_batch_check_semaphore_and_rust_json_sse(tmp_path):
    """Verify non-blocking thumb check, concurrency bound, tempfile helper, and Rust JSON SSE."""
    assert sse_broadcaster._fast_to_json is not None
    sse_line = format_sse({"type": "hello", "n": 42})
    assert sse_line.startswith("data: ") and sse_line.endswith("\n\n")
    assert json.loads(sse_line[len("data: ") :]) == {"type": "hello", "n": 42}

    existing = tmp_path / "hit.webp"
    existing.write_bytes(b"ok")
    candidates = [
        ("k_hit", str(existing)),
        ("k_miss_1", str(tmp_path / "m1.webp")),
        ("k_miss_2", str(tmp_path / "m2.webp")),
        ("k_miss_3", str(tmp_path / "m3.webp")),
    ]
    missing = recordings_router._collect_missing_thumb_keys(candidates, limit=2)
    assert missing == ["k_miss_1", "k_miss_2"]

    sem = recordings_router._get_thumb_prewarm_semaphore()
    assert isinstance(sem, asyncio.Semaphore)
    assert recordings_router._THUMB_PREWARM_CONCURRENCY == 4

    path, fh = await asyncio.to_thread(_create_upload_tempfile)
    try:
        await asyncio.to_thread(fh.write, b"ts-chunk")
        await asyncio.to_thread(fh.close)
        assert os.path.isfile(path)
    finally:
        os.unlink(path)

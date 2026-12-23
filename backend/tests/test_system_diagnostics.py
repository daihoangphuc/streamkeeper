"""Regression tests for the admin diagnostics page endpoints."""
from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.core.log_hub import LogHub
from packages.core.logging import configure_logging, get_logger
from packages.db.models import Base, User
from packages.db.session import engine, session_scope


@pytest.fixture(autouse=True)
def _prepare_users():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            for email, key, role in (
                ("sys-admin@test.com", "system-admin-key", "owner"),
                ("sys-member@test.com", "system-member-key", "member"),
            ):
                exists = await db.scalar(select(User.id).where(User.email == email))
                if not exists:
                    db.add(
                        User(
                            id=uuid.uuid4(),
                            email=email,
                            api_key_hash=hash_api_key(key),
                            role=role,
                        )
                    )

    asyncio.run(setup())


ADMIN = {"Authorization": "Bearer system-admin-key"}
MEMBER = {"Authorization": "Bearer system-member-key"}


def test_config_is_rbac_protected_and_redacts_secrets():
    client = TestClient(app)
    assert client.get("/api/v1/system/config", headers=MEMBER).status_code == 403

    resp = client.get("/api/v1/system/config", headers=ADMIN)
    assert resp.status_code == 200
    body = resp.json()
    assert body["total"] > 30
    secrets = {
        item["key"]: item["value"]
        for group in body["groups"]
        for item in group["items"]
        if item["sensitive"]
    }
    assert secrets["secret_key"] == "******"
    assert secrets["database_url"] == "******"
    # No raw credentials may appear anywhere in the response.
    assert "test-only-not-a-secret" not in resp.text
    assert "sqlite+aiosqlite:///" not in resp.text
    # Only allowlisted keys are returned.
    assert "telegram_userbot_session" not in resp.text


def test_status_reports_all_sections():
    client = TestClient(app)
    resp = client.get("/api/v1/system/status", headers=ADMIN)
    assert resp.status_code == 200
    body = resp.json()
    for section in (
        "process", "host", "cpu", "memory", "swap",
        "disks", "cgroup", "database", "workers", "counts",
    ):
        assert section in body
    assert body["database"]["ok"] is True
    assert body["database"]["backend"] == "sqlite"
    assert body["counts"]["users"] >= 2
    assert body["process"]["pid"] > 0


def test_log_hub_is_bounded_and_sequence_based():
    hub = LogHub(capacity=3)
    for i in range(5):
        hub.publish(ts="t", level="INFO", event=f"e{i}", fields={"n": i})
    seq, last = hub.snapshot()
    assert seq == 5
    assert [e.event for e in last] == ["e2", "e3", "e4"]
    assert [e.event for e in hub.since(3)] == ["e3", "e4"]
    assert hub.since(99) == []
    assert hub.since(0, limit=2) == [e for e in hub.since(0)][:2]


def test_log_capture_masks_tokens_before_buffering():
    configure_logging()
    before = LogHub(capacity=10)
    # Capture processor uses the module-level hub; drain it via its own API.
    from packages.core.log_hub import log_hub

    log = get_logger("test.system.diagnostics")
    log.info("test.secret_leak", api_key="sk_abcdefghijklmnopqrstuvwxyz0123456789")
    entries = log_hub.since(log_hub.current_seq() - 1)
    assert entries
    payload = str(entries[-1].fields)
    assert "sk_abcdefghijklmnopqrstuvwxyz0123456789" not in payload
    assert before.snapshot()[0] == 0


def test_log_ticket_rbac_and_stream_hello():
    from urllib.parse import parse_qs, urlparse

    from apps.api.routers.system import stream_logs

    client = TestClient(app)
    assert client.get("/api/v1/system/logs/ticket", headers=MEMBER).status_code == 403

    resp = client.get("/api/v1/system/logs/ticket", headers=ADMIN)
    assert resp.status_code == 200
    ticket = resp.json()
    assert ticket["url"].startswith("/api/v1/system/logs/stream?uid=")
    assert "sig=" in ticket["url"]

    bad = client.get("/api/v1/system/logs/stream?uid=x&exp=0&sig=bad")
    assert bad.status_code == 401

    # Drive the generator directly with an already-disconnected request so the
    # test terminates after the hello frame (a real TestClient.stream() would
    # wait forever on the intentionally endless SSE loop).
    params = parse_qs(urlparse(ticket["url"]).query)

    class FakeRequest:
        async def is_disconnected(self) -> bool:
            return True

    async def read_stream():
        response = await stream_logs(
            FakeRequest(),  # type: ignore[arg-type]
            uid=params["uid"][0], exp=params["exp"][0], sig=params["sig"][0],
            level="DEBUG", q="",
        )
        assert response.media_type == "text/event-stream"
        chunks = []
        async for chunk in response.body_iterator:
            chunks.append(chunk)
            if len(chunks) >= 3:
                break
        return chunks

    chunks = asyncio.run(read_stream())
    assert chunks
    assert '"type": "hello"' in chunks[0]


def test_offline_nodes_zero_live_metrics_and_are_excluded_from_system_online_count():
    from datetime import UTC, datetime, timedelta

    from apps.api.routers import system as system_router
    from packages.db.models import WorkerNode

    stale_name = f"stale-node-{uuid.uuid4().hex[:6]}"
    fresh_name = f"fresh-node-{uuid.uuid4().hex[:6]}"
    now = datetime.now(UTC)

    async def seed_nodes() -> tuple[str, str]:
        async with session_scope() as db:
            stale = WorkerNode(
                node_name=stale_name,
                region="default",
                status="online",
                max_slots=25,
                active_slots=7,
                cpu_usage_pct=3.1,
                memory_usage_pct=41.0,
                disk_free_gb=100.0,
                last_heartbeat_at=now - timedelta(hours=2),
            )
            fresh = WorkerNode(
                node_name=fresh_name,
                region="default",
                status="online",
                max_slots=10,
                active_slots=2,
                cpu_usage_pct=12.5,
                memory_usage_pct=25.0,
                disk_free_gb=50.0,
                last_heartbeat_at=now,
            )
            db.add_all([stale, fresh])
            await db.flush()
            return str(stale.id), str(fresh.id)

    async def cleanup_nodes(ids: list[str]) -> None:
        from sqlalchemy import delete

        async with session_scope() as db:
            await db.execute(
                delete(WorkerNode).where(WorkerNode.id.in_([uuid.UUID(i) for i in ids]))
            )

    stale_id, fresh_id = asyncio.run(seed_nodes())
    try:
        client = TestClient(app)

        # 1. GET /api/v1/nodes must report 0 slots/CPU/RAM for the offline node
        listed = client.get("/api/v1/nodes", headers=ADMIN)
        assert listed.status_code == 200, listed.text
        by_id = {n["id"]: n for n in listed.json()}
        assert by_id[stale_id]["is_online"] is False
        assert by_id[stale_id]["status"] == "offline"
        assert by_id[stale_id]["active_slots"] == 0
        assert by_id[stale_id]["cpu_usage_pct"] == 0.0
        assert by_id[stale_id]["memory_usage_pct"] == 0.0
        assert by_id[fresh_id]["is_online"] is True
        assert by_id[fresh_id]["active_slots"] == 2
        assert by_id[fresh_id]["cpu_usage_pct"] == 12.5

        # 2. GET /api/v1/nodes/{id} must also zero live metrics when offline
        detail = client.get(f"/api/v1/nodes/{stale_id}", headers=ADMIN)
        assert detail.status_code == 200, detail.text
        d_body = detail.json()
        assert d_body["is_online"] is False
        assert d_body["status"] == "offline"
        assert d_body["active_slots"] == 0
        assert d_body["cpu_usage_pct"] == 0.0
        assert d_body["memory_usage_pct"] == 0.0

        # 3. GET /api/v1/system/status must count only heartbeat-fresh nodes as online
        system_router._status_cache = None
        sys_resp = client.get("/api/v1/system/status", headers=ADMIN)
        assert sys_resp.status_code == 200, sys_resp.text
        workers = sys_resp.json()["workers"]
        assert workers["registered"] >= 2
        assert workers["online"] < workers["registered"]
    finally:
        system_router._status_cache = None
        asyncio.run(cleanup_nodes([stale_id, fresh_id]))


def test_sweep_stale_worker_nodes_marks_offline_and_clears_slots():
    from datetime import UTC, datetime, timedelta

    from packages.core.alerts import sweep_stale_worker_nodes
    from packages.core.settings import get_settings
    from packages.db.models import WorkerNode
    from packages.db.session import session_scope

    stale_name = f"sweep-stale-{uuid.uuid4().hex[:6]}"
    fresh_name = f"sweep-fresh-{uuid.uuid4().hex[:6]}"
    now = datetime.now(UTC)

    async def seed() -> None:
        async with session_scope() as db:
            db.add_all(
                [
                    WorkerNode(
                        node_name=stale_name,
                        region="default",
                        status="online",
                        max_slots=4,
                        active_slots=4,
                        last_heartbeat_at=now - timedelta(minutes=10),
                    ),
                    WorkerNode(
                        node_name=fresh_name,
                        region="default",
                        status="online",
                        max_slots=4,
                        active_slots=2,
                        last_heartbeat_at=now,
                    ),
                ]
            )

    asyncio.run(seed())
    try:
        swept = asyncio.run(sweep_stale_worker_nodes(get_settings()))
        assert swept >= 1

        async def check() -> None:
            async with session_scope() as db:
                stale = (
                    await db.execute(select(WorkerNode).where(WorkerNode.node_name == stale_name))
                ).scalar_one()
                fresh = (
                    await db.execute(select(WorkerNode).where(WorkerNode.node_name == fresh_name))
                ).scalar_one()
                assert stale.status == "offline"
                assert stale.active_slots == 0
                assert fresh.status == "online"
                assert fresh.active_slots == 2

        asyncio.run(check())
    finally:
        async def cleanup() -> None:
            from sqlalchemy import delete

            async with session_scope() as db:
                await db.execute(
                    delete(WorkerNode).where(WorkerNode.node_name.in_([stale_name, fresh_name]))
                )

        asyncio.run(cleanup())

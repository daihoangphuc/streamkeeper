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

from __future__ import annotations

import asyncio
import uuid
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import Base, EdgeNodeToken, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope


@pytest.fixture(autouse=True)
def prepare_schema_and_admin():
    async def setup():
        from sqlalchemy import select
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as db:
            if not (await db.execute(select(User.id).where(User.email == "admin@test.com"))).scalar_one_or_none():
                db.add(User(id=uuid.uuid4(), email="admin@test.com", api_key_hash=hash_api_key("test-key-123"), role="owner"))
            if not (await db.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one_or_none():
                db.add(Platform(code="tiktok", display_name="TikTok", adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter", is_enabled=True))
    asyncio.run(setup())


def test_node_tokens_are_scoped_revocable_and_uploads_validated(monkeypatch):
    from packages.core.settings import get_settings

    monkeypatch.setattr(get_settings(), "edge_node_auth_secret", "legacy-shared-secret")
    client = TestClient(app)
    admin = {"Authorization": "Bearer test-key-123"}
    a = client.post("/api/v1/nodes/provision", headers=admin, json={"node_name": f"tok-a-{uuid.uuid4().hex[:6]}"})
    b = client.post("/api/v1/nodes/provision", headers=admin, json={"node_name": f"tok-b-{uuid.uuid4().hex[:6]}"})
    assert a.status_code == b.status_code == 200
    token_a, token_b = a.json()["worker_token"], b.json()["worker_token"]
    node_a, node_b = a.json()["node_id"], b.json()["node_id"]
    auth_a = {"x-node-auth": token_a}
    assert client.post("/api/v1/nodes/heartbeat", headers={"x-node-auth": token_b},
                       json={"node_name": "forged-name"}).status_code == 200
    assert client.post("/api/v1/nodes/register", headers={"x-node-auth": "legacy-shared-secret"},
                       json={"node_name": f"untrusted-{uuid.uuid4().hex[:6]}"}).status_code == 401
    assert client.post("/api/v1/nodes/register", headers=auth_a,
                       json={"node_name": "forged-other-node"}).status_code == 403

    async def add_owned_session():
        async with session_scope() as db:
            platform = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            target = Target(external_username=f"scoped-{uuid.uuid4().hex[:6]}", platform_id=platform.id, status="active")
            db.add(target)
            await db.flush()
            from packages.db.models import WorkerNode
            row = RecordingSession(target_id=target.id, status="recording", worker_id=(await db.get(WorkerNode, uuid.UUID(node_b))).node_name)
            db.add(row)
            await db.flush()
            return str(row.id)

    sid = asyncio.run(add_owned_session())
    denied = client.post("/api/v1/nodes/report-progress", headers=auth_a,
                         json={"session_id": sid, "node_name": "forged-b", "phase": "recording"})
    assert denied.status_code == 403

    pending = asyncio.run(_add_pending_for_node(node_b))
    claim = client.post("/api/v1/nodes/claim-job", headers=auth_a, json={"node_name": "forged-b"})
    assert claim.status_code == 200 and claim.json()["has_job"] is False
    assert asyncio.run(_session_worker(pending)) is not None

    assert client.get("/api/v1/nodes", headers=auth_a).status_code in (401, 403)
    assert client.get("/api/v1/nodes", headers=admin).status_code == 200

    bad_upload = client.post("/api/v1/nodes/upload-segment", headers=auth_a,
                             data={"session_id": sid, "filename": "thumb.png"},
                             files={"file": ("thumb.png", b"MZ\x00malware", "image/png")})
    assert bad_upload.status_code == 415

    revoke = client.post(f"/api/v1/nodes/{node_a}/revoke", headers=admin)
    assert revoke.status_code == 200
    assert client.post("/api/v1/nodes/heartbeat", headers=auth_a,
                       json={"node_name": "anything"}).status_code == 401

    async def token_hash_is_stored():
        async with session_scope() as db:
            rows = (await db.execute(select(EdgeNodeToken).where(EdgeNodeToken.node_id == uuid.UUID(node_a)))).scalars().all()
            assert len(rows) == 1
            assert rows[0].token_hash != token_a
    asyncio.run(token_hash_is_stored())


def test_active_node_token_sliding_renewal_and_expiry_guards():
    client = TestClient(app)
    admin = {"Authorization": "Bearer test-key-123"}
    node_name = f"tok-slide-{uuid.uuid4().hex[:6]}"
    prov = client.post("/api/v1/nodes/provision", headers=admin, json={"node_name": node_name})
    assert prov.status_code == 200
    token = prov.json()["worker_token"]
    node_id = uuid.UUID(prov.json()["node_id"])
    headers = {"x-node-auth": token}

    async def set_token_state(*, expires_delta: timedelta, clear_last_used: bool = True, revoke: bool = False):
        async with session_scope() as db:
            row = (await db.execute(select(EdgeNodeToken).where(EdgeNodeToken.node_id == node_id))).scalar_one()
            now = utc_now()
            row.expires_at = now + expires_delta
            if clear_last_used:
                row.last_used_at = None
            row.revoked_at = now if revoke else None
            await db.commit()
            return as_utc(row.expires_at)

    async def read_expiry():
        async with session_scope() as db:
            row = (await db.execute(select(EdgeNodeToken).where(EdgeNodeToken.node_id == node_id))).scalar_one()
            return as_utc(row.expires_at)

    # 1. Fresh token (>45d remaining) should NOT be extended prematurely on heartbeat.
    fresh_exp = asyncio.run(set_token_state(expires_delta=timedelta(days=70)))
    assert client.post("/api/v1/nodes/heartbeat", headers=headers, json={"node_name": node_name}).status_code == 200
    assert asyncio.run(read_expiry()) == fresh_exp

    # 2. Active token past halfway mark (<45d remaining) auto-renews to ~90 days on heartbeat.
    asyncio.run(set_token_state(expires_delta=timedelta(days=20)))
    assert client.post("/api/v1/nodes/heartbeat", headers=headers, json={"node_name": node_name}).status_code == 200
    renewed_hb = asyncio.run(read_expiry())
    assert renewed_hb is not None and (renewed_hb - utc_now()) > timedelta(days=88)

    # 3. Near-expiry token also auto-renews when the edge worker restarts and calls /register.
    asyncio.run(set_token_state(expires_delta=timedelta(days=10)))
    reg = client.post("/api/v1/nodes/register", headers=headers, json={"node_name": node_name})
    assert reg.status_code == 200
    renewed_reg = asyncio.run(read_expiry())
    assert renewed_reg is not None and (renewed_reg - utc_now()) > timedelta(days=88)

    # 4. Already-expired token (>90d idle) is rejected with 401 and never renewed.
    expired_at = asyncio.run(set_token_state(expires_delta=timedelta(minutes=-5)))
    assert client.post("/api/v1/nodes/heartbeat", headers=headers, json={"node_name": node_name}).status_code == 401
    assert asyncio.run(read_expiry()) == expired_at

    # 5. Revoked token is rejected with 401 even if within expiry window and never renewed.
    revoked_exp = asyncio.run(set_token_state(expires_delta=timedelta(days=10), revoke=True))
    assert client.post("/api/v1/nodes/heartbeat", headers=headers, json={"node_name": node_name}).status_code == 401
    assert asyncio.run(read_expiry()) == revoked_exp


async def _add_pending_for_node(node_id: str) -> uuid.UUID:
    from packages.db.models import WorkerNode
    async with session_scope() as db:
        node = await db.get(WorkerNode, uuid.UUID(node_id))
        platform = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        target = Target(external_username=f"pending-{uuid.uuid4().hex[:6]}", platform_id=platform.id, status="active")
        db.add(target)
        await db.flush()
        row = RecordingSession(target_id=target.id, status="pending", worker_id=node.node_name)
        db.add(row)
        await db.flush()
        return row.id


async def _session_worker(session_id: uuid.UUID):
    async with session_scope() as db:
        row = await db.get(RecordingSession, session_id)
        return row.worker_id

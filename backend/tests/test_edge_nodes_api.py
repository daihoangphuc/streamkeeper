"""Integration tests for Edge Worker Nodes API & Task Distribution."""
from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi.testclient import TestClient

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.db.models import Base, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope


def _provision_node(client: TestClient, node_name: str, **values):
    response = client.post(
        "/api/v1/nodes/provision",
        headers={"Authorization": "Bearer test-key-123"},
        json={"node_name": node_name, "region": "sg", **values},
    )
    assert response.status_code == 200, response.text
    token = response.json()["worker_token"]
    return response.json(), {"x-node-auth": token}


class NodeAuthTestClient(TestClient):
    """Test adapter: old test setup calls to register now provision as admin first."""
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.node_tokens: dict[str, str] = {}

    def post(self, url, *args, **kwargs):
        body = kwargs.get("json") or {}
        if url == "/api/v1/nodes/register" and not (kwargs.get("headers") or {}).get("x-node-auth"):
            name = body["node_name"]
            token = self.node_tokens.get(name)
            if token is None:
                provisioned, _ = _provision_node(self, name, **{k: v for k, v in body.items() if k != "node_name"})
                token = provisioned["worker_token"]
                self.node_tokens[name] = token
            headers = dict(kwargs.get("headers") or {})
            headers["x-node-auth"] = token
            kwargs["headers"] = headers
        elif url.startswith("/api/v1/nodes/"):
            name = body.get("node_name")
            token = self.node_tokens.get(name) if name else next(iter(self.node_tokens.values()), None)
            if token and not (kwargs.get("headers") or {}).get("x-node-auth"):
                headers = dict(kwargs.get("headers") or {})
                headers["x-node-auth"] = token
                kwargs["headers"] = headers
        return super().post(url, *args, **kwargs)


@pytest.fixture(autouse=True)
def setup_db():
    async def _init():
        from sqlalchemy import select
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

        async with session_scope() as session:
            # Create test user if not exists
            user_row = (await session.execute(select(User).where(User.email == "admin@test.com"))).scalar_one_or_none()
            if not user_row:
                u = User(
                    id=uuid.uuid4(),
                    email="admin@test.com",
                    api_key_hash=hash_api_key("test-key-123"),
                    role="owner",
                )
                session.add(u)

            # Create test platform if not exists
            plat_row = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one_or_none()
            if not plat_row:
                p = Platform(
                    code="tiktok",
                    display_name="TikTok",
                    adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                    is_enabled=True,
                )
                session.add(p)

    asyncio.run(_init())
    yield


def test_edge_node_lifecycle_and_claim_job():
    client = NodeAuthTestClient(app)
    auth_headers = {"Authorization": "Bearer test-key-123"}

    # 1. Register Edge Node
    reg_resp = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": "test-vps-sg-01",
            "hostname": "vps-sg.example.com",
            "ip_address": "128.199.1.1",
            "region": "sg",
            "max_slots": 5,
            "version": "1.0.0",
        },
    )
    assert reg_resp.status_code == 200
    data = reg_resp.json()
    assert data["status"] == "ok"
    assert data["node_name"] == "test-vps-sg-01"
    assert data["region"] == "sg"

    # 2. Heartbeat
    hb_resp = client.post(
        "/api/v1/nodes/heartbeat",
        json={
            "node_name": "test-vps-sg-01",
            "cpu_usage_pct": 25.5,
            "memory_usage_pct": 40.0,
            "disk_free_gb": 45.2,
            "active_slots": 0,
        },
    )
    assert hb_resp.status_code == 200
    assert hb_resp.json()["status"] == "ok"

    # 3. List Nodes via Admin endpoint
    list_resp = client.get("/api/v1/nodes", headers=auth_headers)
    assert list_resp.status_code == 200
    nodes = list_resp.json()
    assert len(nodes) >= 1
    found = next((n for n in nodes if n["node_name"] == "test-vps-sg-01"), None)
    assert found is not None
    assert found["is_online"] is True
    assert found["cpu_usage_pct"] == 25.5
    assert found["region"] == "sg"

    # 4. Claim job when none pending
    claim_resp = client.post(
        "/api/v1/nodes/claim-job",
        json={"node_name": "test-vps-sg-01", "region": "sg", "available_slots": 5},
    )
    assert claim_resp.status_code == 200
    assert claim_resp.json()["has_job"] is False

    # 5. Create a target and a pending recording session
    async def _add_pending_session():
        async with session_scope() as session:
            target = Target(
                external_username="test_creator",
                platform_id=1,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()

            sess = RecordingSession(
                target_id=target.id,
                status="pending",
                node_region="sg",
            )
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_add_pending_session())

    # 6. Edge node claims the pending session
    claim_resp2 = client.post(
        "/api/v1/nodes/claim-job",
        json={"node_name": "test-vps-sg-01", "region": "sg", "available_slots": 5},
    )
    assert claim_resp2.status_code == 200
    claim_data = claim_resp2.json()
    assert claim_data["has_job"] is True
    assert claim_data["session"]["id"] == sess_id
    assert claim_data["session"]["external_username"] == "test_creator"

    # 7. Report progress
    prog_resp = client.post(
        "/api/v1/nodes/report-progress",
        json={
            "session_id": sess_id,
            "node_name": "test-vps-sg-01",
            "phase": "recording",
            "progress_done": 10,
            "progress_total": 100,
        },
    )
    assert prog_resp.status_code == 200

    # 8. Finish job
    finish_resp = client.post(
        "/api/v1/nodes/finish-job",
        json={
            "session_id": sess_id,
            "node_name": "test-vps-sg-01",
            "status": "finished",
            "file_size_bytes": 1024000,
            "duration_seconds": 120,
            "storage_key": f"{sess_id}/index.m3u8",
            "format": "hls",
            "segment_count": 6,
        },
    )
    assert finish_resp.status_code == 200
    assert finish_resp.json()["status"] == "ok"


def test_proxies_api_endpoints():
    client = NodeAuthTestClient(app)
    auth_headers = {"Authorization": "Bearer test-key-123"}

    # 1. Add Proxies (public IPs only — private/RFC1918 proxy targets are blocked against SSRF)
    add_resp = client.post(
        "/api/v1/proxies",
        headers=auth_headers,
        json={"proxies": ["http://1.1.1.1:8080", "socks5://user:pass@8.8.8.8:1080"]},
    )
    assert add_resp.status_code == 200
    assert add_resp.json()["status"] == "ok"

    # 2. List Proxies
    list_resp = client.get("/api/v1/proxies", headers=auth_headers)
    assert list_resp.status_code == 200
    data = list_resp.json()
    assert data["total_count"] >= 2
    assert any("1.1.1.1" in p["url"] for p in data["proxies"])

    # 3. Test Captcha endpoint
    cap_resp = client.post("/api/v1/captcha/test", headers=auth_headers)
    assert cap_resp.status_code == 200
    assert "status" in cap_resp.json()


def test_edge_node_auth_enforcement(monkeypatch):
    """Legacy shared secret is rejected; an individual provisioned token works."""
    from packages.core.settings import get_settings
    monkeypatch.setattr(get_settings(), "edge_node_auth_secret", "super-secret-edge-token")

    client = NodeAuthTestClient(app)
    provisioned, node_headers = _provision_node(client, "auth-enforcement-node")
    client.node_tokens["auth-enforcement-node"] = provisioned["worker_token"]

    # 1. Unauthenticated heartbeat should return 401
    hb_unauth = client.request(
        "POST", "/api/v1/nodes/heartbeat",
        json={"node_name": "test-vps-sg-01"},
    )
    assert hb_unauth.status_code == 401
    assert hb_unauth.json()["detail"] == "Invalid node auth token"

    # 2. The former fleet-wide secret is no longer accepted.
    hb_auth = client.post(
        "/api/v1/nodes/heartbeat",
        headers={"x-node-auth": "super-secret-edge-token"},
        json={"node_name": "auth-enforcement-node"},
    )
    assert hb_auth.status_code == 401

    # 3. Unauthenticated claim-job should return 401
    claim_unauth = client.request(
        "POST", "/api/v1/nodes/claim-job",
        json={"node_name": "auth-enforcement-node"},
    )
    assert claim_unauth.status_code == 401

    # 4. Authenticated claim-job should succeed
    claim_auth = client.post(
        "/api/v1/nodes/claim-job",
        headers=node_headers,
        json={"node_name": "auth-enforcement-node"},
    )
    assert claim_auth.status_code == 200


def test_get_node_detail_and_workload():
    client = NodeAuthTestClient(app)
    auth_headers = {"Authorization": "Bearer test-key-123"}

    # 1. Register a dedicated node
    node_name = "test-node-detail-vps"
    reg_resp = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": node_name,
            "hostname": "vps-detail.example.com",
            "ip_address": "192.168.1.50",
            "region": "us",
            "max_slots": 8,
            "version": "1.2.0",
        },
    )
    assert reg_resp.status_code == 200
    node_id = reg_resp.json()["node_id"]

    # 2. Get detail of node with no active sessions
    detail_resp = client.get(f"/api/v1/nodes/{node_id}", headers=auth_headers)
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert detail["id"] == node_id
    assert detail["node_name"] == node_name
    assert detail["hostname"] == "vps-detail.example.com"
    assert detail["ip_address"] == "192.168.1.50"
    assert detail["region"] == "us"
    assert detail["max_slots"] == 8
    assert detail["version"] == "1.2.0"
    assert detail["is_online"] is True
    assert "env_config" in detail
    assert detail["env_config"]["NODE_NAME"] == node_name
    assert detail["env_config"]["MAX_CONCURRENT_SLOTS"] == 8
    assert detail["active_sessions"] == []
    assert "system_info" in detail
    # Fallback system_info chi chua du lieu THUC (telemetry + host); cac muc
    # bia truoc day (os/kernel/uptime/geo doan tu IP) da bi loai bo.
    assert "cpu" in detail["system_info"]
    assert "memory" in detail["system_info"]
    assert "disk" in detail["system_info"]
    assert "runtime" in detail["system_info"]
    assert "host" in detail["system_info"]
    assert "os" not in detail["system_info"]

    # 3. Create an active recording session assigned to this node
    async def _add_active_session():
        async with session_scope() as session:
            target = Target(
                external_username="creator_detail_test",
                platform_id=1,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()

            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id=node_name,
                node_region="us",
                phase="recording",
                progress_done=50,
                progress_total=100,
                progress_bytes_done=1048576,
            )
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_add_active_session())

    # 4. Fetch node detail again and verify active session is included
    detail_resp2 = client.get(f"/api/v1/nodes/{node_id}", headers=auth_headers)
    assert detail_resp2.status_code == 200
    detail2 = detail_resp2.json()
    assert len(detail2["active_sessions"]) >= 1
    found_sess = next((s for s in detail2["active_sessions"] if s["session_id"] == sess_id), None)
    assert found_sess is not None
    assert found_sess["target_username"] == "creator_detail_test"
    assert found_sess["status"] == "recording"
    assert found_sess["progress_bytes_done"] == 1048576

    # 5. Invalid UUID and Not Found checks
    bad_uuid_resp = client.get("/api/v1/nodes/not-a-uuid", headers=auth_headers)
    assert bad_uuid_resp.status_code == 400

    not_found_resp = client.get(f"/api/v1/nodes/{uuid.uuid4()}", headers=auth_headers)
    assert not_found_resp.status_code == 404


def test_open_registration_disabled_by_default(monkeypatch):
    """Registration without a pre-issued node token is always rejected."""
    from packages.core.settings import get_settings
    monkeypatch.setattr(get_settings(), "edge_node_auth_secret", "")
    client = NodeAuthTestClient(app)

    reg = client.request("POST", "/api/v1/nodes/register", json={"node_name": f"ghost-{uuid.uuid4().hex[:6]}"})
    assert reg.status_code == 401


def test_claim_job_rejects_unregistered_node():
    """Node đã bị xóa (hoặc chưa từng đăng ký) không được nhận job."""
    client = NodeAuthTestClient(app)

    resp = client.request(
        "POST",
        "/api/v1/nodes/claim-job",
        json={"node_name": f"ghost-claim-{uuid.uuid4().hex[:6]}", "region": "sg"},
    )
    assert resp.status_code == 401


def test_upload_segment_filename_whitelist_and_unknown_session():
    """Filename phải thuộc whitelist (chặn path traversal); session phải tồn tại."""
    client = NodeAuthTestClient(app)
    client.post("/api/v1/nodes/register", json={"node_name": "upload-validation-node", "region": "sg"})

    bad = client.post(
        "/api/v1/nodes/upload-segment",
        data={"session_id": str(uuid.uuid4()), "filename": "../evil.ts"},
        files={"file": ("evil.ts", b"x", "video/mp2t")},
    )
    assert bad.status_code == 400

    missing = client.post(
        "/api/v1/nodes/upload-segment",
        data={"session_id": str(uuid.uuid4()), "filename": "seg_00001.ts"},
        files={"file": ("seg_00001.ts", b"x", "video/mp2t")},
    )
    assert missing.status_code == 415


def test_register_preserves_admin_config_and_validates_patch():
    """Re-register không được ghi đè max_slots/region mà admin đã PATCH."""
    client = NodeAuthTestClient(app)
    auth_headers = {"Authorization": "Bearer test-key-123"}
    node_name = f"preserve-config-{uuid.uuid4().hex[:6]}"

    reg = client.post(
        "/api/v1/nodes/register",
        json={"node_name": node_name, "region": "sg", "max_slots": 5},
    )
    assert reg.status_code == 200
    node_id = reg.json()["node_id"]

    patch = client.patch(
        f"/api/v1/nodes/{node_id}", headers=auth_headers, json={"max_slots": 9, "region": "fr"}
    )
    assert patch.status_code == 200

    # PATCH phải validate enum status + biên max_slots.
    bad_patch = client.patch(
        f"/api/v1/nodes/{node_id}", headers=auth_headers, json={"status": "banana"}
    )
    assert bad_patch.status_code == 422
    bad_slots = client.patch(
        f"/api/v1/nodes/{node_id}", headers=auth_headers, json={"max_slots": 0}
    )
    assert bad_slots.status_code == 422

    # Worker re-register với env khác -> giữ nguyên config admin.
    reg2 = client.post(
        "/api/v1/nodes/register",
        json={"node_name": node_name, "region": "us", "max_slots": 20},
    )
    assert reg2.status_code == 200

    lst = client.get("/api/v1/nodes", headers=auth_headers)
    node = next(n for n in lst.json() if n["node_name"] == node_name)
    assert node["max_slots"] == 9
    assert node["region"] == "fr"


def test_progress_and_finish_job_respect_ownership():
    """Node khác không được ghi progress hay finalize session của node đang giữ."""
    client = NodeAuthTestClient(app)
    owner = f"own-a-{uuid.uuid4().hex[:6]}"
    other = f"own-b-{uuid.uuid4().hex[:6]}"

    for name in (owner, other):
        r = client.post("/api/v1/nodes/register", json={"node_name": name, "region": "sg"})
        assert r.status_code == 200

    async def _add_owned_session():
        async with session_scope() as session:
            target = Target(
                external_username="creator_ownership",
                platform_id=1,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id=owner,
            )
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_add_owned_session())

    # Node khác report progress -> phải nhận lệnh stop.
    prog_other = client.post(
        "/api/v1/nodes/report-progress",
        json={"session_id": sess_id, "node_name": other, "phase": "recording", "progress_done": 1},
    )
    assert prog_other.status_code == 403

    # Chủ sở hữu report progress -> tiếp tục bình thường.
    prog_owner = client.post(
        "/api/v1/nodes/report-progress",
        json={"session_id": sess_id, "node_name": owner, "phase": "recording", "progress_done": 2},
    )
    assert prog_owner.json()["should_stop"] is False

    # Node khác finish-job -> bị bỏ qua, không đụng session.
    fin_other = client.post(
        "/api/v1/nodes/finish-job",
        json={"session_id": sess_id, "node_name": other, "status": "finished"},
    )
    assert fin_other.status_code == 403

    # Chủ sở hữu finish-job -> final bình thường.
    fin_owner = client.post(
        "/api/v1/nodes/finish-job",
        json={
            "session_id": sess_id,
            "node_name": owner,
            "status": "finished",
            "file_size_bytes": 2048,
            "duration_seconds": 60,
            "storage_key": f"{sess_id}/index.m3u8",
            "format": "hls",
            "segment_count": 2,
        },
    )
    assert fin_owner.status_code == 200
    assert fin_owner.json() == {"status": "ok", "final_status": "finished"}


def test_claim_job_resets_phase_from_failover_reassigned():
    client = NodeAuthTestClient(app)

    # Đăng ký 1 node
    node_name = f"edge-test-{uuid.uuid4().hex[:6]}"
    client.post("/api/v1/nodes/register", json={"node_name": node_name, "region": "default"})

    # Tạo 1 target và 1 session có phase="failover_reassigned"
    async def _create_stuck_session():
        async with session_scope() as session:
            from packages.db.models import Platform, RecordingSession, Target
            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            t = Target(platform_id=plat.id, external_username=f"user_{uuid.uuid4().hex[:6]}", status="active")
            session.add(t)
            await session.flush()
            sess = RecordingSession(
                target_id=t.id,
                status="pending",
                phase="failover_reassigned",
            )
            session.add(sess)
            await session.commit()
            return str(sess.id)

    from sqlalchemy import select
    sess_id = asyncio.run(_create_stuck_session())

    # Node claim job
    res = client.post("/api/v1/nodes/claim-job", json={"node_name": node_name, "region": "default"})
    assert res.status_code == 200
    data = res.json()
    assert data["has_job"] is True
    assert data["session"]["id"] == sess_id

    # Kiểm tra DB: phase phải là "claimed", KHÔNG còn là "failover_reassigned"
    async def _check_phase():
        async with session_scope() as session:
            row = await session.get(RecordingSession, uuid.UUID(sess_id))
            return row.phase, row.status, row.worker_id

    phase, status, worker = asyncio.run(_check_phase())
    assert status == "claimed"
    assert phase == "claimed"
    assert worker == node_name


def test_reap_stale_failover_pending():
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import select

    from apps.recorder_worker.main import reap_stale_failover_pending

    async def _setup_and_reap():
        async with session_scope() as session:
            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            t = Target(platform_id=plat.id, external_username=f"stale_{uuid.uuid4().hex[:6]}", status="active")
            session.add(t)
            await session.flush()

            # Session cũ > 150s
            old_time = datetime.now(UTC) - timedelta(seconds=150)
            sess = RecordingSession(
                target_id=t.id,
                status="pending",
                phase="failover_reassigned",
                created_at=old_time,
            )
            session.add(sess)
            await session.commit()
            sid = sess.id

        reaped = await reap_stale_failover_pending(max_age_seconds=120)
        assert reaped >= 1

        async with session_scope() as session:
            row = await session.get(RecordingSession, sid)
            return row.status, row.phase, row.error_message

    status, phase, err = asyncio.run(_setup_and_reap())
    assert status == "failed"
    assert phase == "failed"
    assert "failover timed out" in err


def test_finish_job_persists_and_backfills_zero_ffprobe_metadata():
    from sqlalchemy import select

    from packages.db.models import Platform, RecordingFile, RecordingSession, Target

    client = NodeAuthTestClient(app)
    node_name = f"edge-meta-{uuid.uuid4().hex[:6]}"
    client.post("/api/v1/nodes/register", json={"node_name": node_name, "region": "default"})

    async def _create_claimed_session_with_early_clip():
        async with session_scope() as session:
            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            target = Target(
                platform_id=plat.id,
                external_username=f"meta_{uuid.uuid4().hex[:6]}",
                status="active",
            )
            session.add(target)
            await session.flush()

            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id=node_name,
            )
            session.add(sess)
            await session.flush()

            # Simulate an early-paused clip finalized before finish-job arrived (metadata still None)
            early_clip = RecordingFile(
                session_id=sess.id,
                storage_key=f"{sess.id}/clip_early.m3u8",
                file_size_bytes=512_000,
                duration_seconds=40,
                format="hls",
                segment_count=2,
                state="active",
            )
            session.add(early_clip)
            await session.commit()
            return str(sess.id), early_clip.id

    sess_id, early_clip_id = asyncio.run(_create_claimed_session_with_early_clip())

    resp = client.post(
        "/api/v1/nodes/finish-job",
        json={
            "session_id": sess_id,
            "node_name": node_name,
            "status": "finished",
            "file_size_bytes": 2_048_000,
            "duration_seconds": 120,
            "resolution": " 1080x1920 ",
            "video_codec": "H264",
            "audio_codec": "AAC",
            "storage_key": f"{sess_id}/index.m3u8",
            "format": "hls",
            "segment_count": 6,
        },
    )
    assert resp.status_code == 200
    assert resp.json()["final_status"] == "finished"

    async def _fetch_files():
        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(RecordingFile).where(RecordingFile.session_id == uuid.UUID(sess_id))
                )
            ).scalars().all()
            return {
                r.storage_key: (r.resolution, r.video_codec, r.audio_codec)
                for r in rows
            }

    by_key = asyncio.run(_fetch_files())
    assert by_key[f"{sess_id}/index.m3u8"] == ("1080x1920", "h264", "aac")
    assert by_key[f"{sess_id}/clip_early.m3u8"] == ("1080x1920", "h264", "aac")
    assert early_clip_id is not None


def test_finish_job_sanitizes_invalid_metadata_without_failing_recording():
    from sqlalchemy import select

    from packages.db.models import Platform, RecordingFile, RecordingSession, Target

    client = NodeAuthTestClient(app)
    node_name = f"edge-san-{uuid.uuid4().hex[:6]}"
    client.post("/api/v1/nodes/register", json={"node_name": node_name, "region": "default"})

    async def _create_claimed_session():
        async with session_scope() as session:
            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            target = Target(
                platform_id=plat.id,
                external_username=f"san_{uuid.uuid4().hex[:6]}",
                status="active",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(
                target_id=target.id,
                status="recording",
                worker_id=node_name,
            )
            session.add(sess)
            await session.commit()
            return str(sess.id)

    sess_id = asyncio.run(_create_claimed_session())

    resp = client.post(
        "/api/v1/nodes/finish-job",
        json={
            "session_id": sess_id,
            "node_name": node_name,
            "status": "finished",
            "file_size_bytes": 1_024_000,
            "duration_seconds": 60,
            "resolution": "999999x1; DROP TABLE",
            "video_codec": "<script>alert(1)</script>",
            "audio_codec": "bad codec!",
            "storage_key": f"{sess_id}/index.m3u8",
            "format": "hls",
            "segment_count": 3,
        },
    )
    assert resp.status_code == 200
    assert resp.json()["final_status"] == "finished"

    async def _fetch_master():
        async with session_scope() as session:
            row = (
                await session.execute(
                    select(RecordingFile).where(
                        RecordingFile.session_id == uuid.UUID(sess_id),
                        RecordingFile.storage_key == f"{sess_id}/index.m3u8",
                    )
                )
            ).scalar_one()
            return row.resolution, row.video_codec, row.audio_codec

    assert asyncio.run(_fetch_master()) == (None, None, None)


def test_read_transmuxer_stream_meta_fallback(tmp_path):
    import json

    from apps.postprocess_worker.finalize import _read_transmuxer_stream_meta
    from apps.postprocess_worker.window_finalize import _read_local_scratch_stream_meta

    sid = uuid.uuid4()
    sdir = tmp_path / str(sid)
    sdir.mkdir()
    (sdir / "stream_meta.json").write_text(
        json.dumps({"resolution": "720x1280", "video_codec": "HEVC", "audio_codec": "aac"}),
        encoding="utf-8",
    )

    meta = _read_transmuxer_stream_meta(str(sdir))
    assert meta == {"resolution": "720x1280", "video_codec": "hevc", "audio_codec": "aac"}

    class _DummySettings:
        recorder_local_scratch_dir = str(tmp_path)

    win_meta = _read_local_scratch_stream_meta(sid, _DummySettings())
    assert win_meta == {"resolution": "720x1280", "video_codec": "hevc", "audio_codec": "aac"}


def test_recommended_claim_poll_interval_staggers_paas_behind_vps():
    client = NodeAuthTestClient(app)
    suffix = uuid.uuid4().hex[:6]

    # 1) Regular VPS/SSH node always receives 1.5s priority polling
    vps_name = f"edge-vps-{suffix}"
    reg_vps = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": vps_name,
            "hostname": f"vps-{suffix}.example.com",
            "region": "sg",
            "max_slots": 10,
            "version": "2.0.0-rust",
        },
    )
    assert reg_vps.status_code == 200
    assert reg_vps.json()["claim_poll_interval_seconds"] == 1.5

    hb_vps = client.post(
        "/api/v1/nodes/heartbeat",
        json={
            "node_name": vps_name,
            "cpu_usage_pct": 1.0,
            "memory_usage_pct": 5.0,
            "disk_free_gb": 50.0,
            "active_slots": 0,
        },
    )
    assert hb_vps.status_code == 200
    assert hb_vps.json()["claim_poll_interval_seconds"] == 1.5

    # 2) Two PaaS nodes (by name / Northflank hostname) stagger strictly behind VPS (+3s step)
    nf1_name = f"edge-nf-{suffix}-a"
    nf2_name = f"edge-paas-{suffix}-b"
    reg_nf1 = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": nf1_name,
            "hostname": f"northflank-node-{suffix}-1",
            "region": "default",
            "max_slots": 6,
            "version": "2.0.0-rust",
        },
    )
    reg_nf2 = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": nf2_name,
            "hostname": f"northflank-node-{suffix}-2",
            "region": "default",
            "max_slots": 6,
            "version": "2.0.0-rust",
        },
    )
    assert reg_nf1.status_code == 200
    assert reg_nf2.status_code == 200
    poll_1 = reg_nf1.json()["claim_poll_interval_seconds"]
    poll_2 = reg_nf2.json()["claim_poll_interval_seconds"]
    assert poll_1 >= 12.0
    assert poll_2 == min(30.0, poll_1 + 3.0)

    hb_nf2 = client.post(
        "/api/v1/nodes/heartbeat",
        json={
            "node_name": nf2_name,
            "cpu_usage_pct": 2.0,
            "memory_usage_pct": 10.0,
            "disk_free_gb": 4.5,
            "active_slots": 0,
        },
    )
    assert hb_nf2.status_code == 200
    assert hb_nf2.json()["claim_poll_interval_seconds"] == poll_2

    # 3) Metered Smol Machines nodes (by edge-smol-* name OR Smol microVM hostname)
    #    stagger strictly behind free PaaS (32s, 34s, ..., cap 36s < 45s Main VPS grace).
    smol1_name = f"edge-smol-{suffix}-a"
    smol2_name = f"edge-zlegacy-{suffix}"
    smol2_host = f"machine-{uuid.uuid4().hex}"
    reg_smol1 = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": smol1_name,
            "hostname": f"machine-{uuid.uuid4().hex}",
            "region": "us",
            "max_slots": 8,
            "version": "2.0.0-rust",
        },
    )
    reg_smol2 = client.post(
        "/api/v1/nodes/register",
        json={
            "node_name": smol2_name,
            "hostname": smol2_host,
            "region": "us",
            "max_slots": 8,
            "version": "2.0.0-rust",
        },
    )
    assert reg_smol1.status_code == 200
    assert reg_smol2.status_code == 200
    smol_poll_1 = reg_smol1.json()["claim_poll_interval_seconds"]
    smol_poll_2 = reg_smol2.json()["claim_poll_interval_seconds"]
    assert 32.0 <= smol_poll_1 <= 36.0
    assert smol_poll_2 == min(36.0, smol_poll_1 + 2.0)
    assert smol_poll_1 > poll_2

    hb_smol2 = client.post(
        "/api/v1/nodes/heartbeat",
        json={
            "node_name": smol2_name,
            "cpu_usage_pct": 0.5,
            "memory_usage_pct": 6.0,
            "disk_free_gb": 19.4,
            "active_slots": 0,
        },
    )
    assert hb_smol2.status_code == 200
    assert hb_smol2.json()["claim_poll_interval_seconds"] == smol_poll_2



"""Regression tests for Gói 1 (pre-launch hardening & payload redaction) and
Gói 2 (Admin read-only user workspace inspector + audit logging + RBAC).
"""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.sse_broadcaster import SharedPollSnapshot, SSEBroadcaster
from packages.core.settings import get_settings
from packages.db.models import (
    AuditLog,
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope


@pytest.fixture(autouse=True)
def _setup_schema():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        await ensure_schema_compatibility()
        async with session_scope() as db:
            if not (
                await db.execute(select(Platform.id).where(Platform.code == "tiktok"))
            ).scalar_one_or_none():
                db.add(
                    Platform(
                        code="tiktok",
                        display_name="TikTok",
                        adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                        is_enabled=True,
                    )
                )

    asyncio.run(setup())


def _seed_user_with_channel_and_recording(
    *,
    role: str = "member",
    status: str = "active",
    file_size: int = 10_485_760,
    duration: int = 180,
):
    key = generate_api_key()
    tag = uuid.uuid4().hex[:8]

    async def _seed():
        async with session_scope() as db:
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            user = User(
                email=f"{role}_{tag}@example.com",
                name=f"User {tag}",
                role=role,
                api_key_hash=hash_api_key(key),
                auth_subject=f"google|sub-{tag}",
                plan_tier="free",
            )
            target = Target(
                external_username=f"creator_{tag}",
                display_name=f"Creator {tag}",
                platform_id=platform.id,
                status="active",
                is_live=False,
            )
            db.add_all([user, target])
            await db.flush()
            ut = UserTarget(
                user_id=user.id,
                target_id=target.id,
                status=status,
                quality_pref="720p",
                check_interval_seconds=90,
            )
            sess = RecordingSession(
                target_id=target.id,
                status="failed",
                room_external_id=f"room-secret-{tag}",
                title=f"Live Session {tag}",
                worker_id="edge-node-secret-01",
                heartbeat_at=datetime.now(timezone.utc),
                error_message="ffmpeg exited 1: rtmp://internal.node:1935/live timeout",
            )
            db.add_all([ut, sess])
            await db.flush()
            rec = RecordingFile(
                session_id=sess.id,
                owner_user_id=user.id,
                storage_key=f"recordings/{tag}/index.m3u8",
                thumbnail_key=f"recordings/{tag}/thumb.jpg",
                file_size_bytes=file_size,
                duration_seconds=duration,
                format="hls",
                state="ready",
                delete_error="s3://internal-bucket/err: AccessDenied",
            )
            db.add(rec)
            await db.flush()
            db.add(UserRecording(user_id=user.id, recording_file_id=rec.id))
            await db.flush()
            return user.id, user.email, target.id, sess.id, rec.id

    user_id, email, target_id, session_id, recording_id = asyncio.run(_seed())
    return {
        "key": key,
        "user_id": user_id,
        "email": email,
        "target_id": target_id,
        "session_id": session_id,
        "recording_id": recording_id,
    }


def test_goi1_member_payload_redaction_and_admin_full_visibility():
    member = _seed_user_with_channel_and_recording(role="member")
    admin_key = generate_api_key()

    async def seed_admin():
        async with session_scope() as db:
            db.add(
                User(
                    email=f"owner_{uuid.uuid4().hex[:8]}@example.com",
                    role="owner",
                    api_key_hash=hash_api_key(admin_key),
                )
            )

    asyncio.run(seed_admin())
    client = TestClient(app)

    member_headers = {"Authorization": f"Bearer {member['key']}"}
    admin_headers = {"Authorization": f"Bearer {admin_key}"}

    # 1) /api/v1/targets/{id}/sessions scrubs internal fields for regular member
    res_m = client.get(f"/api/v1/targets/{member['target_id']}/sessions", headers=member_headers)
    assert res_m.status_code == 200
    s_m = res_m.json()[0]
    assert s_m["room_external_id"] is None
    assert s_m["worker_id"] is None
    assert s_m["heartbeat_at"] is None
    assert s_m["error_message"] is None

    # Admin still sees full internal telemetry
    res_a = client.get(f"/api/v1/targets/{member['target_id']}/sessions", headers=admin_headers)
    assert res_a.status_code == 200
    s_a = res_a.json()[0]
    assert s_a["room_external_id"] is not None
    assert s_a["worker_id"] == "edge-node-secret-01"
    assert s_a["heartbeat_at"] is not None
    assert "ffmpeg" in (s_a["error_message"] or "")

    # 2) /api/v1/sessions/{id} scrubs internal fields for regular member
    res_sd_m = client.get(f"/api/v1/sessions/{member['session_id']}", headers=member_headers)
    assert res_sd_m.status_code == 200
    assert res_sd_m.json()["worker_id"] is None
    assert res_sd_m.json()["error_message"] is None

    # 3) /api/v1/recordings & /api/v1/recordings/{id} scrub storage_key/thumbnail_key/delete_error
    # while preserving presigned thumbnail_url for the frontend card player.
    res_rec_m = client.get(f"/api/v1/recordings/{member['recording_id']}", headers=member_headers)
    assert res_rec_m.status_code == 200
    rec_m = res_rec_m.json()
    assert rec_m["storage_key"] == ""
    assert rec_m["thumbnail_key"] is None
    assert rec_m["delete_error"] == "Deletion failed"
    assert rec_m["thumbnail_url"] is not None and rec_m["thumbnail_url"] != ""

    res_rec_list_m = client.get("/api/v1/recordings", headers=member_headers)
    assert res_rec_list_m.status_code == 200
    assert len(res_rec_list_m.json()) >= 1
    assert all(r["storage_key"] == "" and r["thumbnail_key"] is None for r in res_rec_list_m.json())

    # Admin still sees storage_key, thumbnail_key, and raw delete_error
    res_rec_a = client.get(f"/api/v1/recordings/{member['recording_id']}", headers=admin_headers)
    assert res_rec_a.status_code == 200
    rec_a = res_rec_a.json()
    assert rec_a["storage_key"].endswith("/index.m3u8")
    assert rec_a["thumbnail_key"].endswith("/thumb.jpg")
    assert "s3://" in (rec_a["delete_error"] or "")


def test_goi1_member_hardened_endpoints_and_billing_plans(monkeypatch):
    member = _seed_user_with_channel_and_recording(role="member")
    client = TestClient(app)
    member_headers = {"Authorization": f"Bearer {member['key']}"}

    # Configure beta billing mode + sandbox + VietQR to verify none leak publicly or to non-beta members
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_mode", "beta")
    monkeypatch.setattr(settings, "billing_beta_emails", "vip@example.com")
    monkeypatch.setattr(settings, "polar_sandbox", True)
    monkeypatch.setattr(settings, "polar_access_token", "polar_tok_dummy")
    monkeypatch.setattr(settings, "polar_product_pro_monthly", "prod_pro")
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "prod_studio")
    monkeypatch.setattr(settings, "billing_bank_bin", "970422")
    monkeypatch.setattr(settings, "billing_bank_name", "MBBank")
    monkeypatch.setattr(settings, "billing_bank_account", "0123456789")
    monkeypatch.setattr(settings, "billing_bank_account_name", "INTERNAL")

    # 1) /api/v1/users/me masks internal fields and never reveals "beta" mode to non-admin
    me_res = client.get("/api/v1/users/me", headers=member_headers)
    assert me_res.status_code == 200
    me = me_res.json()
    assert me["is_admin"] is False
    assert me["is_env_admin"] is False
    assert me["auth_subject"] is None
    assert me["billing_mode"] == "hidden"

    # 2) Public /api/v1/billing/plans hides sandbox, bank details, and "beta" mode
    plans_res = client.get("/api/v1/billing/plans")
    assert plans_res.status_code == 200
    plans = plans_res.json()
    assert plans["billing_mode"] == "hidden"
    assert plans["polar_configured"] is False
    assert plans["polar_sandbox"] is False
    assert plans["vietqr_configured"] is False
    assert plans["bank_name"] is None
    assert plans["bank_account_masked"] is None
    assert plans["supported_providers"] == []

    # 3) Unused BYOS S3 & Organizations endpoints return 403 for regular member
    assert client.get("/api/v1/users/me/storage/s3", headers=member_headers).status_code == 403
    assert client.post("/api/v1/users/me/storage/s3/test", headers=member_headers).status_code == 403
    assert client.get("/api/v1/organizations", headers=member_headers).status_code == 403
    assert (
        client.post("/api/v1/organizations", json={"name": "Probe Org"}, headers=member_headers).status_code
        == 403
    )

    # 4) Admin-inspect query params & workspace endpoint return 403 for regular member
    assert (
        client.get(f"/api/v1/targets?user_id={member['user_id']}", headers=member_headers).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/targets/{member['target_id']}?user_id={member['user_id']}",
            headers=member_headers,
        ).status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/recordings?user_id={member['user_id']}", headers=member_headers).status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/users/{member['user_id']}/workspace", headers=member_headers).status_code
        == 403
    )


def test_goi1_quota_error_uses_channel_copy_and_falls_back_from_vi():
    member_key = generate_api_key()
    tag = uuid.uuid4().hex[:8]

    async def seed():
        async with session_scope() as db:
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            user = User(
                email=f"quota_{tag}@example.com",
                role="member",
                plan_tier="free",
                max_targets_override=1,
                api_key_hash=hash_api_key(member_key),
            )
            t1 = Target(
                external_username=f"first_{tag}",
                platform_id=platform.id,
                status="active",
            )
            db.add_all([user, t1])
            await db.flush()
            db.add(UserTarget(user_id=user.id, target_id=t1.id, status="active"))

    asyncio.run(seed())
    client = TestClient(app)

    res_vi = client.post(
        "/api/v1/targets",
        json={"platform": "tiktok", "username": f"second_{tag}"},
        headers={"Authorization": f"Bearer {member_key}", "Accept-Language": "vi"},
    )
    assert res_vi.status_code == 400
    detail = res_vi.json()["detail"].lower()
    assert "channel" in detail
    assert "kênh" not in detail
    assert "target" not in detail


@pytest.mark.asyncio
async def test_goi1_sse_broadcaster_scrubs_internal_errors_for_non_admin():
    broadcaster = SSEBroadcaster()
    member_uid = uuid.uuid4()
    admin_uid = uuid.uuid4()
    target_id = uuid.uuid4()
    session_id = uuid.uuid4()

    # Seed initial state with session in "recording"
    snap_recording = SharedPollSnapshot(
        admin_user_ids={admin_uid},
        privileged_user_ids={admin_uid},
        found_user_ids={member_uid, admin_uid},
        suspended_user_ids=set(),
        user_targets={member_uid: {target_id}, admin_uid: {target_id}},
        user_active_targets={member_uid: {target_id}, admin_uid: {target_id}},
        all_sessions=[
            (session_id, "recording", target_id, None, None, None, 0, 0, 0, 0, None)
        ],
        live_targets={target_id},
        deleting_files=[],
        deleting_watchers={},
    )
    await broadcaster._process_user(member_uid, set(), shared=snap_recording, scope="mine")
    await broadcaster._process_user(admin_uid, set(), shared=snap_recording, scope="mine")

    # Transition session to "failed" with raw internal FFmpeg error
    snap_failed = SharedPollSnapshot(
        admin_user_ids={admin_uid},
        privileged_user_ids={admin_uid},
        found_user_ids={member_uid, admin_uid},
        suspended_user_ids=set(),
        user_targets={member_uid: {target_id}, admin_uid: {target_id}},
        user_active_targets={member_uid: {target_id}, admin_uid: {target_id}},
        all_sessions=[
            (
                session_id,
                "failed",
                target_id,
                None,
                "ffmpeg crash: segfault on /tmp/worker-12",
                None,
                0,
                0,
                0,
                0,
                None,
            )
        ],
        live_targets=set(),
        deleting_files=[],
        deleting_watchers={},
    )
    _, member_events = await broadcaster._process_user(
        member_uid, set(), shared=snap_failed, scope="mine"
    )
    _, admin_events = await broadcaster._process_user(
        admin_uid, set(), shared=snap_failed, scope="mine"
    )

    member_failed = [
        json.loads(frame.removeprefix("data: ").strip())
        for ev_type, frame in member_events
        if ev_type == "session.failed"
    ]
    admin_failed = [
        json.loads(frame.removeprefix("data: ").strip())
        for ev_type, frame in admin_events
        if ev_type == "session.failed"
    ]
    assert len(member_failed) == 1
    assert len(admin_failed) == 1
    assert member_failed[0]["error"] == ""
    assert "ffmpeg" in admin_failed[0]["error"]


def test_goi2_admin_inspects_user_workspace_targets_recordings_and_audit_log():
    member = _seed_user_with_channel_and_recording(
        role="member",
        status="paused",
        file_size=12_345_678,
        duration=245,
    )
    owner_user = _seed_user_with_channel_and_recording(role="owner")
    admin_key = generate_api_key()
    owner_key = owner_user["key"]

    async def seed_non_owner_admin():
        async with session_scope() as db:
            admin = User(
                email=f"admin_{uuid.uuid4().hex[:8]}@example.com",
                role="admin",
                api_key_hash=hash_api_key(admin_key),
            )
            db.add(admin)
            await db.flush()
            return admin.id

    admin_id = asyncio.run(seed_non_owner_admin())
    client = TestClient(app)
    admin_headers = {"Authorization": f"Bearer {admin_key}"}
    owner_headers = {"Authorization": f"Bearer {owner_key}"}

    # 1) Admin inspects member workspace -> receives full stats and records AuditLog
    ws_res = client.get(f"/api/v1/users/{member['user_id']}/workspace", headers=admin_headers)
    assert ws_res.status_code == 200
    ws = ws_res.json()
    assert ws["user"]["id"] == str(member["user_id"])
    assert ws["user"]["targets_count"] == 1
    assert ws["user"]["recordings_count"] == 1
    assert ws["paused_targets_count"] == 1
    assert ws["active_targets_count"] == 0
    assert ws["live_targets_count"] == 0
    assert ws["total_recording_bytes"] == 12_345_678
    assert ws["total_recording_seconds"] == 245

    async def check_audit():
        async with session_scope() as db:
            row = (
                await db.execute(
                    select(AuditLog)
                    .where(
                        AuditLog.user_id == admin_id,
                        AuditLog.action == "admin.inspect_user_workspace",
                        AuditLog.resource_id == str(member["user_id"]),
                    )
                    .order_by(AuditLog.created_at.desc())
                )
            ).scalars().first()
            return row

    audit_entry = asyncio.run(check_audit())
    assert audit_entry is not None
    assert audit_entry.resource_type == "user"

    # 2) Admin lists member's exact targets & target detail reflecting member's paused status
    t_list = client.get(f"/api/v1/targets?user_id={member['user_id']}", headers=admin_headers)
    assert t_list.status_code == 200
    targets_payload = t_list.json()
    assert len(targets_payload) == 1
    assert targets_payload[0]["id"] == str(member["target_id"])
    assert targets_payload[0]["status"] == "paused"
    assert targets_payload[0]["quality_pref"] == "720p"

    t_detail = client.get(
        f"/api/v1/targets/{member['target_id']}?user_id={member['user_id']}",
        headers=admin_headers,
    )
    assert t_detail.status_code == 200
    assert t_detail.json()["status"] == "paused"
    assert t_detail.json()["check_interval_seconds"] == 90

    # 3) Admin lists member's recordings, inspects detail, and gets playback URL
    r_list = client.get(f"/api/v1/recordings?user_id={member['user_id']}", headers=admin_headers)
    assert r_list.status_code == 200
    assert len(r_list.json()) == 1
    assert r_list.json()[0]["id"] == str(member["recording_id"])

    r_detail = client.get(f"/api/v1/recordings/{member['recording_id']}", headers=admin_headers)
    assert r_detail.status_code == 200
    assert r_detail.json()["id"] == str(member["recording_id"])

    r_play = client.get(f"/api/v1/recordings/{member['recording_id']}/playback", headers=admin_headers)
    assert r_play.status_code == 200
    assert r_play.json()["url"]

    # Admin can also read session detail via scope=all for member's recording
    s_detail = client.get(
        f"/api/v1/sessions/{member['session_id']}?scope=all", headers=admin_headers
    )
    assert s_detail.status_code == 200
    assert s_detail.json()["id"] == str(member["session_id"])

    # 4) RBAC boundary: non-owner admin CANNOT inspect another owner account's workspace,
    # targets, recordings, or exclusive recording playback, and CANNOT delete member recording via inspect.
    assert (
        client.get(f"/api/v1/users/{owner_user['user_id']}/workspace", headers=admin_headers).status_code
        == 403
    )
    assert (
        client.get(f"/api/v1/targets?user_id={owner_user['user_id']}", headers=admin_headers).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/targets/{owner_user['target_id']}?user_id={owner_user['user_id']}",
            headers=admin_headers,
        ).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/recordings?user_id={owner_user['user_id']}", headers=admin_headers
        ).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/recordings/{owner_user['recording_id']}/playback", headers=admin_headers
        ).status_code
        == 404
    )
    # Non-owner admin cannot delete member's recording (delete_recording keeps allow_admin_inspect=False)
    assert (
        client.delete(f"/api/v1/recordings/{member['recording_id']}", headers=admin_headers).status_code
        == 404
    )

    # Owner CAN inspect member's workspace and playback
    assert (
        client.get(f"/api/v1/users/{member['user_id']}/workspace", headers=owner_headers).status_code
        == 200
    )
    assert (
        client.get(
            f"/api/v1/recordings/{member['recording_id']}/playback", headers=owner_headers
        ).status_code
        == 200
    )

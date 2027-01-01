"""Overview scope=all for owner/admin must cover every data source consistently.

Owner gets platform-wide overview counters, storage, targets, sessions,
recordings, and SSE stream with scope=all. Regular admin (role="admin", not
in ADMIN_EMAILS) gets the same minus owner-exclusive targets/sessions/
recordings (only watched by owner-privileged users). Default scope=mine
remains isolated to the caller.
"""
from __future__ import annotations

import asyncio
import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.sse_broadcaster import SharedPollSnapshot, slice_snapshot_for_user
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, session_scope


@pytest.fixture(autouse=True)
def _prepare_schema_and_platform():
    async def setup():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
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


def _seed_overview_scope_fixture():
    tag = uuid.uuid4().hex[:8]
    keys = {
        "admin": generate_api_key(),
        "owner": generate_api_key(),
        "member": generate_api_key(),
    }

    async def seed():
        async with session_scope() as db:
            platform = (
                await db.execute(select(Platform).where(Platform.code == "tiktok"))
            ).scalar_one()
            admin = User(
                email=f"scope_admin_{tag}@example.com",
                role="admin",
                api_key_hash=hash_api_key(keys["admin"]),
            )
            owner = User(
                email=f"scope_owner_{tag}@example.com",
                role="owner",
                api_key_hash=hash_api_key(keys["owner"]),
            )
            member = User(
                email=f"scope_member_{tag}@example.com",
                role="member",
                api_key_hash=hash_api_key(keys["member"]),
            )
            db.add_all([admin, owner, member])
            await db.flush()

            def add_user_channel(user: User, label: str):
                target = Target(
                    external_username=f"scope_{label}_{tag}",
                    display_name=f"Scope {label} {tag}",
                    platform_id=platform.id,
                    status="active",
                    is_live=False,
                )
                db.add(target)
                return target

            member_target = add_user_channel(member, "member")
            owner_target = add_user_channel(owner, "owner")
            await db.flush()
            db.add_all(
                [
                    UserTarget(user_id=member.id, target_id=member_target.id, status="active"),
                    UserTarget(user_id=owner.id, target_id=owner_target.id, status="active"),
                ]
            )

            member_session = RecordingSession(target_id=member_target.id, status="recording")
            owner_session = RecordingSession(target_id=owner_target.id, status="recording")
            db.add_all([member_session, owner_session])
            await db.flush()

            def add_recording(
                session: RecordingSession,
                user: User,
                size: int,
                key_suffix: str = "index.m3u8",
            ):
                rec = RecordingFile(
                    session_id=session.id,
                    owner_user_id=user.id,
                    storage_key=f"recordings/{tag}/{session.id}/{key_suffix}",
                    file_size_bytes=size,
                    duration_seconds=60,
                    created_at=datetime.now(timezone.utc),
                    state="active",
                    format="hls",
                )
                db.add(rec)
                return rec

            member_rec = add_recording(member_session, member, 4096)
            owner_rec = add_recording(owner_session, owner, 8192)
            # Legacy owner-owned row without any UserRecording link (second guard branch).
            owner_legacy_rec = add_recording(
                owner_session, owner, 2048, key_suffix="legacy-index.m3u8"
            )
            await db.flush()
            db.add_all(
                [
                    UserRecording(user_id=member.id, recording_file_id=member_rec.id),
                    UserRecording(user_id=owner.id, recording_file_id=owner_rec.id),
                ]
            )
            await db.flush()
            return {
                "admin_id": str(admin.id),
                "owner_id": str(owner.id),
                "member_id": str(member.id),
                "member_target_id": str(member_target.id),
                "owner_target_id": str(owner_target.id),
                "member_session_id": str(member_session.id),
                "owner_session_id": str(owner_session.id),
                "member_recording_id": str(member_rec.id),
                "owner_recording_id": str(owner_rec.id),
                "owner_legacy_recording_id": str(owner_legacy_rec.id),
            }

    ids = asyncio.run(seed())
    return keys, ids


def test_owner_and_admin_overview_scope_all_is_platform_wide_but_mine_stays_isolated():
    keys, ids = _seed_overview_scope_fixture()
    client = TestClient(app)

    for role in ("owner", "admin"):
        headers = {"Authorization": f"Bearer {keys[role]}"}

        # Overview snapshot: scope=all includes member/owner channels; default mine does not.
        mine_snap = client.get("/api/v1/overview/snapshot", headers=headers)
        all_snap = client.get("/api/v1/overview/snapshot?scope=all", headers=headers)
        assert mine_snap.status_code == 200
        assert all_snap.status_code == 200
        assert all_snap.json()["live_count"] > mine_snap.json()["live_count"]
        assert all_snap.json()["recording_count"] > mine_snap.json()["recording_count"]

        # Targets: scope=all sees every active channel; default mine hides member private channel.
        mine_targets = client.get("/api/v1/targets", headers=headers)
        all_targets = client.get("/api/v1/targets?scope=all", headers=headers)
        assert mine_targets.status_code == 200
        assert all_targets.status_code == 200
        all_target_ids = {t["id"] for t in all_targets.json()}
        mine_target_ids = {t["id"] for t in mine_targets.json()}
        assert ids["member_target_id"] in all_target_ids
        if role == "owner":
            assert ids["owner_target_id"] in all_target_ids
        else:
            # Owner-exclusive target metadata is hidden from regular admin.
            assert ids["owner_target_id"] not in all_target_ids
        assert ids["member_target_id"] not in mine_target_ids

        # Sessions: scope=all sees the member's recording session; default mine stays isolated.
        mine_sess = client.get(
            f"/api/v1/sessions?ids={ids['member_session_id']}", headers=headers
        )
        all_sess = client.get(
            f"/api/v1/sessions?ids={ids['member_session_id']}&scope=all", headers=headers
        )
        assert mine_sess.status_code == 200
        assert all_sess.status_code == 200
        assert mine_sess.json() == []
        assert [s["id"] for s in all_sess.json()] == [ids["member_session_id"]]

        # Session detail: explicit scope=all works; default remains 404 for member's session.
        detail_mine = client.get(
            f"/api/v1/sessions/{ids['member_session_id']}", headers=headers
        )
        detail_all = client.get(
            f"/api/v1/sessions/{ids['member_session_id']}?scope=all", headers=headers
        )
        assert detail_mine.status_code == 404
        assert detail_all.status_code == 200

        # Recordings: scope=all lists member + owner recordings; default mine hides member's.
        mine_recs = client.get(
            f"/api/v1/recordings?target_id={ids['member_target_id']}", headers=headers
        )
        all_recs = client.get(
            f"/api/v1/recordings?target_id={ids['member_target_id']}&scope=all", headers=headers
        )
        assert mine_recs.status_code == 200
        assert all_recs.status_code == 200
        assert ids["member_recording_id"] not in [r["id"] for r in mine_recs.json()]
        assert ids["member_recording_id"] in [r["id"] for r in all_recs.json()]

        # Platform-wide recordings list: owner sees all rows; regular admin
        # never receives owner-exclusive metadata (mirrors detail/playback 404).
        all_list_ids = {
            r["id"] for r in client.get("/api/v1/recordings?scope=all", headers=headers).json()
        }
        assert ids["member_recording_id"] in all_list_ids
        if role == "owner":
            assert ids["owner_recording_id"] in all_list_ids
            assert ids["owner_legacy_recording_id"] in all_list_ids
        else:
            assert ids["owner_recording_id"] not in all_list_ids
            assert ids["owner_legacy_recording_id"] not in all_list_ids

        # Storage totals: scope=all aggregates every tenant's real archive bytes.
        mine_storage = client.get("/api/v1/overview/storage", headers=headers)
        all_storage = client.get("/api/v1/overview/storage?scope=all", headers=headers)
        assert mine_storage.status_code == 200
        assert all_storage.status_code == 200
        assert all_storage.json()["storage_count"] > mine_storage.json()["storage_count"]
        assert all_storage.json()["storage_bytes"] >= mine_storage.json()["storage_bytes"] + 4096

        # SSE ticket: explicit scope=all is granted only to owner/admin.
        mine_ticket = client.get("/api/v1/events/ticket", headers=headers).json()
        all_ticket = client.get("/api/v1/events/ticket?scope=all", headers=headers).json()
        assert "scope=all" not in mine_ticket["url"]
        assert "scope=all" in all_ticket["url"]

    # Regular member asking for scope=all is downgraded to mine everywhere.
    member_headers = {"Authorization": f"Bearer {keys['member']}"}
    member_targets = client.get("/api/v1/targets?scope=all", headers=member_headers)
    assert member_targets.status_code == 200
    member_target_ids = {t["id"] for t in member_targets.json()}
    assert ids["member_target_id"] in member_target_ids
    assert ids["owner_target_id"] not in member_target_ids

    member_recs = client.get(
        f"/api/v1/recordings?target_id={ids['owner_target_id']}&scope=all",
        headers=member_headers,
    )
    assert member_recs.status_code == 200
    assert member_recs.json() == []

    member_ticket = client.get(
        "/api/v1/events/ticket?scope=all", headers=member_headers
    ).json()
    assert "scope=all" not in member_ticket["url"]

    # Owner-exclusive RBAC boundary stays enforced for regular (non-owner) admin.
    admin_headers = {"Authorization": f"Bearer {keys['admin']}"}
    assert (
        client.get(
            f"/api/v1/targets?user_id={ids['owner_id']}", headers=admin_headers
        ).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/recordings?user_id={ids['owner_id']}", headers=admin_headers
        ).status_code
        == 403
    )
    assert (
        client.get(
            f"/api/v1/recordings/{ids['owner_recording_id']}/playback",
            headers=admin_headers,
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/v1/recordings/{ids['owner_recording_id']}",
            headers=admin_headers,
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/v1/recordings/{ids['owner_legacy_recording_id']}",
            headers=admin_headers,
        ).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/v1/users/{ids['owner_id']}/workspace", headers=admin_headers
        ).status_code
        == 403
    )


@pytest.mark.asyncio
async def test_sse_snapshot_slice_scope_all_honors_admin_user_ids():
    admin_id = uuid.uuid4()
    member_id = uuid.uuid4()
    target_id = uuid.uuid4()
    session_id = uuid.uuid4()
    recording_id = uuid.uuid4()
    shared = SharedPollSnapshot(
        admin_user_ids={admin_id},
        privileged_user_ids=set(),
        found_user_ids={admin_id, member_id},
        suspended_user_ids=set(),
        user_targets={admin_id: set(), member_id: {target_id}},
        user_active_targets={admin_id: set(), member_id: {target_id}},
        all_sessions=[
            (session_id, "recording", target_id, None, None, None, 0, 0, 0, 0, None)
        ],
        live_targets={target_id},
        deleting_files=[(recording_id, 1, 2, "deleting", None, target_id, member_id)],
        deleting_watchers={},
    )

    rows, live, deleting = slice_snapshot_for_user(shared, admin_id, scope="all")
    assert [row[0] for row in rows] == [session_id]
    assert live == {target_id}
    assert [row[0] for row in deleting] == [recording_id]

    # Default scope=mine remains isolated from the member's private session/target.
    mine_rows, mine_live, mine_deleting = slice_snapshot_for_user(
        shared, admin_id, scope="mine"
    )
    assert mine_rows == [] and mine_live == set() and mine_deleting == []

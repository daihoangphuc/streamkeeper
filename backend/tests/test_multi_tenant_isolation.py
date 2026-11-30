"""Test suite cho True Multi-Tenant Isolation:
1. Target independence (User A pause khong anh huong User B).
2. Recording reference-counting delete (User A xoa chi mat o A, B van giu va file chua bi xoa tren storage).
3. Quota check (Gioi han so target per user).
"""
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException, Response

from apps.api.routers.recordings import delete_recording, list_recordings
from apps.api.routers.targets import (
    create_target,
    list_targets,
    stop_target_recording,
)
from apps.api.schemas import TargetCreate
from packages.core.settings import get_settings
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


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.fixture(autouse=True)
async def setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    from packages.db.session import ensure_schema_compatibility
    await ensure_schema_compatibility()


@pytest.mark.asyncio
async def test_multi_tenant_target_pause_independence():
    """User A pause hoac stop target khong anh huong den User B cung follow target do."""
    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        user_a = User(email=f"user_a_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        user_b = User(email=f"user_b_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        session.add_all([plat, user_a, user_b])
        await session.flush()
        plat_code = plat.code
        uid_a = user_a.id
        uid_b = user_b.id

    req = DummyRequest()
    channel_name = f"creator_{uuid4().hex[:6]}"

    # User A create target
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        res_a = await create_target(TargetCreate(platform=plat_code, username=channel_name), req, session, ua)
        target_id = res_a.id

    # User B create cung target do
    async with session_scope() as session:
        ub = await session.get(User, uid_b)
        res_b = await create_target(TargetCreate(platform=plat_code, username=channel_name), req, session, ub)
        assert res_b.id == target_id

    # Kiem tra ca 2 deu thay target active
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        ub = await session.get(User, uid_b)
        list_a = await list_targets(req, session, ua)
        list_b = await list_targets(req, session, ub)
        assert list_a[0].status == "active"
        assert list_b[0].status == "active"

    # User A STOP target
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        await stop_target_recording(target_id, req, session, ua)

    # Kiem tra: User A thay paused, nhung User B van thay ACTIVE!
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        ub = await session.get(User, uid_b)
        list_a = await list_targets(req, session, ua)
        list_b = await list_targets(req, session, ub)
        assert list_a[0].status == "paused"
        assert list_b[0].status == "active"

        # Row Target chung van phai la active vi User B van dang active
        tgt = await session.get(Target, target_id)
        assert tgt.status == "active"

    # User B cung STOP target
    async with session_scope() as session:
        ub = await session.get(User, uid_b)
        await stop_target_recording(target_id, req, session, ub)

    # Bay gio ca 2 deu paused -> Target chung moi tro thanh paused
    async with session_scope() as session:
        tgt = await session.get(Target, target_id)
        assert tgt.status == "paused"


@pytest.mark.asyncio
async def test_multi_tenant_recording_delete_refcount():
    """User A delete recording chi xoa khoi giao dien cua User A, User B van thay va storage chua bi xoa."""
    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        user_a = User(email=f"user_a_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        user_b = User(email=f"user_b_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        session.add_all([plat, user_a, user_b])
        await session.flush()

        target = Target(platform_id=plat.id, external_username=f"creator_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        session.add(UserTarget(user_id=user_a.id, target_id=target.id, status="active"))
        session.add(UserTarget(user_id=user_b.id, target_id=target.id, status="active"))

        rec_sess = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_sess)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_sess.id,
            storage_key=f"recordings/{uuid4().hex}/video.mp4",
            file_size_bytes=1024 * 1024,
            duration_seconds=60,
            state="active",
        )
        session.add(rec_file)
        await session.flush()

        # Link cho ca User A va User B
        session.add(UserRecording(user_id=user_a.id, recording_file_id=rec_file.id))
        session.add(UserRecording(user_id=user_b.id, recording_file_id=rec_file.id))

        uid_a = user_a.id
        uid_b = user_b.id
        file_id = rec_file.id

    req = DummyRequest()

    # Ca A va B deu xem duoc recording
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        ub = await session.get(User, uid_b)
        recs_a = await list_recordings(req, Response(), session=session, user=ua)
        recs_b = await list_recordings(req, Response(), session=session, user=ub)
        assert any(r.id == file_id for r in recs_a)
        assert any(r.id == file_id for r in recs_b)

    # User A delete recording
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        res = await delete_recording(file_id, req, session, ua)
        assert res["detail"] == "deletion_accepted"

    # Kiem tra:
    # 1. User A khong con thay
    # 2. User B van thay
    # 3. RecordingFile.state van la "active", CHUA bi doi thanh "deleting"!
    async with session_scope() as session:
        ua = await session.get(User, uid_a)
        ub = await session.get(User, uid_b)
        recs_a = await list_recordings(req, Response(), session=session, user=ua)
        recs_b = await list_recordings(req, Response(), session=session, user=ub)
        assert not any(r.id == file_id for r in recs_a)
        assert any(r.id == file_id for r in recs_b)

        rf = await session.get(RecordingFile, file_id)
        assert rf.state == "active"

    # User B delete recording
    async with session_scope() as session:
        ub = await session.get(User, uid_b)
        res = await delete_recording(file_id, req, session, ub)
        assert res["detail"] == "deletion_accepted"

    # Bay gio khong con user nao giu -> RecordingFile.state phai la "deleting"
    async with session_scope() as session:
        rf = await session.get(RecordingFile, file_id)
        assert rf.state == "deleting"


@pytest.mark.asyncio
async def test_target_quota_per_user():
    """Vuot qua quota max_targets_per_user se nem HTTP 400."""
    settings = get_settings()
    settings.max_targets_per_user = 2

    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        session.add_all([plat, user])
        await session.flush()
        plat_code = plat.code
        uid = user.id

    req = DummyRequest()

    # Tao 2 target (dat max 2)
    for i in range(2):
        async with session_scope() as session:
            u = await session.get(User, uid)
            await create_target(TargetCreate(platform=plat_code, username=f"t_{i}_{uuid4().hex[:4]}"), req, session, u)

    # Tao target thu 3 -> phai bi 400
    with pytest.raises(HTTPException) as exc_info:
        async with session_scope() as session:
            u = await session.get(User, uid)
            await create_target(TargetCreate(platform=plat_code, username=f"t_3_{uuid4().hex[:4]}"), req, session, u)
    assert exc_info.value.status_code == 400
    assert "quota exceeded" in exc_info.value.detail.lower()


@pytest.mark.asyncio
async def test_rate_limiting_middleware():
    """Goi API vuot qua nguong rate_limit_api_requests_per_minute se bi HTTP 429."""
    from httpx import ASGITransport, AsyncClient

    from apps.api.main import app

    settings = get_settings()
    original_limit = settings.rate_limit_api_requests_per_minute
    settings.rate_limit_api_requests_per_minute = 5
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            headers = {"Authorization": f"Bearer token_{uuid4().hex}"}
            for _ in range(5):
                res = await client.get("/api/v1/platforms", headers=headers)
                assert res.status_code != 429

            # Lan thu 6 phai bi chan boi 429
            res = await client.get("/api/v1/platforms", headers=headers)
            assert res.status_code == 429
            assert "Rate limit exceeded" in res.json()["detail"]
    finally:
        settings.rate_limit_api_requests_per_minute = original_limit


@pytest.mark.asyncio
async def test_rate_limit_cannot_be_evaded_by_rotating_bearer_tokens():
    from httpx import ASGITransport, AsyncClient

    from apps.api.main import app

    settings = get_settings()
    original_limit = settings.rate_limit_api_requests_per_minute
    settings.rate_limit_api_requests_per_minute = 5
    source_ip = "203.0.113.47"
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            for _ in range(25):
                response = await client.get(
                    "/api/v1/platforms",
                    headers={
                        "Authorization": f"Bearer invalid_{uuid4().hex}",
                        "X-Forwarded-For": source_ip,
                    },
                )
                assert response.status_code != 429

            response = await client.get(
                "/api/v1/platforms",
                headers={
                    "Authorization": f"Bearer invalid_{uuid4().hex}",
                    "X-Forwarded-For": source_ip,
                },
            )
            assert response.status_code == 429
            assert "Maximum 25 requests per minute" in response.json()["detail"]
    finally:
        settings.rate_limit_api_requests_per_minute = original_limit


def test_rate_limiter_does_not_keep_raw_bearer_key_in_memory():
    from apps.api.middleware import RateLimitMiddleware

    token = "sensitive-test-token"
    middleware = RateLimitMiddleware(lambda *_args: None)
    key = middleware._get_client_key({}, {"authorization": f"Bearer {token}"})

    assert key.startswith("token:")
    assert token not in key


@pytest.mark.asyncio
async def test_configured_super_admin_sees_legacy_owner_recordings_and_overview_totals(monkeypatch):
    from apps.api.routers.overview import overview_storage
    from apps.api.routers.recordings import _owned_stmt

    settings = get_settings()
    super_email = f"super_{uuid4().hex[:6]}@ex.com"
    monkeypatch.setattr(settings, "admin_emails", super_email)

    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        legacy_owner = User(
            email=f"panda_{uuid4().hex[:6]}@ex.com",
            role="owner",
            api_key_hash=uuid4().hex,
        )
        super_admin = User(
            email=super_email,
            role="owner",
            api_key_hash=uuid4().hex,
        )
        other_member = User(
            email=f"member_{uuid4().hex[:6]}@ex.com",
            role="member",
            api_key_hash=uuid4().hex,
        )
        session.add_all([plat, legacy_owner, super_admin, other_member])
        await session.flush()

        target = Target(platform_id=plat.id, external_username=f"creator_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()
        session.add(UserTarget(user_id=legacy_owner.id, target_id=target.id, status="active"))

        rec_sess = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_sess)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_sess.id,
            storage_key=f"recordings/{uuid4().hex}/video.m3u8",
            file_size_bytes=2048,
            duration_seconds=120,
            state="active",
        )
        session.add(rec_file)
        await session.flush()
        session.add(UserRecording(user_id=legacy_owner.id, recording_file_id=rec_file.id))

        super_id = super_admin.id
        member_id = other_member.id
        file_id = rec_file.id

    req = DummyRequest()
    async with session_scope() as session:
        sa = await session.get(User, super_id)
        mb = await session.get(User, member_id)

        sa_rows = (await session.execute(_owned_stmt(sa).where(RecordingFile.id == file_id))).all()
        assert len(sa_rows) == 1

        sa_list = await list_recordings(req, Response(), session=session, user=sa)
        assert any(r.id == file_id for r in sa_list)

        mb_list = await list_recordings(req, Response(), session=session, user=mb)
        assert not any(r.id == file_id for r in mb_list)

        sa_storage = await overview_storage(days=14, tz_offset_minutes=0, tz_offsets_minutes=[], db=session, user=sa)
        assert sa_storage.storage_bytes >= 2048
        assert sa_storage.storage_count >= 1

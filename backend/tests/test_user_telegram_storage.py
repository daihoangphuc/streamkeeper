"""Tests for Multi-Bot Pool and Per-User Telegram Storage."""
import uuid

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, select

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.core.settings import Settings
from packages.db.models import Base, Platform, RecordingSession, Target, User, UserTarget
from packages.db.session import engine, session_scope
from packages.db.storage_routing import get_session_storage_credentials
from packages.storage.telegram_client import TelegramClient


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.fixture
def auth_key():
    return "test-user-storage-key-123"


@pytest.fixture
async def authed_client(auth_key):
    await _setup_db()
    user_id = None
    async with session_scope() as session:
        user = User(
            email=f"test_storage_{uuid.uuid4().hex[:6]}@example.com",
            api_key_hash=hash_api_key(auth_key),
            role="owner",
            telegram_chat_id="-1001234567890",
            telegram_bot_token="1111:AAABBBCCC",
        )
        session.add(user)
        await session.flush()
        user_id = user.id

    transport = ASGITransport(app=app)
    try:
        async with AsyncClient(
            transport=transport,
            base_url="http://test",
            headers={"Authorization": f"Bearer {auth_key}"},
        ) as client:
            yield client
    finally:
        if user_id:
            async with session_scope() as session:
                await session.execute(delete(UserTarget).where(UserTarget.user_id == user_id))
                await session.execute(delete(User).where(User.id == user_id))


@pytest.mark.asyncio
async def test_bot_pool_token_rotation():
    settings = Settings(
        telegram_bot_token="bot1_token",
        telegram_bot_tokens="bot1_token, bot2_token, bot3_token",
        telegram_chat_id="-100default",
    )
    client = TelegramClient(settings)
    assert len(client._tokens) == 3
    t1 = client._next_token()
    t2 = client._next_token()
    t3 = client._next_token()
    t4 = client._next_token()

    assert t1 == "bot1_token"
    assert t2 == "bot2_token"
    assert t3 == "bot3_token"
    assert t4 == "bot1_token"
    await client.close()


@pytest.mark.asyncio
async def test_get_and_update_user_storage(authed_client):
    # GET storage settings
    res = await authed_client.get("/api/v1/users/me/storage")
    assert res.status_code == 200
    data = res.json()
    assert data["telegram_chat_id"] == "-1001234567890"
    assert data["has_custom_bot_token"] is True
    assert data["is_configured"] is True

    # UPDATE storage settings
    update_res = await authed_client.put(
        "/api/v1/users/me/storage",
        json={
            "telegram_chat_id": "-100999888777",
            "telegram_bot_token": "9999:ZZZYYYXXX",
        },
    )
    assert update_res.status_code == 200
    updated_data = update_res.json()
    assert updated_data["telegram_chat_id"] == "-100999888777"
    assert updated_data["has_custom_bot_token"] is True
    assert updated_data["is_configured"] is True
    followup = await authed_client.get("/api/v1/users/me/storage")
    assert followup.json() == updated_data

    # Clearing the chat id must flip is_configured in the SAME response. The
    # auth snapshot still holds the old value, so this regressed when the
    # response read from `user` instead of the freshly committed `db_user`.
    clear_res = await authed_client.put(
        "/api/v1/users/me/storage",
        json={"telegram_chat_id": None, "telegram_bot_token": None},
    )
    assert clear_res.status_code == 200
    cleared = clear_res.json()
    assert cleared["telegram_chat_id"] is None
    assert cleared["is_configured"] is False
    assert (await authed_client.get("/api/v1/users/me/storage")).json() == cleared


@pytest.mark.asyncio
async def test_session_storage_routing_helper():
    await _setup_db()
    async with session_scope() as session:
        # Create platform & target
        plat = (await session.execute(select(Platform).limit(1))).scalar_one_or_none()
        if not plat:
            plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
            session.add(plat)
            await session.flush()

        target = Target(
            platform_id=plat.id,
            external_username=f"user_{uuid.uuid4().hex[:6]}",
            status="active",
        )
        session.add(target)
        await session.flush()

        # Create user with custom storage
        user = User(
            email=f"owner_{uuid.uuid4().hex[:6]}@example.com",
            api_key_hash="dummy_hash",
            telegram_chat_id="-100custom_channel",
            telegram_bot_token="custom_token_456",
        )
        session.add(user)
        await session.flush()

        # Link user to target
        ut = UserTarget(user_id=user.id, target_id=target.id)
        session.add(ut)

        # Create session
        rec_sess = RecordingSession(
            target_id=target.id,
            status="recording",
        )
        session.add(rec_sess)
        await session.flush()

        # Test routing resolution
        chat_id, bot_token = await get_session_storage_credentials(session, rec_sess.id)
        assert chat_id == "-100custom_channel"
        assert bot_token == "custom_token_456"

        # Clean up created entities
        await session.execute(delete(RecordingSession).where(RecordingSession.id == rec_sess.id))
        await session.execute(delete(UserTarget).where(UserTarget.user_id == user.id))
        await session.execute(delete(Target).where(Target.id == target.id))
        await session.execute(delete(User).where(User.id == user.id))

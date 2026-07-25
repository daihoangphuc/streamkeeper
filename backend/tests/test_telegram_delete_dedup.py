import asyncio
import pytest
from unittest.mock import AsyncMock, patch

from packages.core.settings import Settings
from packages.db.models import Base, TelegramObject
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage


@pytest.mark.asyncio
async def test_telegram_delete_deduplicated_orphaned():
    # Initialize DB schema for tests
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir="/tmp/tg-cache",
    )
    storage = TelegramStorage(settings)

    # Insert two objects pointing to the same telegram file_id
    async with session_scope() as session:
        obj_a = TelegramObject(
            storage_key="session_1/key_a.ts",
            file_id="shared_file_id_123",
            message_id=1001,
            chat_id="-1001234567890",
            size_bytes=1000,
            sha256="fake_sha_123",
            content_type="video/mp2t",
            state="uploaded",
        )
        obj_b = TelegramObject(
            storage_key="session_1/key_b.ts",
            file_id="shared_file_id_123",
            message_id=1001,
            chat_id="-1001234567890",
            size_bytes=1000,
            sha256="fake_sha_123",
            content_type="video/mp2t",
            state="uploaded",
        )
        session.add(obj_a)
        session.add(obj_b)

    # Mock delete_message on the client
    storage.client.delete_message = AsyncMock(return_value=True)

    # First delete on key_a.ts -> should NOT trigger delete_message because key_b.ts still points to it
    await storage.delete("session_1/key_a.ts")
    storage.client.delete_message.assert_not_called()

    # Verify key_a is state="deleted"
    async with session_scope() as session:
        from sqlalchemy import select
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "session_1/key_a.ts"))
        obj_a_db = res.scalar_one()
        assert obj_a_db.state == "deleted"

    # Second delete on key_b.ts -> should trigger delete_message because no other live key points to it
    await storage.delete("session_1/key_b.ts")
    storage.client.delete_message.assert_called_once_with("-1001234567890", 1001)

    # Verify key_b is state="deleted"
    async with session_scope() as session:
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "session_1/key_b.ts"))
        obj_b_db = res.scalar_one()
        assert obj_b_db.state == "deleted"

    # Clean up schema
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)

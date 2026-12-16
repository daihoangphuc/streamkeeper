from unittest.mock import AsyncMock

import pytest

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


@pytest.mark.asyncio
async def test_telegram_delete_bulk_chunks():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        for i in range(250):
            obj = TelegramObject(
                storage_key=f"session_bulk/seg_{i:05d}.ts",
                file_id=f"file_id_{i}",
                message_id=2000 + i,
                chat_id="-1001234567890",
                size_bytes=100,
                sha256=f"sha_{i}",
                content_type="video/mp2t",
                state="uploaded",
            )
            session.add(obj)

    storage.client.delete_messages = AsyncMock(side_effect=lambda chat_id, msg_ids: {m: (True, None) for m in msg_ids})

    await storage.delete("session_bulk/index.m3u8")

    assert storage.client.delete_messages.call_count == 3

    calls = storage.client.delete_messages.call_args_list
    assert len(calls[0][0][1]) == 100
    assert len(calls[1][0][1]) == 100
    assert len(calls[2][0][1]) == 50

    async with session_scope() as session:
        from sqlalchemy import select
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key.like("session_bulk/%")))
        for o in res.scalars().all():
            assert o.state == "deleted"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_telegram_client_delete_messages_fallback():
    from unittest.mock import MagicMock
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    from packages.storage.telegram_client import TelegramClient
    client = TelegramClient(settings)

    call_count = 0
    async def mock_request(method, url_path, **kwargs):
        nonlocal call_count
        call_count += 1
        if "deleteMessages" in url_path:
            if call_count == 1:
                mock_resp = MagicMock()
                mock_resp.json = MagicMock(return_value={"ok": True})
                return mock_resp
            else:
                mock_resp = MagicMock()
                mock_resp.status_code = 400
                mock_resp.json = MagicMock(return_value={"ok": False, "description": "Bad Request: message to delete not found"})
                import httpx
                raise httpx.HTTPStatusError("Bad Request", request=MagicMock(), response=mock_resp)
        elif "deleteMessage" in url_path:
            mock_resp = MagicMock()
            mock_resp.json = MagicMock(return_value={"ok": True})
            return mock_resp

    client._request_with_retry = mock_request

    results = await client.delete_messages("-1001234567890", list(range(1, 151)))

    assert len(results) == 150
    for i in range(1, 101):
        assert results[i] == (True, None)
    for i in range(101, 151):
        assert results[i] == (True, None)


@pytest.mark.asyncio
async def test_telegram_delete_multiple_chats():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        for i in range(5):
            obj = TelegramObject(
                storage_key=f"session_multichat/seg_{i:05d}.ts",
                file_id=f"file_id_{i}",
                message_id=3000 + i,
                chat_id="-1001234567890" if i % 2 == 0 else "-2001234567890",
                size_bytes=100,
                sha256=f"sha_{i}",
                content_type="video/mp2t",
                state="uploaded",
            )
            session.add(obj)

    storage.client.delete_messages = AsyncMock(side_effect=lambda chat_id, msg_ids: {m: (True, None) for m in msg_ids})

    await storage.delete("session_multichat/index.m3u8")

    assert storage.client.delete_messages.call_count == 2

    calls = storage.client.delete_messages.call_args_list
    chat_ids = {call[0][0] for call in calls}
    assert chat_ids == {"-1001234567890", "-2001234567890"}

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_telegram_delete_messages_partial_failure():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        obj_1 = TelegramObject(
            storage_key="session_partial/seg_0.ts",
            file_id="file_id_0",
            message_id=4001,
            chat_id="-1001234567890",
            size_bytes=100,
            sha256="sha_0",
            content_type="video/mp2t",
            state="uploaded",
            attempts=0,
        )
        obj_2 = TelegramObject(
            storage_key="session_partial/seg_1.ts",
            file_id="file_id_1",
            message_id=4002,
            chat_id="-1001234567890",
            size_bytes=100,
            sha256="sha_1",
            content_type="video/mp2t",
            state="uploaded",
            attempts=0,
        )
        session.add(obj_1)
        session.add(obj_2)

    storage.client.delete_messages = AsyncMock(return_value={4001: (True, None), 4002: (False, "Bad Request: message to delete not found")})

    await storage.delete("session_partial/index.m3u8")

    async with session_scope() as session:
        from sqlalchemy import select
        res1 = await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "session_partial/seg_0.ts"))
        o1 = res1.scalar_one()
        assert o1.state == "deleted"

        res2 = await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "session_partial/seg_1.ts"))
        o2 = res2.scalar_one()
        assert o2.state == "uploaded"
        assert o2.attempts == 1
        assert o2.last_error is not None
        assert "message to delete not found" in o2.last_error

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_telegram_delete_messages_duplicate_msg_ids():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        obj_1 = TelegramObject(
            storage_key="session_dup/seg_0.ts",
            file_id="shared_file_id",
            message_id=5001,
            chat_id="-1001234567890",
            size_bytes=100,
            sha256="same_sha",
            content_type="video/mp2t",
            state="uploaded",
        )
        obj_2 = TelegramObject(
            storage_key="session_dup/seg_1.ts",
            file_id="shared_file_id",
            message_id=5001,
            chat_id="-1001234567890",
            size_bytes=100,
            sha256="same_sha",
            content_type="video/mp2t",
            state="uploaded",
        )
        session.add(obj_1)
        session.add(obj_2)

    storage.client.delete_messages = AsyncMock(side_effect=lambda chat_id, msg_ids: {m: (True, None) for m in msg_ids})

    await storage.delete("session_dup/index.m3u8")

    assert storage.client.delete_messages.call_count == 1
    call_msg_ids = storage.client.delete_messages.call_args[0][1]
    assert call_msg_ids == [5001]

    async with session_scope() as session:
        from sqlalchemy import select
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key.like("session_dup/%")))
        rows = res.scalars().all()
        assert len(rows) == 2
        for r in rows:
            assert r.state == "deleted"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_telegram_delete_real_session_detached_instance():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        for i in range(3):
            obj = TelegramObject(
                storage_key=f"session_real/seg_{i}.ts",
                file_id=f"file_id_{i}",
                message_id=6000 + i,
                chat_id="-1001234567890",
                size_bytes=100,
                sha256=f"sha_{i}",
                content_type="video/mp2t",
                state="uploaded",
            )
            session.add(obj)

    storage.client.delete_messages = AsyncMock(side_effect=lambda chat_id, msg_ids: {m: (True, None) for m in msg_ids})

    await storage.delete("session_real/index.m3u8")

    async with session_scope() as session:
        from sqlalchemy import select
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key.like("session_real/%")))
        rows = res.scalars().all()
        assert len(rows) == 3
        for r in rows:
            assert r.state == "deleted"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_delete_messages_message_not_found_does_not_disable_batch():
    from unittest.mock import MagicMock
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    from packages.storage.telegram_client import TelegramClient
    client = TelegramClient(settings)

    delete_messages_called = 0
    delete_message_called = 0

    async def mock_request(method, url_path, **kwargs):
        nonlocal delete_messages_called, delete_message_called
        if "deleteMessages" in url_path:
            delete_messages_called += 1
            mock_resp = MagicMock()
            mock_resp.status_code = 400
            mock_resp.json = MagicMock(return_value={"ok": False, "description": "Bad Request: message to delete not found"})
            return mock_resp
        elif "deleteMessage" in url_path:
            delete_message_called += 1
            mock_resp = MagicMock()
            mock_resp.json = MagicMock(return_value={"ok": True})
            return mock_resp

    client._request_with_retry = mock_request

    res1 = await client.delete_messages("-1001234567890", [1, 2])
    assert client._delete_messages_supported is True
    assert delete_messages_called == 1
    assert delete_message_called == 0
    assert res1[1] == (True, None)
    assert res1[2] == (True, None)

    await client.delete_messages("-1001234567890", [3, 4])
    assert client._delete_messages_supported is True
    assert delete_messages_called == 2
    assert delete_message_called == 0


@pytest.mark.asyncio
async def test_delete_messages_method_not_found_disables_batch_permanently():
    from unittest.mock import MagicMock
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    from packages.storage.telegram_client import TelegramClient
    client = TelegramClient(settings)

    delete_messages_called = 0
    delete_message_called = 0

    async def mock_request(method, url_path, **kwargs):
        nonlocal delete_messages_called, delete_message_called
        if "deleteMessages" in url_path:
            delete_messages_called += 1
            mock_resp = MagicMock()
            mock_resp.status_code = 400
            mock_resp.json = MagicMock(return_value={"ok": False, "description": "Bad Request: method not found"})
            return mock_resp
        elif "deleteMessage" in url_path:
            delete_message_called += 1
            mock_resp = MagicMock()
            mock_resp.json = MagicMock(return_value={"ok": True})
            return mock_resp

    client._request_with_retry = mock_request

    assert client._delete_messages_warned is False
    await client.delete_messages("-1001234567890", [1, 2])
    assert client._delete_messages_supported is False
    assert client._delete_messages_warned is True
    assert delete_messages_called == 1
    assert delete_message_called == 2

    # Second batch call should go directly to deleteMessage without calling deleteMessages again
    await client.delete_messages("-1001234567890", [3, 4])
    assert delete_messages_called == 1
    assert delete_message_called == 4


@pytest.mark.asyncio
async def test_delete_records_real_error_description_in_last_error():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
    )
    storage = TelegramStorage(settings)

    async with session_scope() as session:
        obj = TelegramObject(
            storage_key="session_err/seg_0.ts",
            file_id="file_id_err",
            message_id=7001,
            chat_id="-1001234567890",
            size_bytes=100,
            sha256="sha_err",
            content_type="video/mp2t",
            state="uploaded",
            attempts=0,
        )
        session.add(obj)

    real_err_desc = "Bad Request: message can't be deleted for privacy reasons"
    storage.client.delete_messages = AsyncMock(return_value={7001: (False, real_err_desc)})

    await storage.delete("session_err/index.m3u8")

    async with session_scope() as session:
        from sqlalchemy import select
        res = await session.execute(select(TelegramObject).where(TelegramObject.storage_key == "session_err/seg_0.ts"))
        o = res.scalar_one()
        assert o.state == "uploaded"
        assert o.attempts == 1
        assert real_err_desc in o.last_error

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


import asyncio
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.api.routers.recordings import delete_recording
from apps.postprocess_worker.jobs import delete_recording_objects
from apps.worker.queue import FinalizeQueue, finalize_queue
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope


async def _setup_db():
    while not finalize_queue.empty():
        try:
            finalize_queue.get_nowait()
            finalize_queue.task_done()
        except Exception:
            break
    finalize_queue._queued.clear()

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.mark.asyncio
async def test_queue_rejects_duplicate_job_kind_id() -> None:
    queue = FinalizeQueue(maxsize=10)
    session_id = str(uuid4())

    res1 = await queue.put_unique("finalize", session_id)
    res2 = await queue.put_unique("finalize", session_id)
    assert res1 is True
    assert res2 is False

    res3 = await queue.put_unique("delete_recording", session_id)
    assert res3 is True

    item1 = await queue.get()
    queue.ack(item1)
    queue.task_done()

    item2 = await queue.get()
    queue.ack(item2)
    queue.task_done()

    assert {item1, item2} == {("finalize", session_id), ("delete_recording", session_id)}


@pytest.mark.asyncio
async def test_delete_endpoint_returns_202_and_does_not_block(monkeypatch) -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash="hash_key_123")
        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add_all([user, target])
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"recordings/test_202_{uuid4().hex[:8]}/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(rec_file)
        await session.flush()

        user_target = UserTarget(user_id=user.id, target_id=target.id)
        session.add(user_target)
        await session.commit()

        rec_id = rec_file.id
        user_id = user.id

    telegram_called = False

    async def mock_delete(*keys):
        nonlocal telegram_called
        telegram_called = True

    from packages.storage.local import LocalStorage
    monkeypatch.setattr(LocalStorage, "delete", mock_delete)

    request = DummyRequest()
    async with session_scope() as session:
        user_obj = (await session.execute(select(User).where(User.id == user_id))).scalar_one()
        res = await delete_recording(rec_id, request, session, user_obj)

    assert res["detail"] == "deletion_accepted"
    assert res["recording_id"] == str(rec_id)
    assert telegram_called is False

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleting"


@pytest.mark.asyncio
async def test_delete_endpoint_idempotent_when_already_deleting() -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash="hash_key_123")
        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add_all([user, target])
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"recordings/test_idem_{uuid4().hex[:8]}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        user_target = UserTarget(user_id=user.id, target_id=target.id)
        session.add(user_target)
        await session.commit()

        rec_id = rec_file.id
        user_id = user.id

    finalize_queue.ack("delete_recording", str(rec_id))

    request = DummyRequest()
    async with session_scope() as session:
        user_obj = (await session.execute(select(User).where(User.id == user_id))).scalar_one()
        res1 = await delete_recording(rec_id, request, session, user_obj)
        res2 = await delete_recording(rec_id, request, session, user_obj)

    assert res1["detail"] == "deletion_accepted"
    assert res2["detail"] == "deletion_accepted"


@pytest.mark.asyncio
async def test_delete_job_throttles_progress_writes(monkeypatch) -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        prefix = f"recordings/test_throttle_{uuid4().hex[:8]}"
        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        tg_objs = [
            TelegramObject(
                storage_key=f"{prefix}/seg_{i:04d}.ts",
                file_id=f"file_{i}",
                chat_id="12345",
                message_id=1000 + i,
                content_type="video/MP2T",
                state="uploaded",
            )
            for i in range(200)
        ]
        session.add_all(tg_objs)
        await session.commit()

        rec_id = rec_file.id

    async def mock_storage_delete(*keys):
        await asyncio.sleep(0.001)
        flat_keys = []
        prefixes = []
        for k in keys:
            if isinstance(k, (list, tuple)):
                items = [str(x) for x in k]
            else:
                items = [str(k)]

            for item in items:
                if item.endswith(".m3u8"):
                    prefix = item.rsplit("/", 1)[0] if "/" in item else item
                    prefixes.append(prefix)
                else:
                    flat_keys.append(item)

        async with session_scope() as session:
            if prefixes:
                for p in prefixes:
                    stmt = select(TelegramObject).where(
                        TelegramObject.storage_key.like(f"{p}/%"),
                        TelegramObject.state != "deleted",
                    )
                    res = await session.execute(stmt)
                    for o in res.scalars().all():
                        o.state = "deleted"
                        session.add(o)
            if flat_keys:
                stmt = select(TelegramObject).where(
                    TelegramObject.storage_key.in_(flat_keys),
                    TelegramObject.state != "deleted",
                )
                res = await session.execute(stmt)
                for o in res.scalars().all():
                    o.state = "deleted"
                    session.add(o)

    from packages.storage.local import LocalStorage
    monkeypatch.setattr(LocalStorage, "delete", mock_storage_delete)

    db_writes = 0
    from packages.db.session import AsyncSession
    orig_commit = AsyncSession.commit

    async def tracking_commit(self):
        nonlocal db_writes
        db_writes += 1
        return await orig_commit(self)

    monkeypatch.setattr(AsyncSession, "commit", tracking_commit)

    await delete_recording_objects(rec_id)

    assert db_writes < 200

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"
        assert row.delete_progress_done == 200
        assert row.delete_progress_total == 200


@pytest.mark.asyncio
async def test_delete_job_partial_failure_restores_active_state(monkeypatch) -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        prefix = f"recordings/test_partial_fail_{uuid4().hex[:8]}"
        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        tg_obj1 = TelegramObject(
            storage_key=f"{prefix}/seg_0001.ts",
            file_id="f1",
            chat_id="123",
            message_id=101,
            content_type="video/MP2T",
            state="uploaded",
        )
        tg_obj2 = TelegramObject(
            storage_key=f"{prefix}/seg_0002.ts",
            file_id="f2",
            chat_id="123",
            message_id=102,
            content_type="video/MP2T",
            state="uploaded",
        )
        session.add_all([tg_obj1, tg_obj2])
        await session.commit()

        rec_id = rec_file.id
        tg_id1 = tg_obj1.id

    async def mock_storage_delete(*keys):
        async with session_scope() as session:
            o1 = (await session.execute(select(TelegramObject).where(TelegramObject.id == tg_id1))).scalar_one()
            o1.last_error = "Telegram API error 400: Message to delete not found"
            session.add(o1)

    from packages.storage.local import LocalStorage
    monkeypatch.setattr(LocalStorage, "delete", mock_storage_delete)

    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"
        assert row.delete_error is not None
        assert "Telegram API error 400" in row.delete_error
        assert row.deleted_at is None


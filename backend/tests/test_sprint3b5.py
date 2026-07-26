import asyncio
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.api.routers.recordings import delete_recording
from apps.postprocess_worker.jobs import delete_recording_objects, retention_cleanup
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
async def test_delete_succeeds_with_realistic_storage_object(monkeypatch) -> None:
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

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_real/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        tg_obj = TelegramObject(
            storage_key="recordings/test_real/seg_0001.ts",
            file_id="f_real_1",
            chat_id="12345",
            message_id=999,
            content_type="video/MP2T",
            state="uploaded",
        )
        session.add(tg_obj)
        await session.commit()

        rec_id = rec_file.id
        tg_id = tg_obj.id

    class RealisticStorage:
        def __init__(self):
            self.client = MagicMock()

        async def delete(self, *keys):
            async with session_scope() as session:
                o = (await session.execute(select(TelegramObject).where(TelegramObject.id == tg_id))).scalar_one()
                o.state = "deleted"
                session.add(o)

    mock_storage = RealisticStorage()
    monkeypatch.setattr("apps.postprocess_worker.jobs.get_storage", lambda settings=None: mock_storage)

    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"
        assert row.delete_error is None


@pytest.mark.asyncio
async def test_put_unique_returns_false_when_full_and_does_not_block() -> None:
    queue = FinalizeQueue(maxsize=1)
    res1 = await queue.put_unique("finalize", "id1")
    assert res1 is True

    res2 = await asyncio.wait_for(queue.put_unique("finalize", "id2"), timeout=0.1)
    assert res2 is False
    assert ("finalize", "id2") not in queue._queued


@pytest.mark.asyncio
async def test_delete_endpoint_returns_503_and_restores_active_when_queue_full(monkeypatch) -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash="hash_key_503")
        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add_all([user, target])
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_503/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(rec_file)
        await session.flush()

        user_target = UserTarget(user_id=user.id, target_id=target.id)
        session.add(user_target)
        await session.commit()

        rec_id = rec_file.id
        user_obj = user

    async def mock_full_put_unique(*args, **kwargs):
        return False

    monkeypatch.setattr(finalize_queue, "put_unique", mock_full_put_unique)

    request = DummyRequest()
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as exc_info:
        async with session_scope() as session:
            db_user = (await session.execute(select(User).where(User.id == user_obj.id))).scalar_one()
            await delete_recording(rec_id, request, session, db_user)

    assert exc_info.value.status_code == 503

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"


@pytest.mark.asyncio
async def test_retention_cleanup_does_not_hold_session_while_enqueuing(monkeypatch) -> None:
    await _setup_db()
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import event

    from packages.core.settings import get_settings
    settings = get_settings()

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

        old_date = datetime.now(UTC) - timedelta(days=settings.retention_days + 1)
        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_retention/index.m3u8",
            format="hls",
            state="active",
            created_at=old_date,
        )
        session.add(rec_file)
        await session.commit()

        rec_id = rec_file.id

    checked_out_count = 0

    @event.listens_for(engine.sync_engine, "checkout")
    def receive_checkout(dbapi_connection, connection_record, connection_proxy):
        nonlocal checked_out_count
        checked_out_count += 1

    @event.listens_for(engine.sync_engine, "checkin")
    def receive_checkin(dbapi_connection, connection_record):
        nonlocal checked_out_count
        checked_out_count -= 1

    session_open_during_enqueue = False
    orig_put_unique = finalize_queue.put_unique

    async def spy_put_unique(kind_or_id, id_val=None):
        nonlocal session_open_during_enqueue
        if checked_out_count > 0:
            session_open_during_enqueue = True
        return await orig_put_unique(kind_or_id, id_val)

    monkeypatch.setattr(finalize_queue, "put_unique", spy_put_unique)

    await retention_cleanup()

    event.remove(engine.sync_engine, "checkout", receive_checkout)
    event.remove(engine.sync_engine, "checkin", receive_checkin)

    assert session_open_during_enqueue is False

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleting"


@pytest.mark.asyncio
async def test_progress_not_counted_for_failed_chunk(monkeypatch) -> None:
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

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key="recordings/test_failed_chunk/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        tg_objs = [
            TelegramObject(
                storage_key=f"recordings/test_failed_chunk/seg_{i:04d}.ts",
                file_id=f"file_{i}",
                chat_id="12345",
                message_id=5000 + i,
                content_type="video/MP2T",
                state="uploaded",
            )
            for i in range(40)
        ]
        session.add_all(tg_objs)
        await session.commit()

        rec_id = rec_file.id

    class FailingStorage:
        async def delete(self, *keys):
            key = keys[0]
            prefix = key.rsplit("/", 1)[0] if "/" in key else key
            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key.like(f"{prefix}/%"))
                res = await session.execute(stmt)
                objs = res.scalars().all()

            # Chia làm 2 chunk mỗi chunk 20
            chunks = [objs[i:i+20] for i in range(0, len(objs), 20)]
            for idx, chunk in enumerate(chunks):
                if idx == 0:
                    async with session_scope() as session:
                        for o in chunk:
                            stmt_u = select(TelegramObject).where(TelegramObject.id == o.id)
                            res_u = await session.execute(stmt_u)
                            db_obj = res_u.scalar_one()
                            db_obj.last_error = "Network timeout on Telegram server"
                            db_obj.attempts += 1
                            session.add(db_obj)
                else:
                    async with session_scope() as session:
                        for o in chunk:
                            stmt_u = select(TelegramObject).where(TelegramObject.id == o.id)
                            res_u = await session.execute(stmt_u)
                            db_obj = res_u.scalar_one()
                            db_obj.state = "deleted"
                            session.add(db_obj)

    monkeypatch.setattr("apps.postprocess_worker.jobs.get_storage", lambda settings=None: FailingStorage())

    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"
        # 20 succeeded out of 40
        assert row.delete_progress_done == 20
        assert row.delete_progress_total == 40
        assert row.delete_error is not None
        assert "Network timeout on Telegram server" in row.delete_error
        assert "(20/40 object thất bại)" in row.delete_error

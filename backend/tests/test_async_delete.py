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

        # Prod model: the first delete call stamps owner_user_id=user when it
        # flips the row to "deleting" (see delete_recording), so an
        # already-deleting legacy row owned by nobody is not a state the
        # initiating user can retry against -- legacy visibility excludes
        # state="deleting" rows on purpose.
        rec_file = RecordingFile(
            session_id=rec_session.id,
            owner_user_id=user.id,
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

        prefix = f"recordings/test_real_{uuid4().hex[:8]}"
        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        tg_obj = TelegramObject(
            storage_key=f"{prefix}/seg_0001.ts",
            file_id="f_real_1",
            chat_id="12345",
            message_id=999,
            content_type="video/MP2T",
            state="uploaded",
        )
        session.add(tg_obj)
        await session.commit()
        rec_id, tg_id = rec_file.id, tg_obj.id

    class RealisticStorage:
        def __init__(self):
            self.client = MagicMock()

        async def delete(self, *keys):
            async with session_scope() as session:
                o = (await session.execute(select(TelegramObject).where(TelegramObject.id == tg_id))).scalar_one()
                o.state = "deleted"
                session.add(o)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: RealisticStorage())
    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"
        assert row.delete_error is None


@pytest.mark.asyncio
async def test_put_unique_returns_false_when_full_and_does_not_block() -> None:
    queue = FinalizeQueue(maxsize=1)
    assert await queue.put_unique("finalize", "id1") is True
    assert await asyncio.wait_for(queue.put_unique("finalize", "id2"), timeout=0.1) is False
    assert ("finalize", "id2") not in queue._queued


@pytest.mark.asyncio
async def test_delete_endpoint_returns_202_and_keeps_deleting_when_local_queue_full(monkeypatch) -> None:
    await _setup_db()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash=f"hash_{uuid4().hex[:8]}")
        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add_all([user, target])
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"recordings/test_503_{uuid4().hex[:6]}/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(rec_file)
        await session.flush()

        session.add(UserTarget(user_id=user.id, target_id=target.id))
        await session.commit()
        rec_id, user_id = rec_file.id, user.id

    monkeypatch.setattr(finalize_queue, "put_unique", lambda *args, **kwargs: asyncio.sleep(0, False))

    request = DummyRequest()
    async with session_scope() as session:
        db_user = (await session.execute(select(User).where(User.id == user_id))).scalar_one()
        res = await delete_recording(rec_id, request, session, db_user)
        assert res == {"detail": "deletion_accepted", "recording_id": str(rec_id)}

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleting"


@pytest.mark.asyncio
async def test_retention_cleanup_does_not_hold_session_while_enqueuing(monkeypatch) -> None:
    from datetime import UTC, datetime, timedelta

    from sqlalchemy import event

    from apps.postprocess_worker.deletion import retention_cleanup
    from packages.core.settings import get_settings

    await _setup_db()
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
            storage_key=f"recordings/test_ret_{uuid4().hex[:6]}/index.m3u8",
            format="hls",
            state="active",
            created_at=old_date,
        )
        session.add(rec_file)
        await session.commit()
        rec_id = rec_file.id

    checked_out_count = 0

    @event.listens_for(engine.sync_engine, "checkout")
    def receive_checkout(_dbapi_conn, _conn_rec, _conn_proxy):
        nonlocal checked_out_count
        checked_out_count += 1

    @event.listens_for(engine.sync_engine, "checkin")
    def receive_checkin(_dbapi_conn, _conn_rec):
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
async def test_retention_reverts_to_active_when_queue_full(monkeypatch) -> None:
    from datetime import UTC, datetime, timedelta

    from apps.postprocess_worker.deletion import retention_cleanup
    from packages.core.settings import get_settings

    await _setup_db()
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

        rec_file = RecordingFile(
            session_id=rec_session.id,
            storage_key=f"recordings/test_ret_full_{uuid4().hex[:6]}/index.m3u8",
            format="hls",
            state="active",
            created_at=datetime.now(UTC) - timedelta(days=settings.retention_days + 1),
        )
        session.add(rec_file)
        await session.commit()
        rec_id = rec_file.id

    monkeypatch.setattr(finalize_queue, "put_unique", lambda kind, item_id: asyncio.sleep(0, False))
    await retention_cleanup()

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"


@pytest.mark.asyncio
async def test_progress_not_counted_for_failed_chunk(monkeypatch) -> None:
    await _setup_db()
    prefix = f"recordings/test_failed_chunk_{uuid4().hex[:8]}"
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
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        session.add_all([
            TelegramObject(
                storage_key=f"{prefix}/seg_{i:04d}.ts",
                file_id=f"file_{i}",
                chat_id="12345",
                message_id=5000 + i,
                content_type="video/MP2T",
                state="uploaded",
            )
            for i in range(40)
        ])
        await session.commit()
        rec_id = rec_file.id

    class FailingStorage:
        async def delete(self, *keys):
            async with session_scope() as session:
                objs = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key.like(f"{prefix}/%"))
                    )
                ).scalars().all()
                for idx, o in enumerate(objs):
                    if idx < 20:
                        o.last_error = "Network timeout on Telegram server"
                        o.attempts += 1
                    else:
                        o.state = "deleted"
                    session.add(o)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: FailingStorage())
    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "active"
        assert row.delete_progress_done == 20
        assert row.delete_progress_total == 40
        assert "Network timeout on Telegram server" in (row.delete_error or "")
        assert "(20/40 object thất bại)" in (row.delete_error or "")


@pytest.mark.asyncio
async def test_stale_last_error_does_not_fail_deletion(monkeypatch) -> None:
    await _setup_db()
    prefix = f"recordings/test_stale_{uuid4().hex[:8]}"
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
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        session.add_all([
            TelegramObject(
                storage_key=f"{prefix}/seg_{i:04d}.ts",
                file_id=f"file_{i}",
                chat_id="12345",
                message_id=2000 + i,
                content_type="video/MP2T",
                state="uploaded",
                last_error="lỗi upload cũ từ tuần trước",
            )
            for i in range(3)
        ])
        await session.commit()
        rec_id = rec_file.id

    class FakeStorage:
        async def delete(self, *keys):
            async with session_scope() as session:
                objs = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key.like(f"{prefix}/%"))
                    )
                ).scalars().all()
                for o in objs:
                    o.state = "deleted"
                    session.add(o)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: FakeStorage())
    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"
        assert row.delete_error is None
        assert row.delete_progress_done == 3


@pytest.mark.asyncio
async def test_second_delete_attempt_does_not_exceed_total(monkeypatch) -> None:
    await _setup_db()
    prefix = f"recordings/test_task1_{uuid4().hex[:8]}"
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
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        for i in range(20):
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_{i:04d}.ts",
                    file_id=f"f_del_{i}",
                    chat_id="12345",
                    message_id=1000 + i,
                    content_type="video/MP2T",
                    state="deleted",
                )
            )
        for i in range(20, 40):
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_{i:04d}.ts",
                    file_id=f"f_up_{i}",
                    chat_id="12345",
                    message_id=1000 + i,
                    content_type="video/MP2T",
                    state="uploaded",
                )
            )
        await session.commit()
        rec_id = rec_file.id

    class FakeStorage:
        async def delete(self, *keys):
            async with session_scope() as session:
                objs = (
                    await session.execute(
                        select(TelegramObject).where(
                            TelegramObject.storage_key.like(f"{prefix}/seg_%"),
                            TelegramObject.state == "uploaded",
                        )
                    )
                ).scalars().all()
                for obj in objs:
                    obj.state = "deleted"
                    session.add(obj)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: FakeStorage())
    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.delete_progress_total == 20
        assert row.delete_progress_done == 20
        assert row.state == "deleted"
        assert row.delete_error is None


@pytest.mark.asyncio
async def test_short_hls_delete_finishes_quickly(monkeypatch) -> None:
    import time

    await _setup_db()
    prefix = f"recordings/test_task2_{uuid4().hex[:8]}"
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
            storage_key=f"{prefix}/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        for i in range(3):
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_{i:04d}.ts",
                    file_id=f"f_task2_{i}",
                    chat_id="12345",
                    message_id=2000 + i,
                    content_type="video/MP2T",
                    state="uploaded",
                )
            )
        await session.commit()
        rec_id = rec_file.id

    class FakeQuickStorage:
        async def delete(self, *keys):
            await asyncio.sleep(0.01)
            async with session_scope() as session:
                objs = (
                    await session.execute(
                        select(TelegramObject).where(TelegramObject.storage_key.like(f"{prefix}/seg_%"))
                    )
                ).scalars().all()
                for obj in objs:
                    obj.state = "deleted"
                    session.add(obj)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: FakeQuickStorage())
    t0 = time.monotonic()
    await delete_recording_objects(rec_id)
    assert time.monotonic() - t0 < 1.0

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"


@pytest.mark.asyncio
async def test_delete_sweep_once_enqueues_skips_and_deduplicates() -> None:
    from sqlalchemy import update

    from apps.postprocess_worker.deletion import delete_sweep_once

    await _setup_db()
    async with session_scope() as session:
        # Clear any stray deleting rows left by earlier tests in the suite.
        await session.execute(
            update(RecordingFile).where(RecordingFile.state == "deleting").values(state="deleted")
        )
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        s_ok = RecordingSession(target_id=target.id, status="completed")
        s_act = RecordingSession(target_id=target.id, status="completed")
        s_del = RecordingSession(target_id=target.id, status="completed")
        s_err = RecordingSession(target_id=target.id, status="completed")
        session.add_all([s_ok, s_act, s_del, s_err])
        await session.flush()

        r_ok = RecordingFile(session_id=s_ok.id, storage_key=f"recordings/{uuid4().hex}/index.m3u8", format="hls", state="deleting", delete_error=None)
        r_act = RecordingFile(session_id=s_act.id, storage_key=f"recordings/{uuid4().hex}/index.m3u8", format="hls", state="active")
        r_del = RecordingFile(session_id=s_del.id, storage_key=f"recordings/{uuid4().hex}/index.m3u8", format="hls", state="deleted")
        r_err = RecordingFile(session_id=s_err.id, storage_key=f"recordings/{uuid4().hex}/index.m3u8", format="hls", state="deleting", delete_error="Some error")
        session.add_all([r_ok, r_act, r_del, r_err])
        await session.commit()
        ok_id = r_ok.id

    assert await delete_sweep_once() == 1
    assert await delete_sweep_once() == 0
    job = finalize_queue.get_nowait()
    assert job == ("delete_recording", str(ok_id))
    finalize_queue.task_done()


def test_main_registers_delete_sweeper() -> None:
    import inspect

    import apps.worker.main as worker_main
    from apps.postprocess_worker.jobs import delete_sweeper_loop

    source = inspect.getsource(worker_main.main)
    assert '_supervised_loop("delete_sweeper", delete_sweeper_loop)' in source
    assert worker_main.delete_sweeper_loop is delete_sweeper_loop


import asyncio
import time
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.postprocess_worker.jobs import delete_recording_objects
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, session_scope


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.mark.asyncio
async def test_second_delete_attempt_does_not_exceed_total(monkeypatch) -> None:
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
            storage_key="recordings/test_task1/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        # Tạo 20 object đã deleted sẵn
        for i in range(20):
            obj = TelegramObject(
                storage_key=f"recordings/test_task1/seg_{i:04d}.ts",
                file_id=f"f_del_{i}",
                chat_id="12345",
                message_id=1000 + i,
                content_type="video/MP2T",
                state="deleted",
            )
            session.add(obj)

        # Tạo 20 object state="uploaded"
        for i in range(20, 40):
            obj = TelegramObject(
                storage_key=f"recordings/test_task1/seg_{i:04d}.ts",
                file_id=f"f_up_{i}",
                chat_id="12345",
                message_id=1000 + i,
                content_type="video/MP2T",
                state="uploaded",
            )
            session.add(obj)

        await session.commit()
        rec_id = rec_file.id

    class FakeStorage:
        async def delete(self, *keys):
            # Fake storage đánh dấu 20 object còn lại thành deleted
            async with session_scope() as session:
                stmt = select(TelegramObject).where(
                    TelegramObject.storage_key.like("recordings/test_task1/seg_%"),
                    TelegramObject.state == "uploaded",
                )
                res = await session.execute(stmt)
                for obj in res.scalars().all():
                    obj.state = "deleted"
                    session.add(obj)

    mock_storage = FakeStorage()
    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: mock_storage)

    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.delete_progress_total == 20
        assert row.delete_progress_done == 20
        assert row.state == "deleted"
        assert row.delete_error is None


@pytest.mark.asyncio
async def test_short_hls_delete_finishes_quickly(monkeypatch) -> None:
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
            storage_key="recordings/test_task2/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        # Tạo 3 object state="uploaded"
        for i in range(3):
            obj = TelegramObject(
                storage_key=f"recordings/test_task2/seg_{i:04d}.ts",
                file_id=f"f_task2_{i}",
                chat_id="12345",
                message_id=2000 + i,
                content_type="video/MP2T",
                state="uploaded",
            )
            session.add(obj)

        await session.commit()
        rec_id = rec_file.id

    class FakeQuickStorage:
        async def delete(self, *keys):
            await asyncio.sleep(0.01)
            async with session_scope() as session:
                stmt = select(TelegramObject).where(
                    TelegramObject.storage_key.like("recordings/test_task2/seg_%")
                )
                res = await session.execute(stmt)
                for obj in res.scalars().all():
                    obj.state = "deleted"
                    session.add(obj)

    mock_storage = FakeQuickStorage()
    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: mock_storage)

    t0 = time.monotonic()
    await delete_recording_objects(rec_id)
    duration = time.monotonic() - t0

    assert duration < 1.0, f"Deletion took {duration:.2f}s, which is >= 1.0s"

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"

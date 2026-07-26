import asyncio
from uuid import uuid4
import pytest
from unittest.mock import MagicMock
from sqlalchemy import select

from apps.postprocess_worker.jobs import delete_recording_objects
from packages.db.models import Base, Platform, RecordingFile, RecordingSession, Target, TelegramObject
from packages.db.session import engine, session_scope

async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

@pytest.mark.asyncio
async def test_stale_last_error_does_not_fail_deletion(monkeypatch) -> None:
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
            storage_key="recordings/test_stale/index.m3u8",
            format="hls",
            state="deleting",
        )
        session.add(rec_file)
        await session.flush()

        # Tạo 3 TelegramObject có last_error cũ
        tg_objs = [
            TelegramObject(
                storage_key=f"recordings/test_stale/seg_{i:04d}.ts",
                file_id=f"file_{i}",
                chat_id="12345",
                message_id=2000 + i,
                content_type="video/MP2T",
                state="uploaded",
                last_error="lỗi upload cũ từ tuần trước",
            )
            for i in range(3)
        ]
        session.add_all(tg_objs)
        await session.commit()

        rec_id = rec_file.id

    class FakeStorage:
        async def delete(self, *keys):
            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key.like("recordings/test_stale/%"))
                res = await session.execute(stmt)
                for o in res.scalars().all():
                    o.state = "deleted"
                    session.add(o)

    monkeypatch.setattr("apps.postprocess_worker.jobs.get_storage", lambda settings=None: FakeStorage())

    await delete_recording_objects(rec_id)

    async with session_scope() as session:
        row = (await session.execute(select(RecordingFile).where(RecordingFile.id == rec_id))).scalar_one()
        assert row.state == "deleted"
        assert row.delete_error is None
        assert row.delete_progress_done == 3

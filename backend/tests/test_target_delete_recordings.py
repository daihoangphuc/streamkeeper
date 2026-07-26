"""Deleting a target must delete its recordings too -- Telegram segments included.

Regression: DELETE /targets/{id} removed the target from the UI but left every
recording_files row (and therefore every .ts segment sitting in the Telegram chat)
untouched, while DELETE /recordings/{id} cleaned them up properly.

The fix reuses the recordings contract instead of duplicating it: flip
recording_files.state to "deleting" and let the worker delete sweeper remove the
Telegram objects. These tests pin that contract plus its guard rails -- another
watcher keeps the footage, already-deleted rows are left alone, and a recording
that finalizes *after* the delete is still caught by the orphan sweep.
"""
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import select

from apps.api.routers.targets import delete_target
from apps.postprocess_worker.jobs import orphan_sweep_once
from apps.worker.queue import finalize_queue
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope


@pytest.fixture(autouse=True)
def _drain_finalize_queue():
    """delete_target enqueues into the process-wide finalize_queue.

    That queue is a module-level singleton, so anything left behind leaks into
    other tests (test_worker_unified asserts it starts empty).
    """
    yield
    while not finalize_queue.empty():
        item = finalize_queue.get_nowait()
        finalize_queue.ack(item)
        finalize_queue.task_done()


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def _seed(watchers: int = 1, file_state: str = "active", with_file: bool = True):
    """platform + target + N watchers + one completed session (optionally with a file)."""
    async with session_scope() as session:
        platform = Platform(
            code=f"p_{uuid4().hex[:6]}",
            display_name="Platform",
            adapter_class="packages.adapters.dummy.adapter.DummyAdapter",
        )
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        user_ids = []
        for _ in range(watchers):
            user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
            session.add(user)
            await session.flush()
            session.add(UserTarget(user_id=user.id, target_id=target.id))
            user_ids.append(user.id)

        rec_session = RecordingSession(target_id=target.id, status="completed")
        session.add(rec_session)
        await session.flush()

        file_id = None
        if with_file:
            rec_file = RecordingFile(
                session_id=rec_session.id,
                storage_key=f"recordings/{uuid4().hex[:8]}/index.m3u8",
                format="hls",
                state=file_state,
            )
            session.add(rec_file)
            await session.flush()
            file_id = rec_file.id

        await session.commit()
        return target.id, user_ids, rec_session.id, file_id


async def _user(session, user_id):
    return (await session.execute(select(User).where(User.id == user_id))).scalar_one()


async def _file_state(file_id):
    async with session_scope() as session:
        row = (
            await session.execute(select(RecordingFile).where(RecordingFile.id == file_id))
        ).scalar_one()
        return row.state


@pytest.mark.asyncio
async def test_delete_target_marks_its_recordings_for_deletion() -> None:
    await _setup_db()
    target_id, users, _, file_id = await _seed()

    async with session_scope() as session:
        res = await delete_target(
            target_id, DummyRequest(), session, await _user(session, users[0])
        )

    assert res.deleting_recordings == [str(file_id)]
    # "deleting" is the handshake the worker delete sweeper polls for; it is what
    # removes the Telegram objects.
    assert await _file_state(file_id) == "deleting"


@pytest.mark.asyncio
async def test_recordings_survive_while_another_user_watches() -> None:
    """One user unwatching must never destroy footage another user still watches."""
    await _setup_db()
    target_id, users, _, file_id = await _seed(watchers=2)

    async with session_scope() as session:
        res = await delete_target(
            target_id, DummyRequest(), session, await _user(session, users[0])
        )

    assert res.deleting_recordings == []
    assert res.purged is False
    assert res.archived is False
    assert await _file_state(file_id) == "active"


@pytest.mark.asyncio
async def test_already_deleted_recordings_are_left_alone() -> None:
    await _setup_db()
    target_id, users, _, file_id = await _seed(file_state="deleted")

    async with session_scope() as session:
        res = await delete_target(
            target_id, DummyRequest(), session, await _user(session, users[0])
        )

    assert res.deleting_recordings == []
    assert await _file_state(file_id) == "deleted"


@pytest.mark.asyncio
async def test_orphan_sweep_catches_recording_finalized_after_delete() -> None:
    """A recording still running at delete time finalizes later; it must not be missed."""
    await _setup_db()
    target_id, users, rec_session_id, _ = await _seed(with_file=False)

    async with session_scope() as session:
        await delete_target(target_id, DummyRequest(), session, await _user(session, users[0]))

    # The recorder finalizes after the delete and only now writes the file row.
    async with session_scope() as session:
        late = RecordingFile(
            session_id=rec_session_id,
            storage_key=f"recordings/{uuid4().hex[:8]}/index.m3u8",
            format="hls",
            state="active",
        )
        session.add(late)
        await session.commit()
        late_id = late.id

    assert await _file_state(late_id) == "active"
    assert await orphan_sweep_once() >= 1
    assert await _file_state(late_id) == "deleting"

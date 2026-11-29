"""Delete must really delete.

Regression: "Stop recording" pauses the target row, delete only removed the
user<->target link, and adding the same username reused that row -- so a freshly
added target appeared as **Paused**. These tests pin the fixed behaviour:

* no recording history  -> the target row is purged;
* with recording history -> the row is archived (recordings survive), hidden from
  the API and skipped by the poller;
* re-adding a username always comes back **active** and clean.
"""
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from sqlalchemy import exists, select

from apps.api.routers.targets import (
    create_target,
    delete_target,
    list_targets,
    stop_target_recording,
)
from apps.api.schemas import TargetCreate
from packages.db.models import Base, Platform, RecordingSession, Target, User, UserTarget
from packages.db.session import engine, session_scope


class DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "en"


async def _setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def _seed(with_session: bool = False, paused: bool = False):
    """Create platform + user + target (optionally with recording history)."""
    async with session_scope() as session:
        platform = Platform(
            code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy"
        )
        session.add(platform)
        await session.flush()

        user = User(email=f"u_{uuid4().hex[:6]}@ex.com", api_key_hash=uuid4().hex)
        target = Target(
            platform_id=platform.id,
            external_username=f"chan_{uuid4().hex[:6]}",
            status="paused" if paused else "active",
            consecutive_failures=3 if paused else 0,
            metadata_json={"room_id": "stale-room", "last_error": "boom"},
        )
        session.add_all([user, target])
        await session.flush()
        session.add(UserTarget(user_id=user.id, target_id=target.id))
        if with_session:
            session.add(RecordingSession(target_id=target.id, status="completed"))
        await session.commit()
        return platform.code, user.id, target.id, target.external_username


async def _user(session, user_id):
    return (await session.execute(select(User).where(User.id == user_id))).scalar_one()


@pytest.mark.asyncio
async def test_delete_purges_target_without_history() -> None:
    await _setup_db()
    _, user_id, target_id, _ = await _seed()

    async with session_scope() as session:
        res = await delete_target(target_id, DummyRequest(), session, await _user(session, user_id))

    assert res.purged is True
    assert res.archived is False

    async with session_scope() as session:
        assert (
            await session.execute(select(Target).where(Target.id == target_id))
        ).scalar_one_or_none() is None
        assert (
            await session.execute(select(UserTarget).where(UserTarget.target_id == target_id))
        ).first() is None


@pytest.mark.asyncio
async def test_delete_archives_target_that_has_recordings() -> None:
    await _setup_db()
    _, user_id, target_id, _ = await _seed(with_session=True, paused=True)

    # A target that was live when it got deleted used to keep is_live=True
    # forever (archived rows are never polled again), making /system report it
    # as live while the overview correctly excluded it.
    async with session_scope() as session:
        row = (await session.execute(select(Target).where(Target.id == target_id))).scalar_one()
        row.is_live = True

    async with session_scope() as session:
        res = await delete_target(target_id, DummyRequest(), session, await _user(session, user_id))

    assert res.purged is False
    assert res.archived is True

    async with session_scope() as session:
        row = (await session.execute(select(Target).where(Target.id == target_id))).scalar_one()
        # Row survives for the recordings, but carries no state any more.
        assert row.status == "archived"
        assert row.is_live is False
        assert row.consecutive_failures == 0
        assert row.last_checked_at is None
        assert "room_id" not in (row.metadata_json or {})
        # Recordings are never touched by deleting a target.
        assert (
            await session.execute(
                select(RecordingSession).where(RecordingSession.target_id == target_id)
            )
        ).first() is not None
        # And the poller's filter (active + watched by someone) no longer sees it.
        watched = exists().where(UserTarget.target_id == Target.id)
        pollable = (
            await session.execute(
                select(Target.id).where(Target.status == "active", watched)
            )
        ).scalars().all()
        assert target_id not in pollable


@pytest.mark.asyncio
async def test_archived_target_is_hidden_from_list() -> None:
    await _setup_db()
    _, user_id, target_id, _ = await _seed(with_session=True)

    async with session_scope() as session:
        await delete_target(target_id, DummyRequest(), session, await _user(session, user_id))

    async with session_scope() as session:
        rows = await list_targets(DummyRequest(), session, await _user(session, user_id))
    assert [r for r in rows if str(r.id) == str(target_id)] == []


@pytest.mark.asyncio
async def test_stop_then_delete_then_readd_is_active_again() -> None:
    """The exact reported flow: stop recording -> delete -> add the same username."""
    await _setup_db()
    platform_code, user_id, target_id, username = await _seed(with_session=True)

    async with session_scope() as session:
        await stop_target_recording(target_id, DummyRequest(), session, await _user(session, user_id))

    async with session_scope() as session:
        row = (await session.execute(select(Target).where(Target.id == target_id))).scalar_one()
        assert row.status == "paused"  # pre-condition of the bug

    async with session_scope() as session:
        await delete_target(target_id, DummyRequest(), session, await _user(session, user_id))

    async with session_scope() as session:
        created = await create_target(
            TargetCreate(platform=platform_code, username=username),
            DummyRequest(),
            session,
            await _user(session, user_id),
        )

    assert created.status == "active"

    async with session_scope() as session:
        row = (
            await session.execute(
                select(Target).where(Target.external_username == username)
            )
        ).scalar_one()
        assert row.status == "active"
        assert row.consecutive_failures == 0
        assert "room_id" not in (row.metadata_json or {})


@pytest.mark.asyncio
async def test_readd_with_at_prefix_reuses_same_row() -> None:
    await _setup_db()
    platform_code, user_id, _, username = await _seed()

    async with session_scope() as session:
        created = await create_target(
            TargetCreate(platform=platform_code, username=f"@{username}"),
            DummyRequest(),
            session,
            await _user(session, user_id),
        )
    assert created.username == username

    async with session_scope() as session:
        rows = (
            await session.execute(
                select(Target).where(Target.external_username == username)
            )
        ).scalars().all()
    assert len(rows) == 1

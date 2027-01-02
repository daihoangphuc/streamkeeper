"""Regression tests for the 2027-01-02 QueuePool exhaustion incident.

Prod evidence: pool 4+4, sqlalchemy TimeoutError after 10s on seek-hint,
upload-segment, SSE snapshot and playback-qoe while the user opened three
recordings during active node uploads. Handlers must release the pool
connection before Telegram IO, and pool exhaustion must degrade to
503/204 instead of 500.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import TimeoutError as SATimeoutError
from sqlalchemy.ext.asyncio import create_async_engine

from packages.db.session import is_pool_timeout_error


def test_is_pool_timeout_error() -> None:
    assert is_pool_timeout_error(SATimeoutError("QueuePool limit reached"))
    assert not is_pool_timeout_error(ValueError("nope"))


@pytest.mark.asyncio
async def test_small_pool_exhaustion_raises_pool_timeout(tmp_path) -> None:
    """Holding the only connection (slow IO) starves the next checkout."""
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{tmp_path}/pool.db",
        pool_size=1,
        max_overflow=0,
        pool_timeout=0.2,
    )
    try:
        async with engine.connect() as held:
            await held.execute(text("SELECT 1"))
            with pytest.raises(SATimeoutError):
                async with engine.connect() as starved:
                    await starved.execute(text("SELECT 1"))
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_release_pool_connection_expunges_and_commits() -> None:
    from apps.api.routers.recordings import _release_pool_connection

    session = SimpleNamespace(expunge=lambda row: None, commit=AsyncMock())
    expunged: list[object] = []
    session.expunge = expunged.append
    row = object()
    await _release_pool_connection(session, row)  # type: ignore[arg-type]
    assert expunged == [row]
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
async def test_seek_hint_degrades_to_204_on_pool_timeout(monkeypatch) -> None:
    from apps.api.routers import recordings

    async def _boom(*_args, **_kwargs):
        raise SATimeoutError("QueuePool limit of size 4 overflow 4 reached")

    monkeypatch.setattr(recordings, "_owned_recording", _boom)
    request = SimpleNamespace(state=SimpleNamespace(lang="en"))
    user = SimpleNamespace(is_suspended=False)
    resp = await recordings.seek_hint(
        uuid4(), request, time_seconds=10.0, session=object(), user=user
    )
    assert resp.status_code == 204


@pytest.mark.asyncio
async def test_playback_qoe_degrades_to_204_on_pool_timeout(monkeypatch) -> None:
    from apps.api.routers import recordings

    async def _boom(*_args, **_kwargs):
        raise SATimeoutError("QueuePool limit of size 4 overflow 4 reached")

    monkeypatch.setattr(recordings, "_owned_recording", _boom)
    request = SimpleNamespace(state=SimpleNamespace(lang="en"), headers={})
    user = SimpleNamespace(is_suspended=False)
    resp = await recordings.playback_qoe(
        uuid4(), request, session=object(), user=user
    )
    assert resp.status_code == 204


@pytest.mark.asyncio
async def test_pool_timeout_handler_returns_503_retry_after() -> None:
    from apps.api.main import _pool_timeout_handler

    resp = await _pool_timeout_handler(
        SimpleNamespace(), SATimeoutError("QueuePool limit reached")
    )
    assert resp.status_code == 503
    assert resp.headers["Retry-After"] == "2"


@pytest.mark.asyncio
async def test_concurrent_checkouts_after_release_do_not_starve(tmp_path) -> None:
    """Release-before-IO pattern: many tasks, pool of 2, slow IO outside DB."""
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{tmp_path}/pool2.db",
        pool_size=2,
        max_overflow=0,
        pool_timeout=2,
    )
    try:
        async def worker() -> None:
            async with engine.connect() as conn:
                await conn.execute(text("SELECT 1"))
                await conn.commit()  # release before slow IO
            await asyncio.sleep(0.05)  # simulated Telegram IO, no conn held

        await asyncio.wait_for(
            asyncio.gather(*(worker() for _ in range(16))), timeout=5
        )
    finally:
        await engine.dispose()

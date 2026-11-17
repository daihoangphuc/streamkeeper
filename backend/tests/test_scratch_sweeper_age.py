"""Regression test: scratch sweeper must use each directory's own mtime age.

Before the fix the second pass reused the `age` left over from the LAST iteration
of the first pass, so a freshly-failed recording could be deleted as if it were
hours old (losing the last copy of its footage).
"""
from __future__ import annotations

import asyncio
import os
import time
from uuid import uuid4

import pytest

from apps.postprocess_worker import finalize as finalize_module
from packages.db.models import Base, Platform, RecordingSession, Target
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


class _StopLoop(Exception):
    """Raised by the fake sleep to break the sweeper's infinite loop."""


class _OneShotAsyncio:
    """Delegate to real asyncio, but stop the loop after one sweep and pin listdir order."""

    def __init__(self, names: list[str]) -> None:
        self._real = asyncio
        self._names = names
        self.sleeps = 0

    async def sleep(self, _seconds) -> None:
        self.sleeps += 1
        if self.sleeps >= 2:
            raise _StopLoop

    async def to_thread(self, func, *args, **kwargs):
        if func is os.listdir:
            return list(self._names)
        return await self._real.to_thread(func, *args, **kwargs)


@pytest.mark.asyncio
async def test_scratch_sweeper_keeps_fresh_failed_session(monkeypatch, tmp_path) -> None:
    await _setup_db()

    # Two failed sessions: one fresh (10h) and one old (100h). The last one in
    # listdir order used to leak its age onto every candidate in the second pass.
    fresh_id, old_id = uuid4(), uuid4()
    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="P", adapter_class="dummy")
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username=f"u_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()
        for sid in (fresh_id, old_id):
            session.add(RecordingSession(id=sid, target_id=target.id, status="failed"))

    root = tmp_path / "scratch"
    root.mkdir()
    for sid, hours in ((fresh_id, 10), (old_id, 100)):
        d = root / str(sid)
        d.mkdir()
        ts = time.time() - hours * 3600
        os.utime(d, (ts, ts))

    settings = finalize_module.get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(root))
    monkeypatch.setattr(settings, "scratch_max_age_hours", 0.0)
    monkeypatch.setattr(settings, "scratch_failed_max_age_hours", 48.0)
    monkeypatch.setattr(finalize_module, "asyncio", _OneShotAsyncio([str(fresh_id), str(old_id)]))

    with pytest.raises(_StopLoop):
        await finalize_module.scratch_sweeper_loop()

    # Fresh failure (10h < 48h) must survive; only the 100h-old scratch is reaped.
    assert (root / str(fresh_id)).is_dir()
    assert not (root / str(old_id)).exists()

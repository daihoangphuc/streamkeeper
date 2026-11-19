"""Regression: finished sessions must release their stop flag without losing live ones."""
from __future__ import annotations

import asyncio
import uuid

import pytest

from apps.recorder_worker import main as recorder_main


@pytest.fixture(autouse=True)
def _clean_flags():
    recorder_main._stop_flags.clear()
    yield
    recorder_main._stop_flags.clear()


@pytest.mark.asyncio
async def test_prune_removes_only_finished_session_flags():
    async def noop():
        return None

    done = asyncio.create_task(noop())
    await done
    live = asyncio.create_task(asyncio.sleep(10))
    sid_done, sid_live = uuid.uuid4(), uuid.uuid4()
    try:
        running = {done: sid_done, live: sid_live}
        recorder_main._stop_flags.update([sid_done, sid_live])

        recorder_main._prune_finished(running)

        assert running == {live: sid_live}
        assert sid_done not in recorder_main._stop_flags
        # A stop request for a still-running session must survive pruning.
        assert sid_live in recorder_main._stop_flags
    finally:
        live.cancel()
        await asyncio.gather(live, return_exceptions=True)


@pytest.mark.asyncio
async def test_repeated_prune_keeps_live_flags():
    live = asyncio.create_task(asyncio.sleep(10))
    sid = uuid.uuid4()
    try:
        running = {live: sid}
        recorder_main._stop_flags.add(sid)
        for _ in range(5):
            recorder_main._prune_finished(running)
            assert sid in recorder_main._stop_flags
        assert running == {live: sid}
    finally:
        live.cancel()
        await asyncio.gather(live, return_exceptions=True)

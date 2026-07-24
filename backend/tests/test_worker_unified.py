"""Test unified worker entrypoint & in-process finalize queue."""
import asyncio

import pytest

from apps.worker.queue import finalize_queue


@pytest.mark.asyncio
async def test_finalize_queue_in_process():
    assert isinstance(finalize_queue, asyncio.Queue)
    assert finalize_queue.empty()
    await finalize_queue.put("test_session_id_123")
    assert finalize_queue.qsize() == 1
    item = await finalize_queue.get()
    assert item == "test_session_id_123"

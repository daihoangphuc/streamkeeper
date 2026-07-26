from uuid import uuid4

import pytest

from apps.api.routers.events import SSEBroadcaster


@pytest.mark.asyncio
async def test_sse_droppable_events():
    broadcaster = SSEBroadcaster()
    user_id = uuid4()

    # 1. Subscribe to create a queue
    q = broadcaster.subscribe(user_id)
    assert q.maxsize == 32

    # 2. Fill the queue up to maxsize (32)
    for i in range(32):
        broadcaster._enqueue(q, f"event_{i}", "session.started", user_id)

    assert q.full()
    assert q in broadcaster._subscribers

    # 3. Queue full + session.progress -> drop, subscriber STILL connected
    broadcaster._enqueue(q, "progress_event", "session.progress", user_id)
    assert q in broadcaster._subscribers

    # 4. Queue full + session.upload_progress -> drop, subscriber STILL connected
    broadcaster._enqueue(q, "upload_progress_event", "session.upload_progress", user_id)
    assert q in broadcaster._subscribers

    # 5. Queue full + session.completed -> subscriber DISCONNECTED
    broadcaster._enqueue(q, "completed_event", "session.completed", user_id)
    assert q not in broadcaster._subscribers

    # Cleanup broadcaster task if any
    await broadcaster.shutdown()

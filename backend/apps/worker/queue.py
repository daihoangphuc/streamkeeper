"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio
import os


class FinalizeQueue(asyncio.Queue[str]):
    """Bounded queue with process-local deduplication."""
    def __init__(self, maxsize: int = 32) -> None:
        super().__init__(maxsize=maxsize)
        self._queued: set[str] = set()

    async def put_unique(self, session_id: str) -> bool:
        session_id = str(session_id)
        if session_id in self._queued:
            return False
        self._queued.add(session_id)
        try:
            await super().put(session_id)
            return True
        except BaseException:
            # Reserve before the await so simultaneous producers in this event
            # loop cannot both enqueue.  Undo the reservation on cancellation
            # or a failed put so retries remain possible.
            self._queued.discard(session_id)
            raise

    def ack(self, session_id: str) -> None:
        self._queued.discard(str(session_id))

finalize_queue = FinalizeQueue(int(os.environ.get("FINALIZE_QUEUE_MAXSIZE", "32")))

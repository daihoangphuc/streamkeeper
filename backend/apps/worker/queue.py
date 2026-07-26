"""In-process queue for post-processing jobs."""
from __future__ import annotations

import asyncio
import os


class FinalizeQueue(asyncio.Queue[tuple[str, str] | str]):
    """Bounded queue with process-local deduplication."""
    def __init__(self, maxsize: int = 32) -> None:
        super().__init__(maxsize=maxsize)
        self._queued: set[tuple[str, str]] = set()

    def _normalize_key(
        self, kind_or_id: str | tuple[str, str], id_val: str | None = None
    ) -> tuple[tuple[str, str], tuple[str, str] | str]:
        if isinstance(kind_or_id, tuple):
            k, i = str(kind_or_id[0]), str(kind_or_id[1])
            return (k, i), (k, i)
        if id_val is not None:
            k, i = str(kind_or_id), str(id_val)
            return (k, i), (k, i)
        s = str(kind_or_id)
        return ("finalize", s), s

    async def put_unique(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> bool:
        key, item = self._normalize_key(kind_or_id, id_val)
        if key in self._queued:
            return False
        self._queued.add(key)
        try:
            await super().put(item)
            return True
        except BaseException:
            # Reserve before the await so simultaneous producers in this event
            # loop cannot both enqueue.  Undo the reservation on cancellation
            # or a failed put so retries remain possible.
            self._queued.discard(key)
            raise

    def ack(self, kind_or_id: str | tuple[str, str], id_val: str | None = None) -> None:
        key, _ = self._normalize_key(kind_or_id, id_val)
        self._queued.discard(key)

finalize_queue = FinalizeQueue(int(os.environ.get("FINALIZE_QUEUE_MAXSIZE", "32")))


"""Thread-safe in-memory ring buffer for live application logs.

The structlog pipeline writes JSON lines to stdout (consumed by ``docker logs``).
This hub mirrors the *already masked* log events into a bounded deque so the
admin-only ``/api/v1/system/logs`` SSE endpoint can stream them to the dashboard
without reading files, touching the Docker socket, or shipping a log shipper.

Design constraints (1 CPU / 1 GB VPS):
- fixed capacity, oldest entries are dropped automatically;
- publishing is O(1) and lock-guarded, so it is safe from any worker thread;
- readers use monotonically increasing sequence numbers (no expensive scans
  of a growing list); subscribers get one bounded Event that is explicitly
  unregistered on disconnect (no 0.4s busy-poll, no unbounded queues);
- logging must never break the application, so :meth:`publish` is defensive.
"""
from __future__ import annotations

import asyncio
import threading
from collections import deque
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True, slots=True)
class LogEntry:
    seq: int
    ts: str
    level: str
    event: str
    fields: dict[str, Any]


@dataclass(frozen=True, slots=True)
class LogWaiter:
    """One SSE subscriber's wake-up signal, bound to its event loop."""
    loop: asyncio.AbstractEventLoop
    event: asyncio.Event


class LogHub:
    """Bounded store of recent structlog events, keyed by a monotonic sequence."""

    def __init__(self, capacity: int = 1000) -> None:
        self._capacity = max(1, capacity)
        self._entries: deque[LogEntry] = deque(maxlen=self._capacity)
        self._lock = threading.Lock()
        self._seq = 0
        self._waiters: set[LogWaiter] = set()

    @property
    def capacity(self) -> int:
        return self._capacity

    def publish(self, *, ts: str, level: str, event: str, fields: dict[str, Any]) -> None:
        with self._lock:
            self._seq += 1
            self._entries.append(
                LogEntry(seq=self._seq, ts=ts, level=level, event=event, fields=fields)
            )
            waiters = tuple(self._waiters)
        # publish() is sync and may be called from a structlog worker thread;
        # schedule the wake-up on each subscriber's own loop (coalesced: many
        # publishes before the subscriber clears its Event cause one wake-up).
        for waiter in waiters:
            try:
                waiter.loop.call_soon_threadsafe(waiter.event.set)
            except RuntimeError:  # loop already closed / client disconnected
                with self._lock:
                    self._waiters.discard(waiter)

    def subscribe(self) -> LogWaiter:
        waiter = LogWaiter(asyncio.get_running_loop(), asyncio.Event())
        with self._lock:
            self._waiters.add(waiter)
        return waiter

    def unsubscribe(self, waiter: LogWaiter) -> None:
        with self._lock:
            self._waiters.discard(waiter)

    def current_seq(self) -> int:
        with self._lock:
            return self._seq

    def since(self, seq: int, limit: int = 200) -> list[LogEntry]:
        """Return at most ``limit`` entries with ``entry.seq > seq`` (oldest first)."""
        with self._lock:
            return [entry for entry in self._entries if entry.seq > seq][:limit]

    def snapshot(self, limit: int = 100) -> tuple[int, list[LogEntry]]:
        """Return ``(seq, last_entries)`` so a new subscriber can get backlog."""
        with self._lock:
            entries = list(self._entries)[-limit:]
            return self._seq, entries


# One process-wide hub. The API process owns it; log lines emitted by the
# unified worker live in that process and are not visible here (see docs).
log_hub = LogHub()

"""Event-driven log stream: ordering, heartbeat, wakeups and cleanup."""
from __future__ import annotations

import asyncio
import json
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from apps.api.routers import system as system_module
from packages.core.log_hub import LogHub


def _publish(hub: LogHub, event: str) -> None:
    hub.publish(ts="2026-01-01T00:00:00Z", level="INFO", event=event, fields={})


@pytest.mark.asyncio
async def test_burst_publishes_coalesce_into_one_wakeup():
    hub = LogHub()
    waiter = hub.subscribe()
    for i in range(5):
        await asyncio.to_thread(_publish, hub, f"evt-{i}")
    await asyncio.wait_for(waiter.event.wait(), 1)
    assert [e.event for e in hub.since(0, 100)] == [f"evt-{i}" for i in range(5)]
    waiter.event.clear()
    assert not waiter.event.is_set()
    hub.unsubscribe(waiter)
    assert hub._waiters == set()


@pytest.mark.asyncio
async def test_stream_preserves_order_and_unsubscribes_on_disconnect(monkeypatch):
    hub = LogHub(capacity=50)
    monkeypatch.setattr(system_module, "log_hub", hub)
    monkeypatch.setattr(
        system_module,
        "_authenticate_log_ticket",
        AsyncMock(return_value=SimpleNamespace(id=uuid.uuid4())),
    )
    state = {"disconnected": False}

    async def is_disconnected():
        return state["disconnected"]

    request = SimpleNamespace(is_disconnected=is_disconnected)
    response = await system_module.stream_logs(request, "u", "e", "s", level="DEBUG", q="")
    iterator = response.body_iterator
    hello = await asyncio.wait_for(iterator.__anext__(), 1)
    assert json.loads(hello[6:])["type"] == "hello"

    for name in ("alpha", "beta", "gamma"):
        _publish(hub, name)
    frames = [await asyncio.wait_for(iterator.__anext__(), 1) for _ in range(3)]
    assert [json.loads(frame[6:])["event"] for frame in frames] == ["alpha", "beta", "gamma"]

    assert hub._waiters  # still subscribed while connected
    state["disconnected"] = True
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(iterator.__anext__(), 1)
    assert hub._waiters == set()  # cleaned up on disconnect


@pytest.mark.asyncio
async def test_heartbeat_is_still_emitted(monkeypatch):
    hub = LogHub(capacity=50)
    monkeypatch.setattr(system_module, "log_hub", hub)
    monkeypatch.setattr(
        system_module,
        "_authenticate_log_ticket",
        AsyncMock(return_value=SimpleNamespace(id=uuid.uuid4())),
    )
    times = iter([100.0, 130.0])
    monkeypatch.setattr(system_module, "_monotonic", lambda: next(times, 130.0))
    request = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    response = await system_module.stream_logs(request, "u", "e", "s", level="DEBUG", q="")
    iterator = response.body_iterator
    await iterator.__anext__()  # hello (generator starts, subscription active)
    _publish(hub, "wake")  # avoid waiting the real 15s timeout
    await iterator.__anext__()  # wake event
    beat = await asyncio.wait_for(iterator.__anext__(), 1)
    assert beat.startswith(": keep-alive")
    await iterator.aclose()
    assert hub._waiters == set()


@pytest.mark.asyncio
async def test_log_published_between_subscribe_and_snapshot_is_delivered(monkeypatch):
    """Reviewer repro: publish right after the snapshot, then stay silent.

    The old code snapshotted before subscribing, so this entry had seq > cursor
    but never set the subscriber's Event -- it was only delivered if another
    log happened to arrive later.
    """
    hub = LogHub(capacity=50)
    real_snapshot = hub.snapshot

    def snapshot_then_publish(limit=100):
        result = real_snapshot(limit=limit)
        _publish(hub, "gap-log")
        return result

    monkeypatch.setattr(hub, "snapshot", snapshot_then_publish)
    monkeypatch.setattr(system_module, "log_hub", hub)
    monkeypatch.setattr(
        system_module,
        "_authenticate_log_ticket",
        AsyncMock(return_value=SimpleNamespace(id=uuid.uuid4())),
    )
    request = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    response = await system_module.stream_logs(request, "u", "e", "s", level="DEBUG", q="")
    iterator = response.body_iterator

    hello = await asyncio.wait_for(iterator.__anext__(), 1)
    assert json.loads(hello[6:])["type"] == "hello"

    events: list[str] = []
    for _ in range(4):
        frame = await asyncio.wait_for(iterator.__anext__(), 1)
        if frame.startswith("data: "):
            payload = json.loads(frame[6:])
            if "event" in payload:
                events.append(payload["event"])
        if "gap-log" in events:
            break
    assert events == ["gap-log"]
    await iterator.aclose()
    assert hub._waiters == set()

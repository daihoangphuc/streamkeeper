"""Phase-2 audit fixes: durable finalize retry + BEGIN IMMEDIATE helpers.

Pure-logic tests only (no DB rows, no network): backoff/jitter bounds,
next_retry_at computation, sweeper predicate, queue queued-vs-running
dedup expiry, and the SQLite-busy transaction retry helper.
"""
from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.exc import OperationalError

from apps.postprocess_worker.finalize import (
    compute_next_retry_at,
    finalize_retry_backoff_seconds,
    is_finalize_infra_error,
)
from apps.postprocess_worker.reconcile import finalize_sweep_decision
from apps.worker.queue import FinalizeQueue
from packages.db.session import is_sqlite_busy_error, retry_on_sqlite_busy

NOW = datetime(2027, 1, 1, 12, 0, tzinfo=UTC)


# --- backoff + jitter -------------------------------------------------------


def test_backoff_doubles_per_attempt_without_jitter() -> None:
    delays = [
        finalize_retry_backoff_seconds(attempt, 30.0, jitter_ratio=0.0)
        for attempt in range(0, 5)
    ]
    assert delays == [30.0, 60.0, 120.0, 240.0, 480.0]


def test_backoff_caps_at_max_delay() -> None:
    assert (
        finalize_retry_backoff_seconds(20, 30.0, cap_seconds=1800.0, jitter_ratio=0.0)
        == 1800.0
    )
    # Huge retry_count must not overflow.
    assert (
        finalize_retry_backoff_seconds(10_000, 30.0, cap_seconds=1800.0, jitter_ratio=0.0)
        == 1800.0
    )


def test_backoff_jitter_bounds() -> None:
    # rand()=0 -> -25%, rand()=1 -> +25%, rand()=0.5 -> exact.
    assert finalize_retry_backoff_seconds(1, 30.0, rand=lambda: 0.0) == pytest.approx(45.0)
    assert finalize_retry_backoff_seconds(1, 30.0, rand=lambda: 1.0) == pytest.approx(75.0)
    assert finalize_retry_backoff_seconds(1, 30.0, rand=lambda: 0.5) == pytest.approx(60.0)
    for attempt in range(1, 8):
        raw = min(1800.0, 30.0 * 2**attempt)
        low = finalize_retry_backoff_seconds(attempt, 30.0, rand=lambda: 0.0)
        high = finalize_retry_backoff_seconds(attempt, 30.0, rand=lambda: 1.0)
        assert low == pytest.approx(raw * 0.75)
        assert high == pytest.approx(raw * 1.25)


def test_backoff_zero_base_and_clamped_jitter() -> None:
    assert finalize_retry_backoff_seconds(3, 0.0) == 0.0
    # jitter_ratio is clamped to <=0.9 so delay can never go negative.
    assert finalize_retry_backoff_seconds(1, 30.0, jitter_ratio=5.0, rand=lambda: 0.0) > 0


def test_compute_next_retry_at() -> None:
    assert compute_next_retry_at(NOW, 90) == NOW + timedelta(seconds=90)
    # Naive input is assumed UTC; negative delay clamps to now.
    naive = datetime(2027, 1, 1, 12, 0)
    assert compute_next_retry_at(naive, 60) == NOW + timedelta(seconds=60)
    assert compute_next_retry_at(NOW, -5) == NOW


def test_infra_error_classification() -> None:
    assert is_finalize_infra_error(TimeoutError("slow"))
    assert is_finalize_infra_error(ConnectionError("reset"))
    assert is_finalize_infra_error(
        OperationalError("SELECT 1", {}, Exception("database is locked"))
    )
    assert not is_finalize_infra_error(ValueError("bad manifest"))
    assert not is_finalize_infra_error(RuntimeError("no segments"))


# --- sweeper predicate ------------------------------------------------------


def _decision(**overrides) -> str:
    kwargs = dict(
        status="finalizing",
        next_retry_at=NOW - timedelta(seconds=1),
        progress_updated_at=None,
        reference_at=NOW - timedelta(hours=1),
        now=NOW,
        stale_seconds=300.0,
        max_finalizing_hours=12.0,
    )
    kwargs.update(overrides)
    return finalize_sweep_decision(**kwargs)


def test_sweep_due_retry_with_released_lease_enqueues() -> None:
    assert _decision() == "enqueue"


def test_sweep_fresh_lease_never_enqueues_even_when_due() -> None:
    assert _decision(progress_updated_at=NOW - timedelta(seconds=10)) == "skip"


def test_sweep_future_retry_not_requeued_early_flood_wait() -> None:
    assert _decision(next_retry_at=NOW + timedelta(hours=2)) == "skip"
    # Even with a dead lease, the flood-wait deadline wins.
    assert (
        _decision(
            next_retry_at=NOW + timedelta(hours=2),
            progress_updated_at=NOW - timedelta(hours=1),
        )
        == "skip"
    )


def test_sweep_legacy_row_without_schedule_and_dead_lease_enqueues() -> None:
    assert _decision(next_retry_at=None) == "enqueue"
    assert (
        _decision(next_retry_at=None, progress_updated_at=NOW - timedelta(seconds=301))
        == "enqueue"
    )
    # ...but not while the lease is fresh.
    assert (
        _decision(next_retry_at=None, progress_updated_at=NOW - timedelta(seconds=5))
        == "skip"
    )


def test_sweep_due_retry_with_stale_lease_enqueues() -> None:
    assert _decision(progress_updated_at=NOW - timedelta(seconds=600)) == "enqueue"


def test_sweep_gives_up_past_max_finalizing_hours() -> None:
    assert _decision(reference_at=NOW - timedelta(hours=13)) == "give_up"
    # Unknown reference time never gives up.
    assert _decision(reference_at=None) == "enqueue"
    # Fresh lease still wins over give-up (attempt in flight owns it).
    assert (
        _decision(
            reference_at=NOW - timedelta(hours=13),
            progress_updated_at=NOW - timedelta(seconds=10),
        )
        == "skip"
    )


def test_sweep_non_finalizing_skips() -> None:
    assert _decision(status="recording") == "skip"
    assert _decision(status="completed") == "skip"


def test_sweep_naive_datetimes_treated_as_utc() -> None:
    assert (
        _decision(
            next_retry_at=datetime(2027, 1, 1, 11, 0),
            reference_at=datetime(2027, 1, 1, 11, 0),
        )
        == "enqueue"
    )


# --- queue queued vs running dedup ------------------------------------------


def test_queue_queued_key_never_expires_but_running_does() -> None:
    async def scenario() -> None:
        queue = FinalizeQueue(maxsize=4)
        assert await queue.put_unique("finalize", "s1") is True
        # A job waiting far beyond queue_stale_key_seconds (default 3600)
        # must NOT be duplicated: it is still in the asyncio queue.
        queue._queued[("finalize", "s1")] = time.monotonic() - 100_000
        assert queue.is_held("finalize", "s1") is True
        assert await queue.put_unique("finalize", "s1") is False

        queue.mark_running("finalize", "s1")
        assert ("finalize", "s1") not in queue._queued
        assert queue.is_held("finalize", "s1") is True
        # Running without touch beyond the stale window: key self-heals.
        queue._running[("finalize", "s1")] = time.monotonic() - 100_000
        assert queue.is_held("finalize", "s1") is False
        assert await queue.put_unique("finalize", "s1") is True

        # ack clears both states.
        queue.mark_running("finalize", "s1")
        queue.ack("finalize", "s1")
        assert queue.is_held("finalize", "s1") is False

    asyncio.run(scenario())


def test_queue_full_does_not_hold_key() -> None:
    async def scenario() -> None:
        queue = FinalizeQueue(maxsize=1)
        assert await queue.put_unique("finalize", "a") is True
        assert await queue.put_unique("finalize", "b") is False
        # Distinguishable from dedup: "b" is not held, so a sweeper retry
        # after the queue drains will succeed.
        assert queue.is_held("finalize", "b") is False
        assert queue.is_held("finalize", "a") is True

    asyncio.run(scenario())


# --- sqlite busy retry helper -----------------------------------------------


def _busy_error() -> OperationalError:
    return OperationalError("UPDATE t SET x=1", {}, Exception("database is locked"))


def test_is_sqlite_busy_error() -> None:
    assert is_sqlite_busy_error(_busy_error())
    assert is_sqlite_busy_error(
        OperationalError("SELECT 1", {}, Exception("database table is locked"))
    )
    assert not is_sqlite_busy_error(
        OperationalError("SELECT 1", {}, Exception("no such table: x"))
    )
    assert not is_sqlite_busy_error(ValueError("database is locked"))


def test_retry_on_sqlite_busy_recovers() -> None:
    calls = 0
    sleeps: list[float] = []

    async def factory() -> str:
        nonlocal calls
        calls += 1
        if calls < 3:
            raise _busy_error()
        return "ok"

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    result = asyncio.run(
        retry_on_sqlite_busy(factory, sleep=fake_sleep, rand=lambda: 0.5)
    )
    assert result == "ok"
    assert calls == 3
    assert len(sleeps) == 2
    assert sleeps[1] > sleeps[0]  # backoff grows


def test_retry_on_sqlite_busy_does_not_retry_other_errors() -> None:
    calls = 0

    async def factory() -> None:
        nonlocal calls
        calls += 1
        raise ValueError("boom")

    with pytest.raises(ValueError):
        asyncio.run(retry_on_sqlite_busy(factory, sleep=lambda _: asyncio.sleep(0)))
    assert calls == 1


def test_retry_on_sqlite_busy_exhausts_attempts() -> None:
    calls = 0

    async def factory() -> None:
        nonlocal calls
        calls += 1
        raise _busy_error()

    with pytest.raises(OperationalError):
        asyncio.run(
            retry_on_sqlite_busy(
                factory, attempts=3, sleep=lambda _: asyncio.sleep(0)
            )
        )
    assert calls == 3

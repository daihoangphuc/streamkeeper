"""Phase-2 audit fixes: recorder claim/rendition/FFmpeg-slot resilience and
poller timeout/isolation/incremental-open/SQL due pre-filter.

Pure-logic tests for the small helpers; no DB or subprocess integration.
"""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from apps.poller import main as poller
from apps.recorder_worker import main as recorder


# --- Recorder: claim-loop backoff -------------------------------------------

def test_claim_backoff_grows_and_caps():
    assert recorder._claim_backoff_seconds(0) == 0
    assert [recorder._claim_backoff_seconds(n) for n in (1, 2, 3, 4, 5)] == [
        2, 4, 8, 16, 32,
    ]
    assert recorder._claim_backoff_seconds(6) == 60  # capped
    assert recorder._claim_backoff_seconds(100) == 60


# --- Recorder: rendition no-progress limit -----------------------------------

def test_no_progress_streak_resets_on_segment():
    streak = 0
    for _ in range(3):
        streak = recorder._update_no_progress_streak(streak, produced_segment=False)
    assert streak == 3
    # A healthy live producing segments is never cut by the limit.
    assert recorder._update_no_progress_streak(streak, produced_segment=True) == 0


def test_no_progress_limit_default_and_config():
    assert recorder._rendition_no_progress_limit(SimpleNamespace()) == 10
    cfg = SimpleNamespace(recorder_rendition_no_progress_max_rounds=3)
    assert recorder._rendition_no_progress_limit(cfg) == 3
    bad = SimpleNamespace(recorder_rendition_no_progress_max_rounds="junk")
    assert recorder._rendition_no_progress_limit(bad) == 10
    zero = SimpleNamespace(recorder_rendition_no_progress_max_rounds=0)
    assert recorder._rendition_no_progress_limit(zero) == 1
    assert recorder._no_progress_exhausted(9, 10) is False
    assert recorder._no_progress_exhausted(10, 10) is True


def test_rendition_retry_backoff_grows_and_caps():
    assert recorder._rendition_retry_backoff_seconds(0) == 0
    assert [recorder._rendition_retry_backoff_seconds(n) for n in (1, 2, 3)] == [2, 4, 8]
    assert recorder._rendition_retry_backoff_seconds(50) == 60


# --- Recorder: FFmpeg slot cap ------------------------------------------------

def test_ffmpeg_slot_limit_clamped_to_four():
    assert recorder._ffmpeg_slot_limit(SimpleNamespace()) == 4
    assert recorder._ffmpeg_slot_limit(
        SimpleNamespace(recorder_ffmpeg_max_concurrent_sessions=2)
    ) == 2
    # Even a raised setting cannot exceed the 1 GB RAM hard cap.
    assert recorder._ffmpeg_slot_limit(
        SimpleNamespace(recorder_ffmpeg_max_concurrent_sessions=8)
    ) == 4
    assert recorder._ffmpeg_slot_limit(
        SimpleNamespace(recorder_ffmpeg_max_concurrent_sessions=0)
    ) == 1
    assert recorder._ffmpeg_slot_limit(
        SimpleNamespace(recorder_ffmpeg_max_concurrent_sessions="junk")
    ) == 4


def test_acquire_ffmpeg_slot_timeout_and_stop():
    async def scenario():
        recorder._ffmpeg_semaphore = asyncio.Semaphore(1)
        settings = SimpleNamespace()
        outcome, sem = await recorder._acquire_ffmpeg_slot(settings, timeout_seconds=1)
        assert outcome == "acquired" and sem is not None
        # Slot held: a second waiter times out instead of deadlocking.
        outcome2, sem2 = await recorder._acquire_ffmpeg_slot(
            settings, timeout_seconds=0.05
        )
        assert (outcome2, sem2) == ("timeout", None)
        # Stop request wins over waiting for the slot.
        async def stop() -> bool:
            return True

        outcome3, sem3 = await recorder._acquire_ffmpeg_slot(
            settings, stop_check=stop, timeout_seconds=5
        )
        assert (outcome3, sem3) == ("stopped", None)
        sem.release()
        # After release the slot is usable again (no lost wakeup / leak).
        outcome4, sem4 = await recorder._acquire_ffmpeg_slot(
            settings, timeout_seconds=1
        )
        assert outcome4 == "acquired" and sem4 is not None
        sem4.release()
        recorder._ffmpeg_semaphore = None

    asyncio.run(scenario())


def test_sleep_respecting_stop():
    async def scenario():
        async def stop() -> bool:
            return True

        assert await recorder._sleep_respecting_stop(30, stop) is True
        assert await recorder._sleep_respecting_stop(0, None) is False

    asyncio.run(scenario())


# --- Poller: check_live timeout helper ----------------------------------------

def test_check_live_timeout_default_and_clamp():
    assert poller._check_live_timeout_seconds(SimpleNamespace()) == 30
    assert poller._check_live_timeout_seconds(
        SimpleNamespace(poller_check_live_timeout_seconds=10)
    ) == 10
    assert poller._check_live_timeout_seconds(
        SimpleNamespace(poller_check_live_timeout_seconds=0)
    ) == 1
    assert poller._check_live_timeout_seconds(
        SimpleNamespace(poller_check_live_timeout_seconds="junk")
    ) == 30
    assert "timed out" in poller._check_live_error_message(TimeoutError(), 30)
    assert poller._check_live_error_message(ValueError("boom"), 30) == "boom"


# --- Poller: SQL due pre-filter is a superset of _is_due ----------------------

def _target(**kw):
    base = dict(
        status="active",
        check_interval_seconds=60,
        consecutive_failures=0,
        last_checked_at=None,
        last_live_at=None,
    )
    base.update(kw)
    return SimpleNamespace(**base)


def test_due_cutoff_seconds_bounds():
    assert poller._due_cutoff_seconds([], None) == 1
    assert poller._due_cutoff_seconds([60, 30], 60) == 30
    assert poller._due_cutoff_seconds([0, None], 45) == 45  # 0/None fall back
    assert poller._due_cutoff_seconds([600], 600) == 300  # failure-backoff cap
    assert poller._due_cutoff_seconds([-5], 60) == 1
    assert poller._due_cutoff_seconds([], 0) == 1


def test_due_sql_prefilter_is_superset_of_is_due():
    now = datetime(2027, 1, 1, tzinfo=UTC)
    settings = SimpleNamespace(
        poller_default_interval_seconds=60,
        poller_paused_interval_seconds=300,
        poller_tiered_enabled=True,
    )
    # (target, user_interval_or_None, has_active_watcher)
    cases = [
        (_target(), None, True),
        (_target(last_checked_at=now - timedelta(seconds=61)), None, True),
        (_target(last_checked_at=now - timedelta(seconds=30)), 15, True),
        (_target(last_checked_at=now - timedelta(seconds=400),
                 consecutive_failures=3), None, True),
        # base > 300 with failures: effective is capped at 300, LB must be <= 300
        (_target(check_interval_seconds=600, consecutive_failures=1,
                 last_checked_at=now - timedelta(seconds=301)), None, True),
        (_target(status="paused",
                 last_checked_at=now - timedelta(seconds=301)), None, True),
        (_target(status="paused",
                 last_checked_at=now - timedelta(seconds=301)), None, False),
        # cold tier raises interval to 240
        (_target(last_checked_at=now - timedelta(seconds=241),
                 last_live_at=now - timedelta(days=30)), None, True),
        (_target(last_checked_at=now - timedelta(seconds=10)), None, True),
    ]
    user_values = [iv for _, iv, _ in cases if iv is not None]
    min_target_iv = min(t.check_interval_seconds for t, _, _ in cases)
    lb = poller._due_cutoff_seconds(user_values, min_target_iv)
    cutoff = now - timedelta(seconds=lb)
    for target, user_iv, watcher in cases:
        due = poller._is_due(
            target, now, user_iv, settings, has_active_watcher=watcher
        )
        in_sql_superset = (
            target.last_checked_at is None or target.last_checked_at <= cutoff
        )
        if due:
            assert in_sql_superset, f"due target filtered out by SQL: {target}"

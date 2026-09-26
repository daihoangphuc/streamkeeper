from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

from apps.poller.main import _is_due, _poll_interval_seconds, _poll_jitter_seconds


def _target(*, interval=60, failures=0, last_checked_at=None):
    return SimpleNamespace(
        check_interval_seconds=interval,
        consecutive_failures=failures,
        last_checked_at=last_checked_at,
    )


def test_poll_interval_backs_off_after_failures_and_caps_at_five_minutes():
    assert _poll_interval_seconds(_target()) == 60
    assert _poll_interval_seconds(_target(failures=1)) == 120
    assert _poll_interval_seconds(_target(failures=2)) == 240
    assert _poll_interval_seconds(_target(failures=3)) == 300
    assert _poll_interval_seconds(_target(interval=5, failures=20)) == 80


def test_failed_target_is_not_due_until_its_backoff_window_expires():
    checked_at = datetime.now(UTC) - timedelta(seconds=180)
    target = _target(failures=2, last_checked_at=checked_at)

    assert _is_due(target, datetime.now(UTC)) is False
    assert _is_due(target, checked_at + timedelta(seconds=241)) is True


def test_user_requested_interval_overrides_legacy_target_default():
    checked_at = datetime.now(UTC) - timedelta(seconds=20)
    target = _target(interval=60, last_checked_at=checked_at)

    assert _is_due(target, datetime.now(UTC), interval_seconds=15) is True


def test_poll_jitter_is_bounded_and_scales_with_interval():
    assert _poll_jitter_seconds(5) == 0.5
    assert _poll_jitter_seconds(60) == 5.0
    assert _poll_jitter_seconds(3600) == 5.0

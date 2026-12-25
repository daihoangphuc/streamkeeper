"""F19 serve-path TTFB instrumentation: slow cold serves log at WARNING (visible
even at LOG_LEVEL=WARNING), fast ones at INFO."""
from __future__ import annotations

import time
from types import SimpleNamespace

from apps.api.routers import _telegram_media as tm


def _recorder():
    events = []
    logger = SimpleNamespace(
        info=lambda ev, **kw: events.append((ev, kw)),
        warning=lambda ev, **kw: events.append((ev, kw)),
        debug=lambda *a, **kw: None,
    )
    return logger, events


def test_cold_serve_slow_logs_warning(monkeypatch):
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)
    t0 = time.perf_counter() - 2.0  # 2000ms ago -> slow
    tm._log_cold_serve("rec/seg_00091.m4s", "origin-cut-through", t0,
                       lock_wait_ms=18000.0, resolve_ms=5.0, first_chunk_ms=2000.0)
    assert len(events) == 1
    ev, kw = events[0]
    assert ev == "playback.cold_serve_slow"
    assert kw["source"] == "origin-cut-through"
    assert kw["total_ms"] >= 1500.0
    assert kw["lock_wait_ms"] == 18000.0


def test_cold_serve_fast_logs_info(monkeypatch):
    logger, events = _recorder()
    monkeypatch.setattr(tm, "log", logger)
    t0 = time.perf_counter()  # ~0ms -> fast
    tm._log_cold_serve("rec/seg_00001.m4s", "local-cache", t0, lock_wait_ms=0.0)
    assert len(events) == 1
    ev, kw = events[0]
    assert ev == "playback.cold_serve"
    assert kw["total_ms"] < 1500.0

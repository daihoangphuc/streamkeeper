"""Regression: worker container healthcheck finds the worker process in /proc."""
from __future__ import annotations

import io

from apps.worker import healthcheck


def test_detects_worker_process(monkeypatch):
    fake_paths = ["/proc/123/cmdline", f"/proc/{healthcheck.os.getpid()}/cmdline"]

    monkeypatch.setattr(healthcheck.glob, "glob", lambda pattern: fake_paths)
    monkeypatch.setattr(
        healthcheck,
        "open",
        lambda path, mode: io.BytesIO(b"python\0-m\0apps.worker.main\0"),
        raising=False,
    )

    assert healthcheck.main() == 0


def test_missing_worker_returns_failure(monkeypatch):
    monkeypatch.setattr(healthcheck.glob, "glob", lambda pattern: [])

    assert healthcheck.main() == 1

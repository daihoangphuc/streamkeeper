"""Regression: worker container healthcheck finds the worker process in /proc."""
from __future__ import annotations

import io
import json
import time

from apps.worker import healthcheck


def test_detects_worker_process(monkeypatch, tmp_path):
    # Use a fresh temp heartbeat file + stubbed process uptime so the test never
    # collides with a real Linux kernel thread at /proc/123 on CI runners.
    hb_file = tmp_path / ".worker_heartbeat"
    hb_file.write_text(json.dumps({"ts": time.time()}), encoding="utf-8")
    monkeypatch.setenv("WORKER_HEARTBEAT_PATH", str(hb_file))
    monkeypatch.setattr(healthcheck, "_pid_uptime_seconds", lambda pid: 5.0)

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

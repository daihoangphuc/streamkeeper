"""Guard: GC env vars must be declared in Compose so they reach the worker.

The worker `extends: api`, so it inherits the API `environment:` block. A
setting added only to Settings/ENV_BACKEND but absent from Compose is silently
invisible to the container (see TELEGRAM_MIN_API_INTERVAL comment in the compose
file). This static check prevents that class of bug from recurring.
"""
from __future__ import annotations

from pathlib import Path

_COMPOSE = Path(__file__).resolve().parents[2] / "docker/docker-compose.sqlite.yml"


def test_botapi_gc_env_reaches_worker_via_api_extends():
    text = _COMPOSE.read_text(encoding="utf-8")
    assert "TELEGRAM_BOT_API_GC_ENABLED: ${TELEGRAM_BOT_API_GC_ENABLED:-false}" in text
    assert (
        "TELEGRAM_BOT_API_GC_INTERVAL_SECONDS: ${TELEGRAM_BOT_API_GC_INTERVAL_SECONDS:-3600}"
        in text
    )
    # worker must still inherit the API environment block.
    assert "worker:" in text
    assert "extends:" in text
    assert "service: api" in text

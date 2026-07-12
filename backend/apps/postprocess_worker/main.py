"""ARQ entrypoint. Run with: arq apps.postprocess_worker.main.WorkerSettings"""
from __future__ import annotations

from apps.postprocess_worker.jobs import WorkerSettings

__all__ = ["WorkerSettings"]

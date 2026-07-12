"""Prometheus metrics (exposed at /metrics)."""
from __future__ import annotations

from prometheus_client import Counter, Gauge, Histogram

live_checks_total = Counter(
    "streamkeeper_live_checks_total",
    "Live checks performed",
    ["platform", "result"],
)
recordings_started_total = Counter(
    "streamkeeper_recordings_started_total",
    "Recordings started",
    ["platform"],
)
recordings_finished_total = Counter(
    "streamkeeper_recordings_finished_total",
    "Recordings finished",
    ["platform", "result"],
)
active_recordings = Gauge(
    "streamkeeper_active_recordings",
    "Currently active recordings on this worker",
)
postprocess_duration_seconds = Histogram(
    "streamkeeper_postprocess_duration_seconds",
    "Post-processing (finalize) duration in seconds",
)
orphans_recovered_total = Counter(
    "streamkeeper_orphans_recovered_total",
    "Orphaned sessions recovered on worker boot",
    ["outcome"],
)

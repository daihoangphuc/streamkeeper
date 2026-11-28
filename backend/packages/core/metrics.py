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
http_requests_total = Counter(
    "streamkeeper_http_requests_total",
    "Total HTTP requests handled by FastAPI",
    ["method", "status_class"],
)
http_request_duration_seconds = Histogram(
    "streamkeeper_http_request_duration_seconds",
    "HTTP request latency in seconds",
    buckets=(0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0),
)
unhandled_exceptions_total = Counter(
    "streamkeeper_unhandled_exceptions_total",
    "Exceptions captured by runtime error tracker",
    ["component", "exc_type"],
)
alerts_fired_total = Counter(
    "streamkeeper_alerts_fired_total",
    "Operational alerts triggered",
    ["alert_type", "severity"],
)
disk_free_bytes = Gauge(
    "streamkeeper_disk_free_bytes",
    "Free disk space in bytes on scratch/data volume",
)
worker_heartbeat_timestamp = Gauge(
    "streamkeeper_worker_heartbeat_timestamp_seconds",
    "Unix timestamp of the latest unified worker heartbeat",
)

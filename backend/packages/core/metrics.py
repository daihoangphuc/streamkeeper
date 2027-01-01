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


# Playback QoE (client-measured; labels are low-cardinality enums only --
# never recording/user ids).
_QOE_BUCKETS = (0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 3.0, 5.0, 8.0, 15.0, 30.0, 60.0)
playback_ttff_click_seconds = Histogram(
    "streamkeeper_playback_ttff_click_seconds",
    "Play intent to first frame (client measured)",
    ["engine"],
    buckets=_QOE_BUCKETS,
)
playback_ttff_mount_seconds = Histogram(
    "streamkeeper_playback_ttff_mount_seconds",
    "Player mount to ready/first frame (client measured)",
    ["engine"],
    buckets=_QOE_BUCKETS,
)
playback_seek_seconds = Histogram(
    "streamkeeper_playback_seek_seconds",
    "Seek commit to frame at target (client measured)",
    ["engine", "buffered"],
    buckets=_QOE_BUCKETS,
)
playback_stall_seconds = Histogram(
    "streamkeeper_playback_stall_seconds",
    "Rebuffer stall duration (client measured)",
    ["engine"],
    buckets=_QOE_BUCKETS,
)
playback_frag_duration_seconds = Histogram(
    "streamkeeper_playback_frag_duration_seconds",
    "Median HLS fragment duration reported by player",
    buckets=(1.0, 2.0, 4.0, 6.0, 8.0, 10.0, 15.0, 20.0, 30.0, 60.0),
)
playback_views_total = Counter(
    "streamkeeper_playback_views_total",
    "Playback views by startup outcome",
    ["engine", "outcome"],
)
playback_play_seconds_total = Counter(
    "streamkeeper_playback_play_seconds_total",
    "Client-reported play seconds",
    ["engine"],
)
playback_stall_time_seconds_total = Counter(
    "streamkeeper_playback_stall_time_seconds_total",
    "Client-reported stall seconds (rebuffer ratio numerator)",
    ["engine"],
)
playback_errors_total = Counter(
    "streamkeeper_playback_errors_total",
    "Client-reported playback errors",
    ["engine", "kind"],
)
playback_level_switches_total = Counter(
    "streamkeeper_playback_level_switches_total",
    "Client-reported ABR level switches",
    ["engine"],
)

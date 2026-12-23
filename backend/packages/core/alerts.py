"""Runtime error tracking & operational alerting (disk, dead worker, error rate)."""
from __future__ import annotations

import threading
import time
from collections import deque
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import func, select, update

from packages.core.logging import _mask_string, get_logger
from packages.core.metrics import (
    alerts_fired_total,
    disk_free_bytes,
    unhandled_exceptions_total,
)
from packages.db.models import RecordingSession, WorkerNode
from packages.db.session import session_scope

log = get_logger("core.alerts")

_LOCK = threading.Lock()
_RECENT_ERRORS: deque[dict[str, Any]] = deque(maxlen=50)
_ERROR_TIMESTAMPS: deque[float] = deque(maxlen=200)
_RECENT_ALERTS: deque[dict[str, Any]] = deque(maxlen=50)
_LAST_ALERT_SENT: dict[str, float] = {}


def record_error(
    component: str,
    exc: BaseException | str,
    *,
    correlation_id: str | None = None,
    path: str | None = None,
) -> None:
    """Record a redacted error entry, bump Prometheus counter, and track sliding rate."""
    exc_type = type(exc).__name__ if isinstance(exc, BaseException) else "Error"
    raw_msg = str(exc) or exc_type
    safe_msg = _mask_string(raw_msg)[:400]
    now_wall = datetime.now(UTC).isoformat()
    now_mono = time.monotonic()

    try:
        unhandled_exceptions_total.labels(component=component, exc_type=exc_type).inc()
    except Exception:  # noqa: BLE001
        pass

    entry = {
        "ts": now_wall,
        "component": component,
        "exc_type": exc_type,
        "message": safe_msg,
        "correlation_id": correlation_id,
        "path": path,
    }
    with _LOCK:
        _RECENT_ERRORS.append(entry)
        _ERROR_TIMESTAMPS.append(now_mono)


def error_count_last_window(window_seconds: float = 300.0) -> int:
    cutoff = time.monotonic() - window_seconds
    with _LOCK:
        while _ERROR_TIMESTAMPS and _ERROR_TIMESTAMPS[0] < cutoff:
            _ERROR_TIMESTAMPS.popleft()
        return len(_ERROR_TIMESTAMPS)


def get_recent_errors() -> list[dict[str, Any]]:
    with _LOCK:
        return list(reversed(_RECENT_ERRORS))


def get_recent_alerts() -> list[dict[str, Any]]:
    with _LOCK:
        return list(reversed(_RECENT_ALERTS))


def clear_alert_state_for_tests() -> None:
    with _LOCK:
        _RECENT_ERRORS.clear()
        _ERROR_TIMESTAMPS.clear()
        _RECENT_ALERTS.clear()
        _LAST_ALERT_SENT.clear()


async def sweep_stale_worker_nodes(settings: Any) -> int:
    """Mark heartbeat-stale online nodes offline and release stale slot counts.

    Uses the same stale threshold as the `worker_dead` alert (3x heartbeat
    timeout, min 90s) and runs after that alert check so a dead node still
    raises one alert before its DB row stops reporting status=online and
    stale active_slots (which otherwise leak slots in dashboards/schedulers).
    Heartbeat re-registers an offline node back to online automatically.
    """
    timeout_s = max(1, int(getattr(settings, "edge_node_heartbeat_timeout_seconds", 45) or 45))
    stale_cutoff = datetime.now(UTC) - timedelta(seconds=max(90, timeout_s * 3))
    async with session_scope() as session:
        result = await session.execute(
            update(WorkerNode)
            .where(
                WorkerNode.status == "online",
                WorkerNode.last_heartbeat_at.is_not(None),
                WorkerNode.last_heartbeat_at < stale_cutoff,
            )
            .values(status="offline", active_slots=0)
        )
        return int(result.rowcount or 0)


async def emit_alert(
    settings: Any,
    alert_key: str,
    *,
    severity: str,
    title: str,
    details: str,
) -> bool:
    """Fire an operational alert with per-key cooldown deduplication."""
    cooldown = float(getattr(settings, "alert_cooldown_seconds", 1800) or 1800)
    now_mono = time.monotonic()
    with _LOCK:
        last_sent = _LAST_ALERT_SENT.get(alert_key)
        if last_sent is not None and (now_mono - last_sent) < cooldown:
            return False
        _LAST_ALERT_SENT[alert_key] = now_mono
        alert_record = {
            "ts": datetime.now(UTC).isoformat(),
            "alert_key": alert_key,
            "severity": severity,
            "title": title,
            "details": _mask_string(details)[:500],
        }
        _RECENT_ALERTS.append(alert_record)

    try:
        alerts_fired_total.labels(alert_type=alert_key, severity=severity).inc()
    except Exception:  # noqa: BLE001
        pass

    log.warning(
        "system.alert_fired",
        alert_key=alert_key,
        severity=severity,
        title=title,
        details=alert_record["details"],
    )

    chat_id = (
        getattr(settings, "alert_telegram_chat_id", "")
        or getattr(settings, "telegram_chat_id", "")
        or ""
    ).strip()
    bot_token = (getattr(settings, "telegram_bot_token", "") or "").strip()
    api_base = (getattr(settings, "telegram_api_base", "") or "https://api.telegram.org").rstrip("/")

    if chat_id and bot_token and getattr(settings, "env", "development") != "test":
        import httpx

        text_msg = f"[{severity.upper()}] StreamKeeper Alert: {title}\n{alert_record['details']}"
        url = f"{api_base}/bot{bot_token}/sendMessage"
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                await client.post(url, json={"chat_id": chat_id, "text": text_msg[:4000]})
        except Exception as exc:  # noqa: BLE001
            log.warning("system.alert_telegram_failed", alert_key=alert_key, error=_mask_string(str(exc)))

    return True


async def check_operational_alerts(
    settings: Any,
    *,
    loop_crashes: dict[str, int] | None = None,
) -> list[str]:
    """Run one pass checking disk budget, worker health, and error rate."""
    fired: list[str] = []

    # 1. Disk budget check
    scratch_dir = getattr(settings, "recorder_local_scratch_dir", "/data/tmp")
    target_path = Path(scratch_dir)
    probe_path = target_path if target_path.exists() else target_path.parent
    if probe_path.exists():
        import shutil

        try:
            usage = shutil.disk_usage(probe_path)
            free_gb = usage.free / (1024**3)
            disk_free_bytes.set(usage.free)
            min_gb = float(getattr(settings, "alert_min_free_disk_gb", 2.0) or 2.0)
            if free_gb < min_gb:
                did_fire = await emit_alert(
                    settings,
                    "low_disk_space",
                    severity="critical",
                    title="Low free disk space",
                    details=f"path={probe_path} free_gb={free_gb:.2f}GB threshold={min_gb:.2f}GB",
                )
                if did_fire:
                    fired.append("low_disk_space")
        except OSError:
            pass

    # 2. Loop crashes / Dead edge workers / Recent session failure spikes
    if loop_crashes:
        unhealthy = {k: v for k, v in loop_crashes.items() if v >= 3}
        if unhealthy:
            did_fire = await emit_alert(
                settings,
                "worker_loop_crash",
                severity="critical",
                title="Unified worker loop crash threshold exceeded",
                details=f"loops={unhealthy}",
            )
            if did_fire:
                fired.append("worker_loop_crash")

    try:
        stale_cutoff = datetime.now(UTC) - timedelta(
            seconds=max(90, int(getattr(settings, "edge_node_heartbeat_timeout_seconds", 45) or 45) * 3)
        )
        err_window = datetime.now(UTC) - timedelta(minutes=5)
        stale_nodes: list[str] = []
        recent_failed_sessions = 0
        async with session_scope() as session:
            stale_nodes = list(
                (
                    await session.execute(
                        select(WorkerNode.node_name).where(
                            WorkerNode.status == "online",
                            WorkerNode.last_heartbeat_at.is_not(None),
                            WorkerNode.last_heartbeat_at < stale_cutoff,
                        )
                    )
                ).scalars().all()
            )
            recent_failed_sessions = int(
                (
                    await session.scalar(
                        select(func.count())
                        .select_from(RecordingSession)
                        .where(
                            RecordingSession.status == "failed",
                            RecordingSession.ended_at.is_not(None),
                            RecordingSession.ended_at >= err_window,
                        )
                    )
                )
                or 0
            )

        if stale_nodes:
            did_fire = await emit_alert(
                settings,
                "worker_dead",
                severity="critical",
                title="Edge worker heartbeat stale",
                details=f"nodes={','.join(stale_nodes[:10])}",
            )
            if did_fire:
                fired.append("worker_dead")

        total_recent_errors = error_count_last_window(300.0) + recent_failed_sessions
        threshold = int(getattr(settings, "alert_error_rate_threshold", 10) or 10)
        if threshold > 0 and total_recent_errors >= threshold:
            did_fire = await emit_alert(
                settings,
                "high_error_rate",
                severity="warning",
                title="Elevated 5-minute error rate",
                details=f"errors_5m={total_recent_errors} threshold={threshold}",
            )
            if did_fire:
                fired.append("high_error_rate")
    except Exception as exc:  # noqa: BLE001
        log.warning("alerts.db_check_failed", error=str(exc))

    return fired

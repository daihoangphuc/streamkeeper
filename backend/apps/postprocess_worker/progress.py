"""Session status/progress persistence cho finalize.

Touch key hang doi moi lan cap nhat progress: mot stream dai (hang nghin
segment, Telegram cham nhip) khong the bi coi la "stale" nua vi job dang bao
cao hoat dong. Day cung la nhip giu lease finalize song (xem finalize.py).
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime

from sqlalchemy import update

from apps.worker.queue import finalize_queue
from packages.core.logging import get_logger
from packages.db.models import RecordingSession
from packages.db.session import session_scope

log = get_logger("postprocess")

PROGRESS_SEGMENT_STRIDE = 5
PROGRESS_MIN_INTERVAL_SECONDS = 2.0


async def fail_session(session_id, message: str, attempt: int | None = None) -> bool:
    """Mark a session failed, fenced by finalize attempt when given.

    A stale finalize attempt (lease already taken over, retry_count moved
    on) must not fail a healthy session, and no attempt may flip a
    completed/finished recording back to failed. Returns True when the
    transition was applied.
    """
    conditions = [
        RecordingSession.id == session_id,
        RecordingSession.status.not_in(("completed", "finished")),
    ]
    if attempt is not None:
        conditions.append(RecordingSession.status == "finalizing")
        conditions.append(RecordingSession.retry_count == attempt)
    async with session_scope() as session:
        result = await session.execute(
            update(RecordingSession)
            .where(*conditions)
            .values(status="failed", phase="failed", error_message=message[:500])
        )
        return (result.rowcount or 0) == 1


async def update_progress(
    session_id: uuid.UUID,
    phase: str,
    done: int,
    total: int,
    bytes_done: int,
    bytes_total: int,
    attempt: int | None = None,
) -> None:
    try:
        finalize_queue.touch("finalize", str(session_id))
        conditions = [RecordingSession.id == session_id]
        if attempt is not None:
            # Fencing: a superseded attempt must not refresh the lease or
            # overwrite progress of the attempt that took over.
            conditions.append(RecordingSession.status == "finalizing")
            conditions.append(RecordingSession.retry_count == attempt)
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(*conditions)
                .values(
                    phase=phase,
                    progress_done=done,
                    progress_total=total,
                    progress_bytes_done=bytes_done,
                    progress_bytes_total=bytes_total,
                    progress_updated_at=datetime.now(UTC),
                )
            )
    except Exception as exc:  # noqa: BLE001
        log.warning("finalize.update_progress_failed", session_id=str(session_id), err=str(exc))

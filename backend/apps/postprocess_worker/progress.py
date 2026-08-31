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


async def fail_session(session_id, message: str) -> None:
    async with session_scope() as session:
        await session.execute(
            update(RecordingSession)
            .where(RecordingSession.id == session_id)
            .values(status="failed", phase="failed", error_message=message[:500])
        )


async def update_progress(
    session_id: uuid.UUID,
    phase: str,
    done: int,
    total: int,
    bytes_done: int,
    bytes_total: int,
) -> None:
    try:
        finalize_queue.touch("finalize", str(session_id))
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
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

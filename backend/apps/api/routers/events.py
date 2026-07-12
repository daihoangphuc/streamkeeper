"""GET /api/v1/events/stream -- Server-Sent Events (ADDITIVE, self-contained).

This is the ONE narrow backend addition allowed by the task spec (§0.5 / §6).
It does NOT touch any existing recording, poller, or adapter logic. It is a
brand-new, isolated route file wired into the app only at the routing layer.

Why DB-derived instead of Redis pub/sub:
    §6 assumes the backend already publishes live events to a Redis pub/sub
    channel. This backend does not -- the only Redis usage is the ARQ job queue
    and ``sk:stop:{id}`` keys, and live events are delivered exclusively via
    outbound HTTP webhooks. Rather than modifying the poller/recorder to publish
    (which §0.5 forbids), this endpoint self-sources events by observing the
    committed database state (``recording_sessions`` + ``targets``) on a short
    interval and forwarding the diff as SSE. The emitted event shapes match §6
    exactly, so the frontend's ``useEventStream`` works unchanged.

    If the backend ever starts publishing to a Redis channel, this file can be
    extended to prefer that source without any change elsewhere.

Authentication:
    The browser ``EventSource`` API cannot set an ``Authorization`` header, so
    this endpoint accepts the API key as a ``?token=`` query parameter and
    validates it with the same SHA-256 hash lookup the rest of the API uses.
    This is standard for SSE; the key travels same-origin only.
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from apps.api.auth import hash_api_key
from packages.db.models import RecordingSession, Target, User, UserTarget
from packages.db.session import session_scope

router = APIRouter(prefix="/api/v1/events", tags=["events"])

_ACTIVE_STATES = ("pending", "claimed", "recording", "finalizing")
_POLL_SECONDS = 2.0
_RECENT_SESSION_LIMIT = 300


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


async def _authenticate(token: str | None) -> User | None:
    if not token:
        return None
    async with session_scope() as session:
        result = await session.execute(
            select(User).where(User.api_key_hash == hash_api_key(token.strip()))
        )
        return result.scalar_one_or_none()


async def _snapshot(user_id: UUID):
    """Most-recent sessions belonging to this user's targets (bounded)."""
    async with session_scope() as session:
        stmt = (
            select(
                RecordingSession.id,
                RecordingSession.status,
                RecordingSession.target_id,
                RecordingSession.started_at,
                RecordingSession.error_message,
            )
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user_id)
            .order_by(RecordingSession.created_at.desc())
            .limit(_RECENT_SESSION_LIMIT)
        )
        return (await session.execute(stmt)).all()


@router.get("/stream")
async def stream(request: Request, token: str | None = Query(default=None)):
    """Forward DB-derived live events to the browser as Server-Sent Events."""
    user = await _authenticate(token)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")

    async def event_gen():
        yield _sse({"type": "hello"})

        live_targets: set[UUID] = set()
        session_status: dict[UUID, str] = {}
        seeded = False

        while True:
            if await request.is_disconnected():
                break
            try:
                rows = await _snapshot(user.id)
            except Exception:  # noqa: BLE001 -- never kill the stream on a transient DB hiccup
                await asyncio.sleep(_POLL_SECONDS)
                continue

            new_live: set[UUID] = set()
            new_status: dict[UUID, str] = {}
            transitions: list[dict] = []
            progress: list[dict] = []

            for sid, status, tid, started_at, err in rows:
                new_status[sid] = status
                if status in _ACTIVE_STATES:
                    new_live.add(tid)
                if status == "recording" and started_at is not None:
                    duration = int((_utcnow() - started_at).total_seconds())
                    progress.append(
                        {
                            "type": "session.progress",
                            "session_id": str(sid),
                            "duration_seconds": max(duration, 0),
                        }
                    )
                if seeded:
                    prev = session_status.get(sid)
                    if prev != status:
                        if status in _ACTIVE_STATES and (prev is None or prev not in _ACTIVE_STATES):
                            transitions.append(
                                {
                                    "type": "session.started",
                                    "target_id": str(tid),
                                    "session_id": str(sid),
                                }
                            )
                        elif status == "completed":
                            transitions.append(
                                {
                                    "type": "session.completed",
                                    "session_id": str(sid),
                                    "target_id": str(tid),
                                }
                            )
                        elif status == "failed":
                            transitions.append(
                                {
                                    "type": "session.failed",
                                    "session_id": str(sid),
                                    "target_id": str(tid),
                                    "error": err or "",
                                }
                            )

            if seeded:
                for tid in new_live - live_targets:
                    transitions.append({"type": "target.went_live", "target_id": str(tid)})
                for tid in live_targets - new_live:
                    transitions.append({"type": "target.went_offline", "target_id": str(tid)})

            live_targets = new_live
            session_status = new_status
            seeded = True

            for event in transitions:
                yield _sse(event)
            for event in progress:
                yield _sse(event)

            # Comment line keeps proxies from closing an idle connection.
            yield ": keep-alive\n\n"
            await asyncio.sleep(_POLL_SECONDS)

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)

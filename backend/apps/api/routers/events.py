"""GET /api/v1/events/stream -- Server-Sent Events (ADDITIVE, self-contained).

Tối ưu SSE Fan-Out: Một background task duy nhất poll DB định kỳ với adaptive
interval (~2s khi active, ~5s khi idle) và broadcast events tới các client queues.
"""
from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import select

from apps.api.auth import hash_api_key
from packages.core.logging import get_logger
from packages.db.models import RecordingSession, Target, User, UserTarget
from packages.db.session import session_scope

log = get_logger("api.events")
router = APIRouter(prefix="/api/v1/events", tags=["events"])

_ACTIVE_STATES = ("pending", "claimed", "recording", "finalizing")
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


class SSEBroadcaster:
    def __init__(self) -> None:
        self._subscribers: dict[asyncio.Queue, UUID] = {}
        self._user_state: dict[UUID, dict[str, Any]] = {}
        self._task: asyncio.Task | None = None

    def subscribe(self, user_id: UUID) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        self._subscribers[q] = user_id
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._poll_loop())
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.pop(q, None)

    async def _poll_loop(self) -> None:
        log.info("sse.broadcaster.started")
        try:
            while self._subscribers:
                active_any = False
                active_users = set(self._subscribers.values())

                for user_id in active_users:
                    try:
                        rows = await _snapshot(user_id)
                    except Exception as exc:  # noqa: BLE001
                        log.warning("sse.snapshot_failed", user_id=str(user_id), err=str(exc))
                        continue

                    state = self._user_state.setdefault(
                        user_id,
                        {"seeded": False, "live_targets": set(), "session_status": {}},
                    )

                    new_live: set[UUID] = set()
                    new_status: dict[UUID, str] = {}
                    transitions: list[dict] = []
                    progress: list[dict] = []

                    for sid, status, tid, started_at, err in rows:
                        new_status[sid] = status
                        if status in _ACTIVE_STATES:
                            new_live.add(tid)
                            active_any = True
                        if status == "recording" and started_at is not None:
                            duration = int((_utcnow() - started_at).total_seconds())
                            progress.append(
                                {
                                    "type": "session.progress",
                                    "session_id": str(sid),
                                    "duration_seconds": max(duration, 0),
                                }
                            )
                        if state["seeded"]:
                            prev = state["session_status"].get(sid)
                            if prev != status:
                                if status in _ACTIVE_STATES and (
                                    prev is None or prev not in _ACTIVE_STATES
                                ):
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

                    if state["seeded"]:
                        for tid in new_live - state["live_targets"]:
                            transitions.append({"type": "target.went_live", "target_id": str(tid)})
                        for tid in state["live_targets"] - new_live:
                            transitions.append({"type": "target.went_offline", "target_id": str(tid)})

                    state["live_targets"] = new_live
                    state["session_status"] = new_status
                    state["seeded"] = True

                    events_to_send = [_sse(e) for e in (transitions + progress)]
                    if events_to_send:
                        for q, uid in list(self._subscribers.items()):
                            if uid == user_id:
                                for ev in events_to_send:
                                    q.put_nowait(ev)

                # Send keep-alive to all connected subscribers
                keep_alive = ": keep-alive\n\n"
                for q in list(self._subscribers.keys()):
                    q.put_nowait(keep_alive)

                # Adaptive interval: ~2s when active, ~5s when idle
                interval = 2.0 if active_any else 5.0
                await asyncio.sleep(interval)
        finally:
            log.info("sse.broadcaster.stopped")
            self._user_state.clear()


broadcaster = SSEBroadcaster()


@router.get("/stream")
async def stream(request: Request, token: str | None = Query(default=None)):
    """Forward DB-derived live events to the browser as Server-Sent Events."""
    user = await _authenticate(token)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")

    q = broadcaster.subscribe(user.id)

    async def event_gen():
        yield _sse({"type": "hello"})
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(q.get(), timeout=15.0)
                    yield event
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            broadcaster.unsubscribe(q)

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)

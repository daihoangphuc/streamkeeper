"""GET /api/v1/events/stream -- Server-Sent Events (ticket-authenticated fan-out)."""
from __future__ import annotations

import asyncio
import hmac
import time
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from apps.api.auth import (
    ensure_not_suspended,
    get_current_user,
    is_admin_user,
    is_configured_super_admin,
)
from apps.api.schemas import EventsTicketOut
from apps.api.sse_broadcaster import (
    DROPPABLE_EVENT_TYPES,
    SSEBroadcaster,
    SSESubscriberLimitError,
    UploadStartTimes,
    compat_snapshot,
    format_sse,
)
from packages.core.logging import get_logger
from packages.core.security import sign_scoped_ticket
from packages.core.settings import get_settings
from packages.db.models import User
from packages.db.session import session_scope

log = get_logger("api.events")
router = APIRouter(prefix="/api/v1/events", tags=["events"])

_sse = format_sse
_snapshot = compat_snapshot
broadcaster = SSEBroadcaster()

__all__ = [
    "DROPPABLE_EVENT_TYPES",
    "SSEBroadcaster",
    "SSESubscriberLimitError",
    "UploadStartTimes",
    "_authenticate_ticket",
    "_snapshot",
    "_sse",
    "_sse_ticket_sign",
    "broadcaster",
    "log",
    "router",
]


def _sse_ticket_sign(user_id: str, exp: int) -> str:
    secret = get_settings().secret_key or "change-me"
    return sign_scoped_ticket("sse", user_id, exp, secret)


async def _authenticate_ticket(uid: str, exp: str, sig: str) -> User | None:
    """Validate short-lived HMAC ticket for SSE stream connections."""
    try:
        exp_i = int(exp)
        ticket_user = UUID(uid)
    except (TypeError, ValueError) as exc:
        log.warning("events.ticket_invalid_args", uid=uid, exp=exp, error=str(exc))
        return None
    now = int(time.time())
    if exp_i < now:
        log.warning("events.ticket_expired", uid=uid, exp=exp_i, now=now)
        return None
    expected = _sse_ticket_sign(str(ticket_user), exp_i)
    if not hmac.compare_digest(expected, sig or ""):
        log.warning("events.ticket_sig_mismatch", uid=uid)
        return None
    async with session_scope() as session:
        user = await session.get(User, ticket_user)
        if not user:
            log.warning("events.ticket_user_not_found", uid=uid)
            return None
        if bool(getattr(user, "is_suspended", False)) and not is_configured_super_admin(user):
            log.warning("events.ticket_user_suspended", uid=uid)
            return None
        return user


async def _mint_event_ticket(user: User, scope: str = "mine") -> dict[str, object]:
    """Mint a short-lived HMAC ticket for EventSource (no raw API key in query string)."""
    exp = int(time.time()) + int(get_settings().sse_ticket_ttl_seconds)
    sig = _sse_ticket_sign(str(user.id), exp)
    effective_scope = "all" if (scope == "all" and is_admin_user(user)) else "mine"
    url = f"/api/v1/events/stream?uid={user.id}&exp={exp}&sig={sig}"
    if effective_scope == "all":
        url += "&scope=all"
    return {
        "url": url,
        "expires_at": exp,
    }


@router.get("/ticket", response_model=EventsTicketOut)
async def get_event_ticket(
    scope: str = Query("mine", pattern="^(mine|all)$"),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user)
    scope_val = scope if isinstance(scope, str) else "mine"
    return await _mint_event_ticket(user, scope=scope_val)


@router.post("/ticket", response_model=EventsTicketOut)
async def create_event_ticket(
    scope: str = Query("mine", pattern="^(mine|all)$"),
    user: User = Depends(get_current_user),
):
    ensure_not_suspended(user)
    scope_val = scope if isinstance(scope, str) else "mine"
    return await _mint_event_ticket(user, scope=scope_val)


@router.get("/stream")
async def stream(
    request: Request,
    uid: str = Query(...),
    exp: str = Query(...),
    sig: str = Query(...),
    scope: str = Query("mine", pattern="^(mine|all)$"),
):
    """Forward DB-derived live events to the browser as Server-Sent Events."""
    user = await _authenticate_ticket(uid, exp, sig)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")

    scope_val = scope if isinstance(scope, str) else "mine"
    effective_scope = "all" if (scope_val == "all" and is_admin_user(user)) else "mine"
    try:
        ch = broadcaster.subscribe(user.id, scope=effective_scope)
    except SSESubscriberLimitError as exc:
        # Only the NEW stream is rejected; existing subscribers keep theirs.
        # 429 = this user holds too many streams (close a tab), 503 = the
        # server-wide cap is full. EventSource retries on its own schedule.
        log.warning(
            "sse.subscriber_limit", user_id=str(user.id), scope=exc.scope, limit=exc.limit
        )
        raise HTTPException(
            status_code=429 if exc.scope == "per_user" else 503,
            detail="too many event streams",
            headers={"Retry-After": "5"},
        ) from None
    closed = broadcaster.close_event(ch)
    log.info("sse.stream_opened", user_id=str(user.id), subscribers=broadcaster.subscriber_count)

    async def event_gen():
        yield _sse({"type": "hello"})
        active_tasks = set()
        try:
            while True:
                if await request.is_disconnected():
                    break
                get_event = asyncio.create_task(ch.get())
                get_closed = asyncio.create_task(closed.wait())
                active_tasks.add(get_event)
                active_tasks.add(get_closed)
                done, pending = await asyncio.wait(
                    (get_event, get_closed), timeout=15.0, return_when=asyncio.FIRST_COMPLETED
                )
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)
                active_tasks.clear()
                if get_closed in done:
                    break
                if get_event in done:
                    yield get_event.result()
                else:
                    yield ": keep-alive\n\n"
        finally:
            for task in active_tasks:
                if not task.done():
                    task.cancel()
            if active_tasks:
                await asyncio.gather(*active_tasks, return_exceptions=True)
            broadcaster.unsubscribe(ch)
            log.info("sse.stream_closed", user_id=str(user.id), subscribers=broadcaster.subscriber_count)

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)

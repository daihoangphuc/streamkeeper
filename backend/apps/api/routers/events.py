"""GET /api/v1/events/stream -- Server-Sent Events (ADDITIVE, self-contained).

Tối ưu SSE Fan-Out: Một background task duy nhất poll DB định kỳ với adaptive
interval (~2s khi active, ~10s khi idle - settings.sse_idle_interval_seconds) và broadcast events tới các client queues.

Auth: EventSource KHONG the gui header, nen truoc day api key raw phai nam
trong URL (?token=...) -- bi log lai boi moi proxy/CDN tren duong (Cloudflare
Tunnel, nginx...). Bay gio SSE dung ticket HMAC ngan han giong pattern
/export-url: POST /events/ticket (Bearer) mint cap exp+sig chi song
sse_ticket_ttl_seconds va chi hop voi dung user do.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import time
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlalchemy import literal, select

from apps.api.auth import get_current_user
from apps.api.export_jobs import export_jobs
from apps.api.schemas import EventsTicketOut
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target, User, UserTarget
from packages.db.session import session_scope

log = get_logger("api.events")
router = APIRouter(prefix="/api/v1/events", tags=["events"])

_ACTIVE_STATES = ("pending", "claimed", "recording", "finalizing")
_RECENT_SESSION_LIMIT = 300

DROPPABLE_EVENT_TYPES = frozenset({
    "session.progress",
    "session.upload_progress",
    "recording.delete_progress",
    "recording.export_progress",
})


def _utcnow() -> datetime:
    return datetime.now(UTC)


def _sse(payload: dict) -> str:
    return f"data: {json.dumps(payload)}\n\n"


def _sse_ticket_sign(user_id: str, exp: int) -> str:
    secret = (get_settings().secret_key or "change-me").encode("utf-8")
    msg = f"sse:{user_id}:{exp}".encode()
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()


async def _authenticate_ticket(uid: str, exp: str, sig: str) -> User | None:
    """Xac thuc ticket HMAC cua SSE stream.

    Ticket chi duoc mint boi POST /events/ticket da kiem tra Bearer, nen giu
    ticket hop le (chua het han, dung khoa, dung user) la bang chung uy quyen
    -- giong dung nhu /export voi sig cua no. sig bam ca (uid, exp) nen khong
    the doi user hoac gia han ma khong co secret.
    """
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
        log.warning("events.ticket_sig_mismatch", uid=uid, sig=sig, expected=expected)
        return None
    async with session_scope() as session:
        user = await session.get(User, ticket_user)
        if not user:
            log.warning("events.ticket_user_not_found", uid=uid)
        return user


async def _mint_event_ticket(user: User):
    """Mint ticket ngan han cho EventSource (khong the gui Authorization header).

    URL tra ve da chua uid+exp+sig san sang cho EventSource. TTL ngan: ticket
    bi roi vao log proxy cung khong con gia tri sau vai phut, va khong bao gio
    la api key dai han.
    """
    exp = int(time.time()) + int(get_settings().sse_ticket_ttl_seconds)
    sig = _sse_ticket_sign(str(user.id), exp)
    return {
        "url": f"/api/v1/events/stream?uid={user.id}&exp={exp}&sig={sig}",
        "expires_at": exp,
    }


# Hai method phai la hai route rieng: mot api_route(methods=[...]) duy nhat
# khong co operation_id thi FastAPI sinh trung operation ID cho ca hai,
# lam vo openapi codegen ben frontend.
@router.get("/ticket", response_model=EventsTicketOut)
async def get_event_ticket(user: User = Depends(get_current_user)):
    return await _mint_event_ticket(user)


@router.post("/ticket", response_model=EventsTicketOut)
async def create_event_ticket(user: User = Depends(get_current_user)):
    return await _mint_event_ticket(user)


async def _is_admin_in_session(session, user_id: UUID) -> bool:
    """Role check using an already-open session (no extra transaction)."""
    u = await session.get(User, user_id)
    return u is not None and u.role in ("owner", "admin")


async def _snapshot_rows(user_id: UUID, is_admin: bool, session):
    """Most-recent sessions query body, using caller-supplied session/is_admin."""
    if is_admin:
        del_stmt = (
            select(literal(1))
            .select_from(RecordingFile)
            .where(RecordingFile.state == "deleting")
            .limit(1)
        )
    else:
        del_stmt = (
            select(literal(1))
            .select_from(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(
                UserTarget.user_id == user_id,
                RecordingFile.state == "deleting",
            )
            .limit(1)
        )
    del_res = await session.execute(del_stmt)
    has_deleting = del_res.scalar() is not None

    if is_admin:
        stmt = (
            select(
                RecordingSession.id,
                RecordingSession.status,
                RecordingSession.target_id,
                RecordingSession.started_at,
                RecordingSession.error_message,
                RecordingSession.phase,
                RecordingSession.progress_done,
                RecordingSession.progress_total,
                RecordingSession.progress_bytes_done,
                RecordingSession.progress_bytes_total,
                RecordingSession.progress_updated_at,
                literal(has_deleting).label("deleting_exists"),
            )
            .order_by(RecordingSession.created_at.desc())
            .limit(_RECENT_SESSION_LIMIT)
        )
    else:
        stmt = (
            select(
                RecordingSession.id,
                RecordingSession.status,
                RecordingSession.target_id,
                RecordingSession.started_at,
                RecordingSession.error_message,
                RecordingSession.phase,
                RecordingSession.progress_done,
                RecordingSession.progress_total,
                RecordingSession.progress_bytes_done,
                RecordingSession.progress_bytes_total,
                RecordingSession.progress_updated_at,
                literal(has_deleting).label("deleting_exists"),
            )
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user_id)
            .order_by(RecordingSession.created_at.desc())
            .limit(_RECENT_SESSION_LIMIT)
        )
    return (await session.execute(stmt)).all()


async def _live_target_ids(user_id: UUID, is_admin: bool, session) -> set[UUID]:
    """Live-target query body, using caller-supplied session/is_admin."""
    if is_admin:
        stmt = select(Target.id).where(Target.is_live.is_(True))
    else:
        stmt = (
            select(Target.id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user_id, Target.is_live.is_(True))
        )
    return set((await session.execute(stmt)).scalars().all())


async def _deleting_rows(user_id: UUID, is_admin: bool, session):
    """Deleting-recordings query body, using caller-supplied session/is_admin."""
    if is_admin:
        stmt = (
            select(
                RecordingFile.id,
                RecordingFile.delete_progress_done,
                RecordingFile.delete_progress_total,
                RecordingFile.state,
                RecordingFile.delete_error,
            )
            .where(RecordingFile.state == "deleting")
        )
    else:
        stmt = (
            select(
                RecordingFile.id,
                RecordingFile.delete_progress_done,
                RecordingFile.delete_progress_total,
                RecordingFile.state,
                RecordingFile.delete_error,
            )
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(
                UserTarget.user_id == user_id,
                RecordingFile.state == "deleting",
            )
        )
    return (await session.execute(stmt)).all()


async def _snapshots_for_user(user_id: UUID):
    """Run the role check and all three read-only snapshots in ONE transaction.

    Returns ``(rows, live_target_ids, deleting_rows, errors)``. ``errors`` maps
    "snapshot" / "live" / "deleting" to an error string for any query that
    failed. Per-query failures are captured (instead of aborting the whole
    call) so the caller keeps the legacy distinct log messages and the
    partial-failure behavior of the old separate-transaction helpers.
    """
    rows = None
    live_target_ids: set[UUID] = set()
    deleting_rows = []
    errors: dict[str, str] = {}
    async with session_scope() as session:
        # Role check reuses this session: one transaction per user/cycle total
        # (down from 2-3 separate read transactions in the original code).
        is_admin = await _is_admin_in_session(session, user_id)
        try:
            rows = await _snapshot_rows(user_id, is_admin, session)
        except Exception as exc:  # noqa: BLE001
            errors["snapshot"] = str(exc)
        try:
            live_target_ids = await _live_target_ids(user_id, is_admin, session)
        except Exception as exc:  # noqa: BLE001
            errors["live"] = str(exc)
        try:
            deleting_rows = await _deleting_rows(user_id, is_admin, session)
        except Exception as exc:  # noqa: BLE001
            errors["deleting"] = str(exc)
    return rows, live_target_ids, deleting_rows, errors


async def _snapshot(user_id: UUID, is_admin: bool | None = None, session=None):
    """Most-recent sessions belonging to this user's targets (bounded).

    Kept as a thin compatibility wrapper (imported by tests). When called with
    just ``user_id`` it computes ``is_admin`` itself and opens its own session;
    the broadcaster instead passes a precomputed ``is_admin`` plus a shared
    session so no per-helper User re-fetch or extra transaction is needed.
    """
    if session is None:
        async with session_scope() as owned:
            return await _snapshot(user_id, is_admin=is_admin, session=owned)
    if is_admin is None:
        is_admin = await _is_admin_in_session(session, user_id)
    return await _snapshot_rows(user_id, is_admin, session)


async def _live_targets_snapshot(
    user_id: UUID, is_admin: bool | None = None, session=None
) -> set[UUID]:
    """Compatibility wrapper: live target ids (see _live_target_ids)."""
    if session is None:
        async with session_scope() as owned:
            return await _live_targets_snapshot(user_id, is_admin=is_admin, session=owned)
    if is_admin is None:
        is_admin = await _is_admin_in_session(session, user_id)
    return await _live_target_ids(user_id, is_admin, session)


async def _deleting_snapshot(user_id: UUID, is_admin: bool | None = None, session=None):
    """Compatibility wrapper: recordings in 'deleting' state (see _deleting_rows)."""
    if session is None:
        async with session_scope() as owned:
            return await _deleting_snapshot(user_id, is_admin=is_admin, session=owned)
    if is_admin is None:
        is_admin = await _is_admin_in_session(session, user_id)
    return await _deleting_rows(user_id, is_admin, session)



class UploadStartTimes(dict):
    """Dictionary lưu trữ upload start times theo (user_id, sid) để cô lập multi-user,
    đồng thời hỗ trợ tra cứu fallback theo sid đơn để giữ tương thích ngược với test suite."""

    def __getitem__(self, key: Any) -> Any:
        if key in self:
            return super().__getitem__(key)
        if isinstance(key, UUID):
            for k, v in self.items():
                if isinstance(k, tuple) and len(k) == 2 and k[1] == key:
                    return v
        return super().__getitem__(key)

    def get(self, key: Any, default: Any = None) -> Any:
        try:
            return self[key]
        except KeyError:
            return default

    def pop(self, key: Any, default: Any = None) -> Any:
        if key in self:
            return super().pop(key)
        if isinstance(key, UUID):
            for k in list(self.keys()):
                if isinstance(k, tuple) and len(k) == 2 and k[1] == key:
                    return super().pop(k)
        return default


class SSEBroadcaster:
    def __init__(self) -> None:
        self._subscribers: dict[asyncio.Queue, UUID] = {}
        self._closed: dict[asyncio.Queue, asyncio.Event] = {}
        self._user_state: dict[UUID, dict[str, Any]] = {}
        self._upload_start_times: UploadStartTimes = UploadStartTimes()
        self._task: asyncio.Task | None = None

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)

    def subscribe(self, user_id: UUID) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=32)
        self._subscribers[q] = user_id
        self._closed[q] = asyncio.Event()
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._poll_loop())
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.pop(q, None)
        closed = self._closed.pop(q, None)
        if closed is not None:
            closed.set()

    async def shutdown(self) -> None:
        """Hủy background task một cách êm khi app tắt (tránh 'Task was destroyed')."""
        task = self._task
        self._task = None
        self._subscribers.clear()
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    def close_event(self, q: asyncio.Queue) -> asyncio.Event:
        return self._closed[q]

    def _disconnect_slow_subscriber(self, q: asyncio.Queue, user_id: UUID) -> None:
        self._subscribers.pop(q, None)
        closed = self._closed.get(q)
        if closed is not None:
            closed.set()
        log.warning("sse.slow_subscriber", user_id=str(user_id))

    def _enqueue(self, q: asyncio.Queue, event: str, event_type: str, user_id: UUID) -> None:
        """Enqueue event if queue has room. Drop progress or disconnect subscriber if full."""
        try:
            q.put_nowait(event)
            return
        except asyncio.QueueFull:
            if event_type in DROPPABLE_EVENT_TYPES:
                log.debug("sse.event_dropped", user_id=str(user_id), event_type=event_type)
                return
            self._disconnect_slow_subscriber(q, user_id)

    async def _poll_loop(self) -> None:
        log.info("sse.broadcaster.started")
        try:
            while self._subscribers:
                active_any = False
                active_users = set(self._subscribers.values())
                active_sessions: set[UUID] = set()

                for user_id in active_users:
                    # All snapshot queries + the role check share ONE transaction
                    # (previously each helper opened its own transaction and
                    # re-fetched the User row).
                    try:
                        rows, db_live_targets, deleting_rows, snap_errors = (
                            await _snapshots_for_user(user_id)
                        )
                    except Exception as exc:  # noqa: BLE001
                        log.warning("sse.snapshot_failed", user_id=str(user_id), err=str(exc))
                        continue

                    if "snapshot" in snap_errors:
                        log.warning(
                            "sse.snapshot_failed", user_id=str(user_id), err=snap_errors["snapshot"]
                        )
                        continue
                    if "live" in snap_errors:
                        log.warning(
                            "sse.live_snapshot_failed",
                            user_id=str(user_id),
                            err=snap_errors["live"],
                        )
                        db_live_targets = set()
                    if "deleting" in snap_errors:
                        log.warning(
                            "sse.deleting_snapshot_failed",
                            user_id=str(user_id),
                            err=snap_errors["deleting"],
                        )
                        deleting_rows = []

                    state = self._user_state.setdefault(
                        user_id,
                        {
                            "seeded": False,
                            "live_targets": set(),
                            "session_status": {},
                            "last_upload_progress": {},
                            "upload_start_times": {},
                        },
                    )

                    new_live: set[UUID] = set(db_live_targets)
                    new_status: dict[UUID, str] = {}
                    transitions: list[dict] = []
                    progress: list[dict] = []

                    deleting_exists = False
                    for row in rows:
                        (
                            sid,
                            status,
                            tid,
                            started_at,
                            err,
                            phase,
                            done,
                            total,
                            bytes_done,
                            bytes_total,
                            updated_at,
                            del_exists,
                        ) = row
                        if del_exists:
                            deleting_exists = True
                        new_status[sid] = status
                        if status in _ACTIVE_STATES:
                            active_sessions.add(sid)
                            active_any = True
                            # "finalizing" = stream da tat, footage dang upload:
                            # khong duoc tinh nhu live (gui sai target.went_live
                            # va giu override LIVE tren UI mai mai).
                            if status in ("pending", "claimed", "recording"):
                                new_live.add(tid)

                        if status == "recording" and started_at is not None:
                            # SQLite tra ve datetime khong co tzinfo; Postgres thi co.
                            # Khong chuan hoa se loi: can't subtract offset-naive
                            # and offset-aware datetimes.
                            if started_at.tzinfo is None:
                                started_at = started_at.replace(tzinfo=UTC)
                            duration = int((_utcnow() - started_at).total_seconds())
                            progress.append(
                                {
                                    "type": "session.progress",
                                    "session_id": str(sid),
                                    "duration_seconds": max(duration, 0),
                                }
                            )

                        # upload_progress chi phat khi session dang FINALIZING (stream
                        # da tat, footage dang upload len Telegram). Session dang
                        # "recording" da co session.progress (duration) — phat them
                        # upload_progress o day gay FE hien thanh "recording 0% ETA —"
                        # sai lech tren trang /targets.
                        if status == "finalizing" and (phase is not None or total > 0):
                            if bytes_total > 0:
                                raw_pct = (bytes_done / bytes_total) * 100
                            elif total > 0:
                                raw_pct = (done / total) * 100
                            else:
                                raw_pct = 0.0
                            percent = round(min(max(raw_pct, 0.0), 100.0), 1)

                            eta_seconds: int | None = None
                            if phase == "done" or (total > 0 and done == total):
                                eta_seconds = 0
                            else:
                                key = (user_id, sid)
                                if key not in self._upload_start_times:
                                    if sid in self._upload_start_times:
                                        self._upload_start_times[key] = self._upload_start_times[sid]
                                    else:
                                        self._upload_start_times[key] = (
                                            time.monotonic(),
                                            bytes_done,
                                            done,
                                        )
                                start_t, base_bytes, base_done = self._upload_start_times[key]
                                elapsed = time.monotonic() - start_t

                                if bytes_total > 0:
                                    delta_bytes = bytes_done - base_bytes
                                    if elapsed >= 1.0 and delta_bytes > 0:
                                        speed = delta_bytes / elapsed
                                        rem_bytes = max(0, bytes_total - bytes_done)
                                        eta_seconds = (
                                            int(round(rem_bytes / speed)) if speed > 0 else None
                                        )
                                elif total > 0:
                                    delta_seg = done - base_done
                                    if elapsed >= 1.0 and delta_seg > 0:
                                        speed = delta_seg / elapsed
                                        rem_seg = max(0, total - done)
                                        eta_seconds = (
                                            int(round(rem_seg / speed)) if speed > 0 else None
                                        )

                            curr_progress_key = (phase or "uploading", done, bytes_done)
                            prev_progress_key = state.get("last_upload_progress", {}).get(sid)
                            if curr_progress_key != prev_progress_key:
                                state.setdefault("last_upload_progress", {})[sid] = (
                                    curr_progress_key
                                )
                                progress.append(
                                    {
                                        "type": "session.upload_progress",
                                        "session_id": str(sid),
                                        "target_id": str(tid),
                                        "phase": phase or "uploading",
                                        "done": done,
                                        "total": total,
                                        "bytes_done": bytes_done,
                                        "bytes_total": bytes_total,
                                        "percent": percent,
                                        "eta_seconds": eta_seconds,
                                    }
                                )
                        elif status not in _ACTIVE_STATES or phase in ("done", "failed"):
                            self._upload_start_times.pop((user_id, sid), None)
                            self._upload_start_times.pop(sid, None)
                            state.get("last_upload_progress", {}).pop(sid, None)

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

                    last_del = state.setdefault("last_delete_progress", {})
                    # deleting_rows was fetched together with the other snapshots
                    # in the single combined transaction above. Keep the legacy
                    # gate so behavior is identical when there is nothing to
                    # track (no deleting rows and no prior progress state).
                    should_check_deleting = deleting_exists or bool(last_del)
                    if not should_check_deleting:
                        deleting_rows = []

                    curr_deleting_ids: set[UUID] = set()

                    for rec_id, done, total, st, err in deleting_rows:
                        curr_deleting_ids.add(rec_id)
                        active_any = True

                        raw_pct = (done / total * 100.0) if total > 0 else 0.0
                        percent = round(min(max(raw_pct, 0.0), 100.0), 1)

                        curr_key = (done, total, st)
                        if last_del.get(rec_id) != curr_key:
                            last_del[rec_id] = curr_key
                            progress.append(
                                {
                                    "type": "recording.delete_progress",
                                    "recording_id": str(rec_id),
                                    "done": done,
                                    "total": total,
                                    "percent": percent,
                                    "state": st,
                                }
                            )

                    prev_deleting_ids = set(last_del.keys())
                    finished_deleting = prev_deleting_ids - curr_deleting_ids

                    if finished_deleting:
                        async with session_scope() as session:
                            stmt = select(
                                RecordingFile.id,
                                RecordingFile.state,
                                RecordingFile.delete_error,
                            ).where(RecordingFile.id.in_(list(finished_deleting)))
                            res = await session.execute(stmt)
                            db_rows = {row[0]: (row[1], row[2]) for row in res.all()}

                        for finished_id in finished_deleting:
                            last_del.pop(finished_id, None)
                            final_st, err_msg = db_rows.get(finished_id, ("deleted", None))

                            percent = 100.0 if final_st == "deleted" else 0.0
                            progress.append(
                                {
                                    "type": "recording.delete_progress",
                                    "recording_id": str(finished_id),
                                    "done": 0,
                                    "total": 0,
                                    "percent": percent,
                                    "state": final_st,
                                    "error": err_msg if final_st == "active" else None,
                                }
                            )

                    # Export progress
                    last_export = state.setdefault("last_export_progress", {})
                    current_jobs = export_jobs.jobs_for_user(user_id)
                    curr_job_ids = set()

                    for job in current_jobs:
                        curr_job_ids.add(job.job_id)
                        if job.state in ("queued", "running"):
                            active_any = True

                        qpos = export_jobs.queue_position(job.job_id)
                        job.queue_position_snapshot = qpos

                        curr_key = (
                            f"{job.state}:{job.phase}",
                            round(job.percent, 1),
                            qpos,
                            str(job.recording_id),
                        )
                        prev_val = last_export.get(job.job_id)
                        if prev_val is None or prev_val[:3] != curr_key[:3]:
                            last_export[job.job_id] = curr_key
                            progress.append(
                                {
                                    "type": "recording.export_progress",
                                    "job_id": job.job_id,
                                    "recording_id": str(job.recording_id),
                                    "state": job.state,
                                    "phase": job.phase,
                                    "percent": job.percent,
                                    "queue_position": qpos,
                                    "error": job.error,
                                }
                            )

                    prev_job_ids = set(last_export.keys())
                    expired_job_ids = prev_job_ids - curr_job_ids
                    for expired_id in expired_job_ids:
                        prev_val = last_export.pop(expired_id, None)
                        if prev_val:
                            progress.append(
                                {
                                    "type": "recording.export_progress",
                                    "job_id": expired_id,
                                    "recording_id": prev_val[3],
                                    "state": "expired",
                                    "percent": 0.0,
                                    "queue_position": 0,
                                    "error": None,
                                }
                            )

                    state["live_targets"] = new_live
                    state["session_status"] = new_status
                    state["seeded"] = True

                    events_to_send = [(e["type"], _sse(e)) for e in (transitions + progress)]
                    if events_to_send:
                        for q, uid in list(self._subscribers.items()):
                            if uid == user_id:
                                for etype, ev in events_to_send:
                                    self._enqueue(q, ev, etype, uid)

                # Clean up stale session tracking state across cycles.
                # Key là tuple (user_id, sid) nhưng active_sessions là set[UUID],
                # so trực tiếp tuple in set[UUID] luôn False -> ETA reset mỗi cycle.
                self._upload_start_times = {
                    k: v
                    for k, v in self._upload_start_times.items()
                    if (k[1] if isinstance(k, tuple) else k) in active_sessions
                }
                for u_state in self._user_state.values():
                    if "last_upload_progress" in u_state:
                        u_state["last_upload_progress"] = {
                            k: v
                            for k, v in u_state["last_upload_progress"].items()
                            if k in active_sessions
                        }

                for stale_uid in list(self._user_state.keys()):
                    if stale_uid not in active_users:
                        self._user_state.pop(stale_uid, None)

                # Keep-alive is emitted by the SSE generator's own 15s timeout
                # (see event_gen below); emitting one here every cycle added
                # redundant wire traffic, so it was removed.

                # Adaptive interval: ~2s when active, ~10s when idle.
                # Nhip idle truoc day la 5s: 17.280 chu ky/ngay, moi chu ky la
                # mot snapshot query tren MOI user dang mo tab. Khi khong co
                # phien nao chay thi khong co gi de bao, nen 10s la du.
                idle = float(
                    getattr(get_settings(), "sse_idle_interval_seconds", 10.0)
                )
                interval = 2.0 if active_any else idle
                await asyncio.sleep(interval)
        finally:
            log.info("sse.broadcaster.stopped")
            self._user_state.clear()


broadcaster = SSEBroadcaster()


@router.get("/stream")
async def stream(
    request: Request,
    uid: str = Query(...),
    exp: str = Query(...),
    sig: str = Query(...),
):
    """Forward DB-derived live events to the browser as Server-Sent Events.

    Xac thuc bang ticket HMAC ngan han (uid+exp+sig) thay vi api key raw trong
    URL: api key dai han khong bao gio roi vao log cua proxy/CDN.
    """
    user = await _authenticate_ticket(uid, exp, sig)
    if user is None:
        raise HTTPException(status_code=401, detail="unauthorized")

    q = broadcaster.subscribe(user.id)
    closed = broadcaster.close_event(q)
    log.info("sse.stream_opened", user_id=str(user.id), subscribers=broadcaster.subscriber_count)

    async def event_gen():
        yield _sse({"type": "hello"})
        active_tasks = set()
        try:
            while True:
                if await request.is_disconnected():
                    break
                get_event = asyncio.create_task(q.get())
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
            broadcaster.unsubscribe(q)
            log.info("sse.stream_closed", user_id=str(user.id), subscribers=broadcaster.subscriber_count)

    headers = {
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
    }
    return StreamingResponse(event_gen(), media_type="text/event-stream", headers=headers)

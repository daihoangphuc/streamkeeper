"""SSE Fan-Out Broadcaster and DB snapshot helpers for /api/v1/events."""
from __future__ import annotations

import asyncio
import json
import time
from dataclasses import dataclass
from typing import Any
from uuid import UUID

try:
    import orjson as _orjson
except ImportError:  # pragma: no cover - fallback when optional orjson is absent
    _orjson = None

from sqlalchemy import literal, select

from apps.api.auth import is_admin_user
from apps.api.export_jobs import export_jobs
from apps.api.schemas import sanitize_public_error_text
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import RecordingFile, RecordingSession, Target, User, UserTarget
from packages.db.session import session_scope

log = get_logger("api.events")

ACTIVE_STATES = ("pending", "claimed", "recording", "finalizing")
RECENT_SESSION_LIMIT = 300

DROPPABLE_EVENT_TYPES = frozenset({
    "session.progress",
    "session.upload_progress",
    "recording.delete_progress",
    "recording.export_progress",
})


def format_sse(payload: dict) -> str:
    if _orjson is not None:
        return f"data: {_orjson.dumps(payload).decode('utf-8')}\n\n"
    return f"data: {json.dumps(payload)}\n\n"


@dataclass(slots=True)
class SharedPollSnapshot:
    """Single-transaction global snapshot shared across all connected SSE users."""

    admin_user_ids: set[UUID]
    user_targets: dict[UUID, set[UUID]]
    all_sessions: list[tuple[Any, ...]]
    live_targets: set[UUID]
    deleting_files: list[tuple[UUID, int, int, str, str | None, UUID]]


async def fetch_shared_poll_snapshot(active_users: set[UUID]) -> SharedPollSnapshot:
    """Fetch SSE poll data for ALL connected users in ONE DB transaction (O(1) queries)."""
    session_cols = (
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
    )
    async with session_scope() as session:
        user_ids = list(active_users)
        users = (
            await session.execute(select(User).where(User.id.in_(user_ids)))
        ).scalars().all()
        admin_user_ids = {u.id for u in users if is_admin_user(u)}

        non_admin_ids = [uid for uid in user_ids if uid not in admin_user_ids]
        user_targets: dict[UUID, set[UUID]] = {uid: set() for uid in non_admin_ids}
        if non_admin_ids:
            ut_rows = (
                await session.execute(
                    select(UserTarget.user_id, UserTarget.target_id).where(
                        UserTarget.user_id.in_(non_admin_ids)
                    )
                )
            ).all()
            for uid, tid in ut_rows:
                user_targets.setdefault(uid, set()).add(tid)

        recent_rows = (
            await session.execute(
                select(*session_cols)
                .order_by(RecordingSession.created_at.desc())
                .limit(RECENT_SESSION_LIMIT)
            )
        ).all()
        active_rows = (
            await session.execute(
                select(*session_cols).where(RecordingSession.status.in_(ACTIVE_STATES))
            )
        ).all()
        seen_sids: set[UUID] = set()
        merged_sessions: list[tuple[Any, ...]] = []
        for row in (*active_rows, *recent_rows):
            sid = row[0]
            if sid not in seen_sids:
                seen_sids.add(sid)
                merged_sessions.append(tuple(row))

        live_targets = set(
            (await session.execute(select(Target.id).where(Target.is_live.is_(True))))
            .scalars()
            .all()
        )
        deleting_files = [
            tuple(r)
            for r in (
                await session.execute(
                    select(
                        RecordingFile.id,
                        RecordingFile.delete_progress_done,
                        RecordingFile.delete_progress_total,
                        RecordingFile.state,
                        RecordingFile.delete_error,
                        RecordingSession.target_id,
                    )
                    .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                    .where(RecordingFile.state == "deleting")
                )
            ).all()
        ]

    return SharedPollSnapshot(
        admin_user_ids=admin_user_ids,
        user_targets=user_targets,
        all_sessions=merged_sessions,
        live_targets=live_targets,
        deleting_files=deleting_files,
    )


def slice_snapshot_for_user(
    shared: SharedPollSnapshot,
    user_id: UUID,
) -> tuple[list[tuple[Any, ...]], set[UUID], list[tuple[Any, ...]]]:
    """Project a SharedPollSnapshot onto a single user's tenant scope in memory."""
    if user_id in shared.admin_user_ids:
        deleting_rows = [row[:5] for row in shared.deleting_files]
        has_deleting = bool(deleting_rows)
        rows = [(*row, has_deleting) for row in shared.all_sessions[:RECENT_SESSION_LIMIT]]
        return rows, set(shared.live_targets), deleting_rows

    owned = shared.user_targets.get(user_id, set())
    if not owned:
        return [], set(), []
    deleting_rows = [row[:5] for row in shared.deleting_files if row[5] in owned]
    has_deleting = bool(deleting_rows)
    rows = [
        (*row, has_deleting)
        for row in shared.all_sessions
        if row[2] in owned
    ][:RECENT_SESSION_LIMIT]
    return rows, shared.live_targets & owned, deleting_rows


async def _is_admin_in_session(session, user_id: UUID) -> bool:
    """Role check using an already-open session (no extra transaction)."""
    u = await session.get(User, user_id)
    return u is not None and is_admin_user(u)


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

    base_cols = (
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
    if is_admin:
        stmt = (
            select(*base_cols)
            .order_by(RecordingSession.created_at.desc())
            .limit(RECENT_SESSION_LIMIT)
        )
    else:
        stmt = (
            select(*base_cols)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user_id)
            .order_by(RecordingSession.created_at.desc())
            .limit(RECENT_SESSION_LIMIT)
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
    base_cols = (
        RecordingFile.id,
        RecordingFile.delete_progress_done,
        RecordingFile.delete_progress_total,
        RecordingFile.state,
        RecordingFile.delete_error,
    )
    if is_admin:
        stmt = select(*base_cols).where(RecordingFile.state == "deleting")
    else:
        stmt = (
            select(*base_cols)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(
                UserTarget.user_id == user_id,
                RecordingFile.state == "deleting",
            )
        )
    return (await session.execute(stmt)).all()


async def snapshots_for_user(user_id: UUID):
    """Run the role check and all three read-only snapshots in ONE transaction."""
    rows = None
    live_target_ids: set[UUID] = set()
    deleting_rows = []
    errors: dict[str, str] = {}
    async with session_scope() as session:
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


async def compat_snapshot(user_id: UUID, is_admin: bool | None = None, session=None):
    """Compatibility wrapper for tests inspecting session snapshots."""
    if session is None:
        async with session_scope() as owned:
            return await compat_snapshot(user_id, is_admin=is_admin, session=owned)
    if is_admin is None:
        is_admin = await _is_admin_in_session(session, user_id)
    return await _snapshot_rows(user_id, is_admin, session)


class UploadStartTimes(dict):
    """Multi-tenant keyed upload start times with legacy single-session fallback lookup."""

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
        """Cancel the background broadcaster cleanly on app shutdown."""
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
        """Enqueue event if channel has capacity; drop progress or disconnect slow subscriber."""
        try:
            q.put_nowait(event)
            return
        except asyncio.QueueFull:
            if event_type in DROPPABLE_EVENT_TYPES:
                log.debug("sse.event_dropped", user_id=str(user_id), event_type=event_type)
                return
            self._disconnect_slow_subscriber(q, user_id)

    def _compute_upload_progress_event(
        self,
        user_id: UUID,
        state: dict[str, Any],
        sid: UUID,
        tid: UUID,
        phase: str | None,
        done: int,
        total: int,
        bytes_done: int,
        bytes_total: int,
    ) -> dict[str, Any] | None:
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
                    eta_seconds = int(round(rem_bytes / speed)) if speed > 0 else None
            elif total > 0:
                delta_seg = done - base_done
                if elapsed >= 1.0 and delta_seg > 0:
                    speed = delta_seg / elapsed
                    rem_seg = max(0, total - done)
                    eta_seconds = int(round(rem_seg / speed)) if speed > 0 else None

        curr_progress_key = (phase or "uploading", done, bytes_done)
        prev_progress_key = state.get("last_upload_progress", {}).get(sid)
        if curr_progress_key == prev_progress_key:
            return None
        state.setdefault("last_upload_progress", {})[sid] = curr_progress_key
        return {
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

    async def _process_user(
        self,
        user_id: UUID,
        active_sessions: set[UUID],
        shared: SharedPollSnapshot | None = None,
    ) -> tuple[bool, list[tuple[str, str]]]:
        if shared is not None:
            rows, db_live_targets, deleting_rows = slice_snapshot_for_user(shared, user_id)
            snap_errors: dict[str, str] = {}
        else:
            try:
                rows, db_live_targets, deleting_rows, snap_errors = await snapshots_for_user(user_id)
            except Exception as exc:  # noqa: BLE001
                log.warning("sse.snapshot_failed", user_id=str(user_id), err=str(exc))
                return False, []

        if "snapshot" in snap_errors:
            log.warning("sse.snapshot_failed", user_id=str(user_id), err=snap_errors["snapshot"])
            return False, []
        if "live" in snap_errors:
            log.warning("sse.live_snapshot_failed", user_id=str(user_id), err=snap_errors["live"])
            db_live_targets = set()
        if "deleting" in snap_errors:
            log.warning("sse.deleting_snapshot_failed", user_id=str(user_id), err=snap_errors["deleting"])
            deleting_rows = []

        state = self._user_state.setdefault(
            user_id,
            {
                "seeded": False,
                "live_targets": set(),
                "session_status": {},
                "last_upload_progress": {},
            },
        )

        active_any = False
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
                _updated_at,
                del_exists,
            ) = row
            if del_exists:
                deleting_exists = True
            new_status[sid] = status
            if status in ACTIVE_STATES:
                active_sessions.add(sid)
                active_any = True
                if status in ("pending", "claimed", "recording"):
                    new_live.add(tid)

            if status == "recording" and started_at is not None:
                started_utc = as_utc(started_at)
                if started_utc is not None:
                    duration = int((utc_now() - started_utc).total_seconds())
                    progress.append(
                        {
                            "type": "session.progress",
                            "session_id": str(sid),
                            "duration_seconds": max(duration, 0),
                        }
                    )

            if status == "finalizing" and (phase is not None or total > 0):
                up_ev = self._compute_upload_progress_event(
                    user_id, state, sid, tid, phase, done, total, bytes_done, bytes_total
                )
                if up_ev is not None:
                    progress.append(up_ev)
            elif status not in ACTIVE_STATES or phase in ("done", "failed"):
                self._upload_start_times.pop((user_id, sid), None)
                self._upload_start_times.pop(sid, None)
                state.get("last_upload_progress", {}).pop(sid, None)

            if state["seeded"]:
                prev = state["session_status"].get(sid)
                if prev != status:
                    if status in ACTIVE_STATES and (prev is None or prev not in ACTIVE_STATES):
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
                                "error": sanitize_public_error_text(err) or "",
                            }
                        )

        if state["seeded"]:
            for tid in new_live - state["live_targets"]:
                transitions.append({"type": "target.went_live", "target_id": str(tid)})
            for tid in state["live_targets"] - new_live:
                transitions.append({"type": "target.went_offline", "target_id": str(tid)})

        last_del = state.setdefault("last_delete_progress", {})
        if not (deleting_exists or bool(last_del)):
            deleting_rows = []

        curr_deleting_ids: set[UUID] = set()
        for rec_id, done, total, st, _err in deleting_rows:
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

        finished_deleting = set(last_del.keys()) - curr_deleting_ids
        if finished_deleting:
            async with session_scope() as session:
                stmt = select(
                    RecordingFile.id,
                    RecordingFile.state,
                    RecordingFile.delete_error,
                ).where(RecordingFile.id.in_(list(finished_deleting)))
                res = await session.execute(stmt)
                db_rows = {r[0]: (r[1], r[2]) for r in res.all()}
            for finished_id in finished_deleting:
                last_del.pop(finished_id, None)
                final_st, err_msg = db_rows.get(finished_id, ("deleted", None))
                progress.append(
                    {
                        "type": "recording.delete_progress",
                        "recording_id": str(finished_id),
                        "done": 0,
                        "total": 0,
                        "percent": 100.0 if final_st == "deleted" else 0.0,
                        "state": final_st,
                        "error": (
                            sanitize_public_error_text(err_msg) if final_st == "active" else None
                        ),
                    }
                )

        last_export = state.setdefault("last_export_progress", {})
        current_jobs = export_jobs.jobs_for_user(user_id)
        curr_job_ids: set[str] = set()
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
                        "error": sanitize_public_error_text(job.error),
                    }
                )

        for expired_id in set(last_export.keys()) - curr_job_ids:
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

        return active_any, [(e["type"], format_sse(e)) for e in (transitions + progress)]

    async def _poll_loop(self) -> None:
        log.info("sse.broadcaster.started")
        try:
            while self._subscribers:
                active_any = False
                active_users = set(self._subscribers.values())
                active_sessions: set[UUID] = set()

                shared: SharedPollSnapshot | None = None
                if active_users:
                    try:
                        shared = await fetch_shared_poll_snapshot(active_users)
                    except Exception as exc:  # noqa: BLE001
                        log.warning("sse.shared_snapshot_failed", err=str(exc))

                if shared is not None:
                    # Build user -> subscriber queues map once per tick (O(S) instead of O(U * S)).
                    queues_by_user: dict[UUID, list[asyncio.Queue]] = {}
                    for q, uid in list(self._subscribers.items()):
                        queues_by_user.setdefault(uid, []).append(q)

                    for user_id in active_users:
                        user_active, events_to_send = await self._process_user(
                            user_id, active_sessions, shared=shared
                        )
                        if user_active:
                            active_any = True
                        if events_to_send:
                            for q in queues_by_user.get(user_id, ()):
                                for etype, ev in events_to_send:
                                    self._enqueue(q, ev, etype, user_id)

                # Preserve UploadStartTimes class on re-build so fallback SID lookups keep working.
                self._upload_start_times = UploadStartTimes(
                    {
                        k: v
                        for k, v in self._upload_start_times.items()
                        if (k[1] if isinstance(k, tuple) else k) in active_sessions
                    }
                )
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

                idle = float(getattr(get_settings(), "sse_idle_interval_seconds", 10.0))
                await asyncio.sleep(2.0 if active_any else idle)
        finally:
            log.info("sse.broadcaster.stopped")
            self._user_state.clear()

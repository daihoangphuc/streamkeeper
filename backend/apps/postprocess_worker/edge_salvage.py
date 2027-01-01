"""Salvage and split-session recovery for disconnected Edge Worker recordings.

When an Edge Worker node dies mid-recording, segments already uploaded via
``POST /api/v1/nodes/upload-segment`` live safely in storage under
``{session_id}/seg_*.ts`` (tracked in ``telegram_objects`` for Telegram storage,
or on local/S3 storage), but no ``index.m3u8`` or ``RecordingFile`` exists yet.

Instead of resetting the same ``session_id`` to ``pending`` (which abandons or
collides with already-uploaded segments) or marking the session ``failed``, this
module:
1. Builds and uploads a VOD ``{session_id}/index.m3u8`` from the uploaded segments.
2. Marks the disconnected session ``finished`` and creates ``RecordingFile``
   rows via ``finalize_session_recordings_for_windows``.
3. If the target is still active and ``stop_requested`` is False, opens a fresh
   ``pending`` ``RecordingSession`` (Part 2) so Master or another healthy node
   immediately resumes recording without waiting for the next poller cycle.
"""
from __future__ import annotations

import asyncio
import os
import re
import tempfile
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.exc import IntegrityError

from apps.postprocess_worker.finalize import close_playlist
from apps.postprocess_worker.window_finalize import finalize_session_recordings_for_windows
from packages.core.hls import SEGMENT_NAME_RE, is_safe_hls_init
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target, TelegramObject
from packages.db.session import session_scope, storage_key_prefix_filter
from packages.db.storage_routing import get_session_storage_credentials
from packages.storage import get_storage

log = get_logger("edge_salvage")

_THUMB_RE = re.compile(r"^thumb\.(?:jpg|jpeg|webp|png)$")
_SALVAGE_LOCKS: dict[uuid.UUID, asyncio.Lock] = {}


def _build_vod_manifest_text(
    segment_names: list[str],
    seg_duration: float,
    *,
    init_uri: str | None = None,
) -> str:
    target_dur = max(1, int(round(seg_duration)))
    safe_init = init_uri if (init_uri and is_safe_hls_init(init_uri)) else None
    is_fmp4 = bool(safe_init) or any(name.lower().endswith(".m4s") for name in segment_names)
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7" if is_fmp4 else "#EXT-X-VERSION:3",
        f"#EXT-X-TARGETDURATION:{target_dur}",
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ]
    if is_fmp4:
        lines.append("#EXT-X-INDEPENDENT-SEGMENTS")
        if safe_init:
            lines.append(f'#EXT-X-MAP:URI="{safe_init}"')
    for name in segment_names:
        lines.append(f"#EXTINF:{seg_duration:.6f},")
        lines.append(name)
    lines.append("#EXT-X-ENDLIST")
    return "\n".join(lines) + "\n"


def _write_temp_manifest(content: str) -> str:
    with tempfile.NamedTemporaryFile(
        delete=False, suffix=".m3u8", mode="w", encoding="utf-8"
    ) as tmp:
        tmp.write(content)
        return tmp.name


def _seg_sort_key(item: tuple[str, int]) -> tuple[int, str]:
    match = SEGMENT_NAME_RE.match(item[0])
    return (int(match.group(1)) if match else 0, item[0])


def _scan_local_dir_artifacts(
    session_dir: str, prefix: str
) -> tuple[list[tuple[str, int]], str | None, str | None]:
    segments: list[tuple[str, int]] = []
    thumb_key: str | None = None
    init_names: list[str] = []
    if not os.path.isdir(session_dir):
        return segments, thumb_key, None
    try:
        for entry in os.scandir(session_dir):
            if not entry.is_file():
                continue
            name = entry.name
            if SEGMENT_NAME_RE.match(name):
                try:
                    sz = entry.stat().st_size
                except OSError:
                    sz = 0
                segments.append((name, int(sz)))
            elif is_safe_hls_init(name):
                init_names.append(name)
            elif _THUMB_RE.match(name) and thumb_key is None:
                thumb_key = f"{prefix}{name}"
    except OSError:
        return [], None, None
    init_name = "init.mp4" if "init.mp4" in init_names else (sorted(init_names)[0] if init_names else None)
    return segments, thumb_key, init_name


async def _find_uploaded_edge_artifacts(
    session_id: uuid.UUID,
) -> tuple[list[tuple[str, int]], str | None, str | None]:
    """Return numerically sorted ``(segment_filename, size_bytes)`` pairs, optional thumb key, and optional CMAF init filename."""
    prefix = f"{session_id}/"
    async with session_scope() as db:
        rows = (
            await db.execute(
                select(TelegramObject.storage_key, TelegramObject.size_bytes).where(
                    storage_key_prefix_filter(TelegramObject.storage_key, prefix),
                    TelegramObject.state == "uploaded",
                    # Same durable-proof bar as finalize completeness: an
                    # "uploaded" row without file_id may not exist on Telegram.
                    TelegramObject.file_id.is_not(None),
                )
            )
        ).all()

    segments: list[tuple[str, int]] = []
    thumb_key: str | None = None
    init_names: list[str] = []
    for storage_key, size_bytes in rows:
        name = storage_key.rsplit("/", 1)[-1]
        if SEGMENT_NAME_RE.match(name):
            segments.append((name, int(size_bytes or 0)))
        elif is_safe_hls_init(name):
            init_names.append(name)
        elif _THUMB_RE.match(name) and thumb_key is None:
            thumb_key = storage_key

    init_name = "init.mp4" if "init.mp4" in init_names else (sorted(init_names)[0] if init_names else None)
    if not segments:
        settings = get_settings()
        storage = get_storage(settings)
        if getattr(storage, "supports_local_path", False) and hasattr(storage, "resolve"):
            try:
                manifest_abs = storage.resolve(f"{prefix}index.m3u8")
                session_dir = os.path.dirname(manifest_abs)
                local_segs, local_thumb, local_init = await asyncio.to_thread(
                    _scan_local_dir_artifacts, session_dir, prefix
                )
                segments.extend(local_segs)
                if thumb_key is None:
                    thumb_key = local_thumb
                if init_name is None:
                    init_name = local_init
            except Exception:  # noqa: BLE001
                pass

    segments.sort(key=_seg_sort_key)
    return segments, thumb_key, init_name


async def _spawn_continuation_session(
    target_id: uuid.UUID,
    room_external_id: str | None,
    title: str | None,
    node_region: str | None,
) -> uuid.UUID | None:
    """Create a fresh pending session so Master/healthy node resumes live capture."""
    try:
        async with session_scope() as db:
            target = await db.get(Target, target_id)
            if target is None or target.status != "active":
                return None
            cont = RecordingSession(
                target_id=target_id,
                status="pending",
                room_external_id=room_external_id,
                title=title,
                node_region=node_region,
                phase="failover_split",
            )
            db.add(cont)
            await db.flush()
            cont_id = cont.id
        from apps.worker.queue import notify_session_opened
        from apps.worker.smol_autowake import notify_smol_wake_needed

        # A-R2: wake the same-process recorder claim loop for the
        # continuation session (no-op when called from the API process).
        notify_session_opened()
        notify_smol_wake_needed()
        return cont_id
    except IntegrityError:
        # Another active session already exists for this target (uq_recording_sessions_active_target).
        return None


async def salvage_edge_session(
    session_id: uuid.UUID,
    *,
    reason: str = "recovered after edge node disconnect",
    spawn_continuation: bool = True,
) -> bool:
    """Finalize already-uploaded edge segments into a playable recording.

    Returns ``True`` if uploaded segments were salvaged (or already finalized),
    ``False`` if no uploaded segments exist for ``session_id`` (caller should
    fall back to re-dispatching the session as ``pending``).
    """
    lock = _SALVAGE_LOCKS.setdefault(session_id, asyncio.Lock())
    async with lock:
        try:
            return await _salvage_edge_session_locked(
                session_id,
                reason=reason,
                spawn_continuation=spawn_continuation,
            )
        finally:
            if not lock.locked() and _SALVAGE_LOCKS.get(session_id) is lock:
                _SALVAGE_LOCKS.pop(session_id, None)


async def _salvage_lease_still_owned(session_id: uuid.UUID, lease_at: datetime) -> bool:
    async with session_scope() as db:
        row = (
            await db.execute(
                select(RecordingSession.id).where(
                    RecordingSession.id == session_id,
                    RecordingSession.status == "finalizing",
                    RecordingSession.phase == "salvaging",
                    RecordingSession.progress_updated_at == lease_at,
                )
            )
        ).scalar_one_or_none()
        return row is not None


async def _release_salvage_lease(
    session_id: uuid.UUID,
    lease_at: datetime,
    *,
    restore_status: str,
    restore_phase: str | None,
    restore_progress_at: datetime | None = None,
) -> None:
    """Give the session back exactly as found, but only if we still own it."""
    async with session_scope() as db:
        await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_id,
                RecordingSession.status == "finalizing",
                RecordingSession.phase == "salvaging",
                RecordingSession.progress_updated_at == lease_at,
            )
            .values(
                status=restore_status,
                phase=restore_phase,
                progress_updated_at=restore_progress_at,
            )
        )


async def _salvage_edge_session_locked(
    session_id: uuid.UUID,
    *,
    reason: str,
    spawn_continuation: bool,
) -> bool:
    settings = get_settings()
    async with session_scope() as db:
        sess = await db.get(RecordingSession, session_id)
        if sess is None:
            return False
        existing_file = (
            await db.execute(
                select(RecordingFile.id)
                .where(
                    RecordingFile.session_id == session_id,
                    RecordingFile.storage_key.like("%/index.m3u8"),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if existing_file is not None:
            if sess.status in ("claimed", "recording", "finalizing"):
                # File exists but a terminal CAS was lost earlier (finish-job
                # / salvage / finalize race): close the session out instead
                # of leaving it non-terminal for poller to fail later.
                await db.execute(
                    update(RecordingSession)
                    .where(
                        RecordingSession.id == session_id,
                        RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                    )
                    .values(
                        status="finished",
                        phase="finished",
                        ended_at=func.coalesce(
                            RecordingSession.ended_at, datetime.now(UTC)
                        ),
                    )
                )
            return True
        if sess.status in ("finished", "completed", "failed"):
            # Terminal already: never resurrect or overwrite. Returning True
            # also stops callers from redispatching/failing it a second time.
            return True
        if sess.status not in ("claimed", "recording", "finalizing"):
            return False
        snapshot_status = sess.status
        snapshot_phase = sess.phase
        snapshot_worker = sess.worker_id
        snapshot_progress_at = sess.progress_updated_at
        target_id = sess.target_id
        room_external_id = sess.room_external_id
        title = sess.title
        node_region = sess.node_region

    # Claim in a fresh transaction: snapshot-read-then-write in one
    # DEFERRED SQLite transaction can hit SQLITE_BUSY_SNAPSHOT.
    async with session_scope() as db:
        # Cross-process salvage lease. The in-process asyncio.Lock above only
        # serializes one process, but heartbeat salvage (API) and orphan
        # salvage (recorder worker) run in different containers. Claim by
        # CAS-ing phase -> "salvaging" with progress_updated_at as the lease
        # token, without touching retry_count (that counter budgets master
        # finalize attempts and salvage redispatches). A finalizing session
        # whose progress is fresh belongs to a live master finalize attempt
        # unless it is a retained edge session (phase="retrying").
        lease_at = datetime.now(UTC)
        stale_before = lease_at - timedelta(seconds=60)
        worker_match = (
            RecordingSession.worker_id.is_(None)
            if snapshot_worker is None
            else RecordingSession.worker_id == snapshot_worker
        )
        phase_match = (
            RecordingSession.phase.is_(None)
            if snapshot_phase is None
            else RecordingSession.phase == snapshot_phase
        )
        heartbeat_stale = or_(
            RecordingSession.heartbeat_at.is_(None),
            RecordingSession.heartbeat_at < stale_before,
        )
        claimed = await db.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_id,
                # Exact snapshot match: if the owner came back and moved the
                # session on since our read, do not steal it.
                RecordingSession.status == snapshot_status,
                phase_match,
                worker_match,
                or_(
                    # Live edge sessions only once their heartbeat is stale.
                    and_(
                        RecordingSession.status.in_(("claimed", "recording")),
                        heartbeat_stale,
                    ),
                    and_(RecordingSession.phase == "retrying", heartbeat_stale),
                    # Master finalize attempt whose progress went stale.
                    and_(
                        RecordingSession.status == "finalizing",
                        or_(
                            RecordingSession.phase.is_(None),
                            RecordingSession.phase != "retrying",
                        ),
                        or_(
                            RecordingSession.progress_updated_at.is_(None),
                            RecordingSession.progress_updated_at < stale_before,
                        ),
                    ),
                ),
                or_(
                    RecordingSession.phase.is_(None),
                    RecordingSession.phase != "salvaging",
                    RecordingSession.progress_updated_at.is_(None),
                    RecordingSession.progress_updated_at < stale_before,
                ),
            )
            .values(status="finalizing", phase="salvaging", progress_updated_at=lease_at)
        )
        if (claimed.rowcount or 0) != 1:
            # Another salvage/finalize attempt owns the session. Report
            # handled so callers do not redispatch or fail it underneath
            # the real owner.
            log.info("edge_salvage.lease_rejected", session_id=str(session_id))
            return True

    try:
        segments, thumb_key, init_name = await _find_uploaded_edge_artifacts(session_id)
        if not segments:
            await _release_salvage_lease(
                session_id,
                lease_at,
                restore_status=snapshot_status,
                restore_phase=snapshot_phase,
                restore_progress_at=snapshot_progress_at,
            )
            return False

        seg_names = [name for name, _ in segments]
        seg_sizes = {name: sz for name, sz in segments if sz > 0}
        total_bytes = sum(sz for _, sz in segments)
        seg_seconds = float(max(2, int(getattr(settings, "hls_segment_seconds", 10) or 10)))
        manifest_text = _build_vod_manifest_text(seg_names, seg_seconds, init_uri=init_name)

        tmp_path = await asyncio.to_thread(_write_temp_manifest, manifest_text)
        manifest_key = f"{session_id}/index.m3u8"
        try:
            def _close_and_read() -> tuple[float, str]:
                dur = close_playlist(tmp_path, extra_segment_sizes=seg_sizes or None)
                with open(tmp_path, encoding="utf-8", errors="ignore") as fh:
                    return dur, fh.read()

            total_duration, final_manifest_body = await asyncio.to_thread(_close_and_read)

            if not await _salvage_lease_still_owned(session_id, lease_at):
                log.warning("edge_salvage.lease_lost_before_manifest", session_id=str(session_id))
                return True

            storage = get_storage(settings)
            async with session_scope() as db:
                chat_id, bot_token = await get_session_storage_credentials(db, session_id)
            await storage.upload_file(
                tmp_path,
                manifest_key,
                content_type="application/x-mpegURL",
                chat_id=chat_id,
                bot_token=bot_token,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "edge_salvage.manifest_upload_failed",
                session_id=str(session_id),
                segments=len(segments),
                err=str(exc),
            )
            await _release_salvage_lease(
                session_id,
                lease_at,
                restore_status=snapshot_status,
                restore_phase=snapshot_phase,
                restore_progress_at=snapshot_progress_at,
            )
            # Transient upload failure is NOT "no segments": returning False
            # would make callers redispatch/fail a session whose footage is
            # already uploaded. Report handled; next sweep retries salvage.
            return True
        finally:
            if await asyncio.to_thread(os.path.exists, tmp_path):
                await asyncio.to_thread(os.unlink, tmp_path)

        if not await _salvage_lease_still_owned(session_id, lease_at):
            log.warning("edge_salvage.lease_lost_before_finalize", session_id=str(session_id))
            return True

        # Finalize RecordingFile rows BEFORE marking the session terminal so a
        # transient finalize error stays retryable rather than stranding
        # orphaned segments.
        await finalize_session_recordings_for_windows(
            session_id,
            target_id=target_id,
            master_storage_key=manifest_key,
            master_manifest_body=final_manifest_body,
            master_thumb_key=thumb_key,
            master_file_size=total_bytes,
            master_duration=max(1, int(round(total_duration))),
            master_format="hls",
            master_segment_count=len(segments),
        )

        now = datetime.now(UTC)
        async with session_scope() as db:
            # Terminal transition is a CAS on the lease token, and stop flag
            # is re-read here (not from the stale snapshot) so a stop request
            # that arrived during salvage suppresses the continuation.
            result = await db.execute(
                update(RecordingSession)
                .where(
                    RecordingSession.id == session_id,
                    RecordingSession.status == "finalizing",
                    RecordingSession.phase == "salvaging",
                    RecordingSession.progress_updated_at == lease_at,
                )
                .values(
                    status="finished",
                    phase="finished",
                    ended_at=func.coalesce(RecordingSession.ended_at, now),
                    error_message=reason,
                )
            )
            if (result.rowcount or 0) != 1:
                log.warning("edge_salvage.lease_lost_at_terminal", session_id=str(session_id))
                return True
            stop_requested = bool(
                (
                    await db.execute(
                        select(RecordingSession.stop_requested).where(
                            RecordingSession.id == session_id
                        )
                    )
                ).scalar_one_or_none()
            )

        cont_id: uuid.UUID | None = None
        if spawn_continuation and not stop_requested:
            cont_id = await _spawn_continuation_session(
                target_id, room_external_id, title, node_region
            )

        log.warning(
            "edge_salvage.recovered",
            session_id=str(session_id),
            segments=len(segments),
            total_bytes=total_bytes,
            continuation_session_id=str(cont_id) if cont_id else None,
            reason=reason,
        )
        return True
    except Exception as exc:  # noqa: BLE001
        # Any unexpected failure after claiming must not strand the session
        # in finalizing/salvaging, and must not be read by callers as
        # "no segments" (they would redispatch/fail uploaded footage).
        # Hand it back as found (if still ours), log, report handled so the
        # next orphan/heartbeat sweep retries salvage.
        await _release_salvage_lease(
            session_id,
            lease_at,
            restore_status=snapshot_status,
            restore_phase=snapshot_phase,
            restore_progress_at=snapshot_progress_at,
        )
        log.warning(
            "edge_salvage.transient_error", session_id=str(session_id), err=str(exc)
        )
        return True

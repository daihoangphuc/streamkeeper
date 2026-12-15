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
from datetime import UTC, datetime

from sqlalchemy import select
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
        from apps.worker.smol_autowake import notify_smol_wake_needed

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
            return True
        if sess.status in ("finished", "completed"):
            return True
        target_id = sess.target_id
        stop_requested = bool(sess.stop_requested)
        room_external_id = sess.room_external_id
        title = sess.title
        node_region = sess.node_region

    segments, thumb_key, init_name = await _find_uploaded_edge_artifacts(session_id)
    if not segments:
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
        return False
    finally:
        if await asyncio.to_thread(os.path.exists, tmp_path):
            await asyncio.to_thread(os.unlink, tmp_path)

    # Finalize RecordingFile rows BEFORE marking the session terminal so a transient
    # finalize error stays retryable rather than stranding orphaned segments.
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
        sess_row = await db.get(RecordingSession, session_id)
        if sess_row is None:
            return False
        if sess_row.status not in ("finished", "completed"):
            sess_row.status = "finished"
            sess_row.phase = "finished"
            sess_row.ended_at = sess_row.ended_at or now
            sess_row.error_message = reason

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

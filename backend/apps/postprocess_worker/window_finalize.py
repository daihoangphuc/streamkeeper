"""Lightweight zero-copy HLS window finalizer for shared multi-tenant recordings.

Materializes a per-user `RecordingFile` by slicing an immutable `#EXTM3U` VOD
manifest covering only `[start_seg_idx .. end_seg_idx]` — zero extra FFmpeg
ingest, zero duplicated `.ts` uploads, and <2 KB extra storage per clip.
"""
from __future__ import annotations

import asyncio
import json
import math
import os
import re
import tempfile
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import or_, select

from apps.postprocess_worker.notify import dispatch_event
from apps.postprocess_worker.thumbnail import make_thumbnail
from packages.core.domain import EventType
from packages.core.hls import (
    extract_ext_x_map_uri,
    is_safe_hls_init,
    parse_extinf_segments,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
)
from packages.db.recording_windows import parse_seg_index
from packages.db.session import session_scope, write_session_scope
from packages.db.storage_routing import get_session_storage_credentials
from packages.storage import get_storage

log = get_logger("postprocess.window")

# Wait briefly after user clicks Pause so the edge node / streaming uploader can
# finish pushing the last 1-2 tail segments before we slice the clip manifest.
WINDOW_TAIL_GRACE_SECONDS = 14.0
WINDOW_SWEEP_INTERVAL_SECONDS = 5.0
WINDOW_MAX_ATTEMPTS = 5
_TERMINAL_SESSION_STATES = ("finished", "completed", "failed")


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def build_sliced_vod_manifest(
    segment_entries: list[tuple[str, float]],
    *,
    media_sequence: int = 0,
    init_uri: str | None = None,
) -> tuple[str, int]:
    """Build a valid VOD `#EXTM3U` playlist for a slice of segments.

    Returns `(manifest_text, total_duration_seconds)`.
    """
    if not segment_entries:
        return "", 0
    max_dur = max(1, math.ceil(max(dur for _, dur in segment_entries)))
    total_dur = max(1, int(round(sum(dur for _, dur in segment_entries))))
    safe_init = init_uri if (init_uri and is_safe_hls_init(init_uri)) else None
    is_fmp4 = bool(safe_init) or any(
        name.lower().endswith(".m4s") for name, _ in segment_entries
    )
    lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:7" if is_fmp4 else "#EXT-X-VERSION:3",
        f"#EXT-X-TARGETDURATION:{max_dur}",
        f"#EXT-X-MEDIA-SEQUENCE:{max(0, int(media_sequence))}",
        "#EXT-X-PLAYLIST-TYPE:VOD",
    ]
    if is_fmp4:
        lines.append("#EXT-X-INDEPENDENT-SEGMENTS")
        if safe_init:
            lines.append(f'#EXT-X-MAP:URI="{safe_init}"')
    for filename, dur in segment_entries:
        lines.append(f"#EXTINF:{dur:.6f},")
        lines.append(filename)
    lines.append("#EXT-X-ENDLIST")
    return "\n".join(lines) + "\n", total_dur


def _extract_init_for_range(manifest_body: str | None, start_seg_idx: int) -> str | None:
    """Resolve the active `#EXT-X-MAP` init filename covering `start_seg_idx`."""
    if not manifest_body:
        return None
    active_map: str | None = None
    first_map: str | None = None
    for raw_line in manifest_body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.upper().startswith("#EXT-X-MAP:"):
            parsed = extract_ext_x_map_uri(line, allow_query=True)
            if parsed:
                active_map = parsed
                if first_map is None:
                    first_map = parsed
            continue
        if line.startswith("#"):
            continue
        idx = parse_seg_index(line)
        if idx is not None and idx >= start_seg_idx:
            return active_map or first_map
    return active_map or first_map


def _select_init_from_names(init_names: list[str], target_seg_idx: int) -> str | None:
    valid = [n for n in init_names if is_safe_hls_init(n)]
    if not valid:
        return None
    best: tuple[int, str] | None = None
    for name in valid:
        low = name.lower()
        if low == "init.mp4":
            num = 0
        else:
            stem = low.removeprefix("init_").removesuffix(".mp4")
            num = int(stem) if stem.isdigit() else 0
        if num <= target_seg_idx and (best is None or num >= best[0]):
            best = (num, name)
    if best is not None:
        return best[1]
    return "init.mp4" if "init.mp4" in valid else sorted(valid)[0]


def _concat_files_sync(first_path: str, second_path: str, out_path: str) -> None:
    import shutil

    with open(out_path, "wb") as out_fh:
        with open(first_path, "rb") as f1:
            shutil.copyfileobj(f1, out_fh)
        with open(second_path, "rb") as f2:
            shutil.copyfileobj(f2, out_fh)


def _extract_durations_map(manifest_body: str | None) -> dict[str, float]:
    if not manifest_body or "#EXTINF:" not in manifest_body:
        return {}
    out: dict[str, float] = {}
    for uri, dur in parse_extinf_segments(manifest_body):
        name = uri.rsplit("/", 1)[-1].split("?", 1)[0]
        if name and dur > 0:
            out[name] = float(dur)
    return out


_META_RESOLUTION_RE = re.compile(r"^\d{2,5}x\d{2,5}$")
_META_CODEC_RE = re.compile(r"^[a-z0-9_.-]{1,32}$")


def _read_local_scratch_stream_meta(session_id: uuid.UUID, settings) -> dict[str, str | None]:
    """Read optional zero-ffprobe `stream_meta.json` emitted by the Rust transmuxer."""
    empty: dict[str, str | None] = {
        "resolution": None,
        "video_codec": None,
        "audio_codec": None,
    }
    scratch_root = getattr(settings, "recorder_local_scratch_dir", None)
    if not scratch_root:
        return empty
    meta_path = os.path.join(scratch_root, str(session_id), "stream_meta.json")
    if not os.path.isfile(meta_path):
        return empty
    try:
        with open(meta_path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return empty
    if not isinstance(data, dict):
        return empty
    raw_res = data.get("resolution")
    if isinstance(raw_res, str) and _META_RESOLUTION_RE.fullmatch(raw_res.strip()):
        empty["resolution"] = raw_res.strip()
    raw_vc = data.get("video_codec")
    if isinstance(raw_vc, str) and _META_CODEC_RE.fullmatch(raw_vc.strip().lower()):
        empty["video_codec"] = raw_vc.strip().lower()
    raw_ac = data.get("audio_codec")
    if isinstance(raw_ac, str) and _META_CODEC_RE.fullmatch(raw_ac.strip().lower()):
        empty["audio_codec"] = raw_ac.strip().lower()
    return empty


def _read_local_scratch_durations(session_id: uuid.UUID, settings) -> dict[str, float]:
    sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
    pl_path = os.path.join(sdir, "index.m3u8")
    if not os.path.isfile(pl_path):
        return {}
    try:
        with open(pl_path, encoding="utf-8", errors="ignore") as fh:
            return _extract_durations_map(fh.read())
    except OSError:
        return {}


async def _find_existing_session_thumb(session, prefix: str) -> str | None:
    row = (
        await session.execute(
            select(TelegramObject.storage_key)
            .where(
                TelegramObject.storage_key.in_(
                    [f"{prefix}/thumb.webp", f"{prefix}/thumb.jpg", f"{prefix}/thumb.jpeg", f"{prefix}/thumb.png"]
                ),
                TelegramObject.state == "uploaded",
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    return str(row) if row else None


async def _maybe_build_clip_thumbnail(
    storage,
    settings,
    prefix: str,
    window_id: uuid.UUID,
    first_seg_key: str,
    fallback_thumb: str | None,
    *,
    init_key: str | None = None,
    chat_id: str | None = None,
    bot_token: str | None = None,
) -> str | None:
    """Render a clip-specific thumbnail if first segment is already cached locally, else reuse session thumb."""
    if not hasattr(storage, "cache_path_for"):
        return fallback_thumb
    try:
        cached_seg = storage.cache_path_for(first_seg_key)
    except Exception:  # noqa: BLE001
        return fallback_thumb
    if not await asyncio.to_thread(os.path.isfile, cached_seg):
        return fallback_thumb

    cached_init: str | None = None
    if first_seg_key.lower().endswith(".m4s"):
        effective_init_key = init_key or f"{prefix}/init.mp4"
        try:
            cand_init = storage.cache_path_for(effective_init_key)
        except Exception:  # noqa: BLE001
            return fallback_thumb
        if not await asyncio.to_thread(os.path.isfile, cand_init):
            return fallback_thumb
        cached_init = cand_init

    tmp_dir = await asyncio.to_thread(tempfile.mkdtemp, prefix="sk-clip-thumb-")
    try:
        thumb_source = cached_seg
        if cached_init is not None:
            thumb_source = os.path.join(tmp_dir, "clip_thumb_src.mp4")
            await asyncio.to_thread(_concat_files_sync, cached_init, cached_seg, thumb_source)
        thumb_path, _default_key, thumb_type, ok = await make_thumbnail(
            tmp_dir, prefix, thumb_source, settings, with_metadata=False
        )
        if not ok or not thumb_path or not await asyncio.to_thread(os.path.isfile, thumb_path):
            return fallback_thumb
        ext = os.path.splitext(thumb_path)[1] or ".webp"
        clip_thumb_key = f"{prefix}/thumb_{window_id.hex[:12]}{ext}"
        await storage.upload_file(
            thumb_path,
            clip_thumb_key,
            content_type=thumb_type or "image/webp",
            chat_id=chat_id,
            bot_token=bot_token,
        )
        return clip_thumb_key
    except Exception as exc:  # noqa: BLE001
        log.debug("window_finalize.thumb_fallback", window_id=str(window_id), err=str(exc))
        return fallback_thumb
    finally:
        import shutil

        await asyncio.to_thread(shutil.rmtree, tmp_dir, True)


async def _collect_non_telegram_segments(
    session,
    settings,
    rec_sess: RecordingSession,
    win: UserRecordingWindow,
    master_manifest_body: str | None,
) -> tuple[str, list[tuple[int, str, int, float | None]]]:
    """Discover segments for non-Telegram backends (`local` / scratch) without TelegramObject."""
    sid = str(rec_sess.id)
    target_row = (
        await session.execute(
            select(Target.external_username, Platform.code)
            .join(Platform, Platform.id == Target.platform_id)
            .where(Target.id == rec_sess.target_id)
        )
    ).one_or_none()
    if target_row is not None:
        username, platform_code = target_row[0], target_row[1]
        prefix = f"{platform_code}/{username}/{sid}"
    else:
        prefix = sid

    default_dur = float(getattr(settings, "hls_segment_seconds", 10) or 10)
    durations_map = _extract_durations_map(master_manifest_body)
    found: dict[int, tuple[str, int, float | None]] = {}

    if master_manifest_body:
        for name, dur in parse_extinf_segments(master_manifest_body):
            idx = parse_seg_index(name)
            if idx is None or idx < win.start_seg_idx:
                continue
            if win.end_seg_idx is not None and idx > win.end_seg_idx:
                continue
            found[idx] = (name, 1, dur)

    if not found:
        candidate_dirs = []
        media_root = getattr(settings, "local_media_root", None)
        if media_root:
            candidate_dirs.append(os.path.join(media_root, prefix))
        scratch_root = getattr(settings, "recorder_local_scratch_dir", None)
        if scratch_root:
            candidate_dirs.append(os.path.join(scratch_root, sid))
        for dpath in candidate_dirs:
            if not await asyncio.to_thread(os.path.isdir, dpath):
                continue

            def _scan_dir(p: str) -> list[tuple[int, str, int]]:
                items: list[tuple[int, str, int]] = []
                for fname in sorted(os.listdir(p)):
                    if not fname.lower().endswith((".ts", ".m4s")):
                        continue
                    idx_i = parse_seg_index(fname)
                    if idx_i is None or idx_i < win.start_seg_idx:
                        continue
                    if win.end_seg_idx is not None and idx_i > win.end_seg_idx:
                        continue
                    try:
                        sz = os.path.getsize(os.path.join(p, fname))
                    except OSError:
                        sz = 0
                    if sz > 0:
                        items.append((idx_i, fname, sz))
                return items

            for idx_i, fname, sz in await asyncio.to_thread(_scan_dir, dpath):
                found[idx_i] = (fname, sz, durations_map.get(fname, default_dur))
            if found:
                break

    entries = [(idx, fname, sz, dur) for idx, (fname, sz, dur) in sorted(found.items())]
    return prefix, entries


async def finalize_user_window(
    window_id: uuid.UUID | str,
    *,
    master_manifest_body: str | None = None,
    master_thumb_key: str | None = None,
    master_resolution: str | None = None,
    master_video_codec: str | None = None,
    master_audio_codec: str | None = None,
    force_now: bool = False,
    db_scope=None,
) -> RecordingFile | None:
    """Slice & publish an independent `RecordingFile` for one closed `UserRecordingWindow`."""
    win_uuid = uuid.UUID(str(window_id)) if isinstance(window_id, str) else window_id
    settings = get_settings()
    now = utc_now()
    # Mac dinh BEGIN IMMEDIATE: cac scope o day deu la read-modify-write DB
    # ngan (attempts, link RecordingFile, status empty). Scope dau co quet
    # thu muc local (listdir/getsize, khong mang/subprocess) trong transaction
    # -- chap nhan giu write lock vai chuc ms de tranh SQLITE_BUSY_SNAPSHOT.
    # Upload manifest/thumbnail va mirror S3 nam NGOAI cac scope nay.
    scope_fn = db_scope or write_session_scope
    use_telegram_backend = getattr(settings, "storage_backend", "telegram") == "telegram"
    clip_chat_id: str | None = None
    clip_bot_token: str | None = None
    seg_names: list[str] = []
    durations_map = _extract_durations_map(master_manifest_body)

    async with scope_fn() as session:
        win = await session.get(UserRecordingWindow, win_uuid)
        if win is None:
            return None
        if win.recording_file_id is not None:
            return await session.get(RecordingFile, win.recording_file_id)
        if win.status not in ("finalizing", "awaiting_session_end", "recording"):
            return None

        rec_sess = await session.get(RecordingSession, win.session_id)
        if rec_sess is None:
            win.status = "empty"
            return None

        ended_at = _ensure_utc(win.ended_at)
        sess_terminal = rec_sess.status in _TERMINAL_SESSION_STATES
        if (
            not force_now
            and not sess_terminal
            and ended_at is not None
            and (now - ended_at).total_seconds() < WINDOW_TAIL_GRACE_SECONDS
        ):
            # Still inside tail-upload grace window; sweeper will pick it up shortly.
            return None

        sid = str(rec_sess.id)
        clip_chat_id, clip_bot_token = await get_session_storage_credentials(session, rec_sess.id)
        from packages.db.session import storage_key_prefix_filter

        seg_key_filters = [storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/seg_")]
        meta_row = (
            await session.execute(
                select(Platform.code, Target.external_username)
                .select_from(Target)
                .join(Platform, Platform.id == Target.platform_id)
                .where(Target.id == rec_sess.target_id)
                .limit(1)
            )
        ).first()
        if meta_row is not None and meta_row[0] and meta_row[1]:
            sess_prefix = f"{meta_row[0]}/{meta_row[1]}/{sid}"
            seg_key_filters.append(
                storage_key_prefix_filter(TelegramObject.storage_key, f"{sess_prefix}/seg_")
            )
        else:
            seg_key_filters.append(TelegramObject.storage_key.like(f"%/{sid}/seg_%"))
        seg_rows = (
            await session.execute(
                select(TelegramObject)
                .where(
                    or_(*seg_key_filters),
                    TelegramObject.state == "uploaded",
                    TelegramObject.file_id.is_not(None),
                )
                .order_by(TelegramObject.storage_key.asc())
            )
        ).scalars().all()

        sess_started = _ensure_utc(rec_sess.started_at) or _ensure_utc(rec_sess.created_at)
        win_started = _ensure_utc(win.started_at)
        use_start_time_guard = (
            win.start_seg_idx == 0
            and sess_started is not None
            and win_started is not None
            and (win_started - sess_started).total_seconds() > 15.0
        )

        matched: list[tuple[int, TelegramObject]] = []
        for obj in seg_rows:
            idx = parse_seg_index(obj.storage_key)
            if idx is None:
                continue
            if idx < win.start_seg_idx:
                continue
            if win.end_seg_idx is not None and idx > win.end_seg_idx:
                continue
            obj_created = _ensure_utc(obj.created_at)
            if use_start_time_guard and obj_created is not None and win_started is not None:
                if obj_created < win_started - timedelta(seconds=10):
                    continue
            if (
                win.end_seg_idx is None
                and ended_at is not None
                and not sess_terminal
                and obj_created is not None
            ):
                # Allow 18s after Pause for the in-progress segment to close & upload.
                if obj_created > ended_at + timedelta(seconds=18):
                    continue
            matched.append((idx, obj))

        if matched:
            first_key = matched[0][1].storage_key
            prefix = first_key.rsplit("/", 1)[0] if "/" in first_key else sid
            actual_start = matched[0][0]
            actual_end = matched[-1][0]
            total_bytes = sum(int(obj.size_bytes or 0) for _, obj in matched)
            seg_names = [obj.storage_key.rsplit("/", 1)[-1] for _, obj in matched]
            first_seg_key = first_key
        elif not use_telegram_backend:
            prefix, non_tg_entries = await _collect_non_telegram_segments(
                session, settings, rec_sess, win, master_manifest_body
            )
            if not non_tg_entries:
                if not sess_terminal and ended_at is not None and (now - ended_at).total_seconds() < 35.0:
                    return None
                win.status = "empty"
                log.info(
                    "window_finalize.empty",
                    window_id=str(win.id),
                    session_id=sid,
                    user_id=str(win.user_id),
                )
                return None
            actual_start = non_tg_entries[0][0]
            actual_end = non_tg_entries[-1][0]
            total_bytes = sum(item[2] for item in non_tg_entries)
            seg_names = [item[1] for item in non_tg_entries]
            for _, fname, _, dur in non_tg_entries:
                if dur is not None and fname not in durations_map:
                    durations_map[fname] = dur
            first_seg_key = f"{prefix}/{seg_names[0]}"
        else:
            if not sess_terminal and ended_at is not None and (now - ended_at).total_seconds() < 35.0:
                return None
            win.status = "empty"
            log.info(
                "window_finalize.empty",
                window_id=str(win.id),
                session_id=sid,
                user_id=str(win.user_id),
            )
            return None

        existing_thumb = master_thumb_key or await _find_existing_session_thumb(session, prefix)

        active_init_uri: str | None = None
        if any(name.lower().endswith(".m4s") for name in seg_names):
            active_init_uri = _extract_init_for_range(master_manifest_body, actual_start)
            if active_init_uri is None:
                init_key_filters = [
                    storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/init")
                ]
                if prefix != sid:
                    init_key_filters.append(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/init")
                    )
                init_rows = (
                    await session.execute(
                        select(TelegramObject.storage_key)
                        .where(
                            or_(*init_key_filters),
                            TelegramObject.state == "uploaded",
                            TelegramObject.file_id.is_not(None),
                        )
                        .order_by(TelegramObject.storage_key.asc())
                    )
                ).scalars().all()
                active_init_uri = _select_init_from_names(
                    [k.rsplit("/", 1)[-1] for k in init_rows], actual_start
                )
            if active_init_uri is None:
                for cand_root in (
                    os.path.join(getattr(settings, "local_media_root", "") or "", prefix)
                    if getattr(settings, "local_media_root", None)
                    else "",
                    os.path.join(getattr(settings, "recorder_local_scratch_dir", "") or "", sid)
                    if getattr(settings, "recorder_local_scratch_dir", None)
                    else "",
                ):
                    if cand_root and await asyncio.to_thread(os.path.isdir, cand_root):
                        names = await asyncio.to_thread(os.listdir, cand_root)
                        picked = _select_init_from_names(names, actual_start)
                        if picked:
                            active_init_uri = picked
                            break

        session_id_val = rec_sess.id
        target_id_val = win.target_id
        user_id_val = win.user_id

    # Resolve segment durations & zero-ffprobe stream metadata outside DB lock.
    if not durations_map:
        durations_map = _extract_durations_map(master_manifest_body)
    if not durations_map:
        durations_map = await asyncio.to_thread(_read_local_scratch_durations, session_id_val, settings)
    resolved_resolution = master_resolution
    resolved_video_codec = master_video_codec
    resolved_audio_codec = master_audio_codec
    if not (resolved_resolution and resolved_video_codec and resolved_audio_codec):
        scratch_meta = await asyncio.to_thread(_read_local_scratch_stream_meta, session_id_val, settings)
        resolved_resolution = resolved_resolution or scratch_meta["resolution"]
        resolved_video_codec = resolved_video_codec or scratch_meta["video_codec"]
        resolved_audio_codec = resolved_audio_codec or scratch_meta["audio_codec"]
    default_dur = float(getattr(settings, "hls_segment_seconds", 10) or 10)
    entries = [(name, durations_map.get(name, default_dur)) for name in seg_names]
    manifest_text, total_duration = build_sliced_vod_manifest(
        entries, media_sequence=actual_start, init_uri=active_init_uri
    )

    storage = get_storage(settings)
    await storage.ensure_bucket()
    clip_manifest_key = f"{prefix}/clip_{win_uuid.hex[:12]}.m3u8"

    def _write_temp_manifest() -> str:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".m3u8", mode="w", encoding="utf-8") as fh:
            fh.write(manifest_text)
            return fh.name

    tmp_manifest = await asyncio.to_thread(_write_temp_manifest)
    try:
        await storage.upload_file(
            tmp_manifest,
            clip_manifest_key,
            content_type="application/x-mpegURL",
            chat_id=clip_chat_id,
            bot_token=clip_bot_token,
        )
    except Exception as exc:  # noqa: BLE001
        async with scope_fn() as session:
            w = await session.get(UserRecordingWindow, win_uuid)
            if w is not None and w.recording_file_id is None:
                w.attempts = (w.attempts or 0) + 1
                w.last_error = str(exc)[:300]
                if w.attempts >= WINDOW_MAX_ATTEMPTS:
                    w.status = "failed"
        log.error("window_finalize.manifest_upload_failed", window_id=str(win_uuid), err=str(exc))
        raise
    finally:
        if await asyncio.to_thread(os.path.exists, tmp_manifest):
            try:
                await asyncio.to_thread(os.unlink, tmp_manifest)
            except OSError:
                pass

    clip_thumb = await _maybe_build_clip_thumbnail(
        storage,
        settings,
        prefix,
        win_uuid,
        first_seg_key,
        existing_thumb,
        init_key=f"{prefix}/{active_init_uri}" if active_init_uri else None,
        chat_id=clip_chat_id,
        bot_token=clip_bot_token,
    )

    async with scope_fn() as session:
        win = await session.get(UserRecordingWindow, win_uuid)
        if win is None:
            return None
        if win.recording_file_id is not None:
            return await session.get(RecordingFile, win.recording_file_id)

        # Idempotent recovery: a prior attempt may have committed this RecordingFile
        # but crashed before linking win.recording_file_id. Reuse it instead of
        # re-INSERTing the same (session_id, storage_key) and looping on the UNIQUE
        # constraint forever (window_finalize.sweep_item_failed every 5s).
        rec_file = (
            await session.execute(
                select(RecordingFile).where(
                    RecordingFile.session_id == session_id_val,
                    RecordingFile.storage_key == clip_manifest_key,
                )
            )
        ).scalar_one_or_none()
        if rec_file is None:
            rec_file = RecordingFile(
                session_id=session_id_val,
                owner_user_id=user_id_val,
                storage_key=clip_manifest_key,
                thumbnail_key=clip_thumb,
                file_size_bytes=max(total_bytes, len(manifest_text.encode("utf-8"))),
                duration_seconds=total_duration,
                resolution=resolved_resolution,
                video_codec=resolved_video_codec,
                audio_codec=resolved_audio_codec,
                format="hls",
                segment_count=len(entries),
                start_seg_idx=actual_start,
                end_seg_idx=actual_end,
                state="active",
            )
            session.add(rec_file)
            await session.flush()

        existing_ur = (
            await session.execute(
                select(UserRecording.user_id).where(
                    UserRecording.user_id == user_id_val,
                    UserRecording.recording_file_id == rec_file.id,
                )
            )
        ).first()
        if existing_ur is None:
            session.add(UserRecording(user_id=user_id_val, recording_file_id=rec_file.id))
        win.recording_file_id = rec_file.id
        win.start_seg_idx = actual_start
        win.end_seg_idx = actual_end
        win.status = "completed"
        win.last_error = None
        session.add(win)

    try:
        await dispatch_event(
            EventType.RECORDING_FINISHED.value,
            target_id_val,
            {
                "session_id": str(session_id_val),
                "recording_id": str(rec_file.id),
                "storage_key": clip_manifest_key,
                "duration_seconds": total_duration,
                "user_id": str(user_id_val),
            },
            user_ids=[user_id_val],
        )
    except Exception:  # noqa: BLE001
        pass

    try:
        from packages.storage.s3_byos import mirror_recording_to_user_s3

        # Mirror S3 la network dai: tuyet doi khong giu write lock qua no.
        async with session_scope() as mirror_session:
            await mirror_recording_to_user_s3(mirror_session, rec_file)
    except Exception as mirror_exc:  # noqa: BLE001
        log.warning("window_finalize.s3_byos_mirror_error", window_id=str(win_uuid), err=str(mirror_exc))

    log.info(
        "window_finalize.completed",
        window_id=str(win_uuid),
        recording_id=str(rec_file.id),
        user_id=str(user_id_val),
        segments=len(entries),
        start_seg_idx=actual_start,
        end_seg_idx=actual_end,
        duration=total_duration,
    )
    return rec_file


async def _backfill_session_recording_metadata(
    session,
    session_id: uuid.UUID,
    *,
    resolution: str | None,
    video_codec: str | None,
    audio_codec: str | None,
) -> None:
    """Backfill resolution/codec onto any RecordingFile rows for `session_id` missing them."""
    if not (resolution or video_codec or audio_codec):
        return
    existing_rows = (
        await session.execute(
            select(RecordingFile).where(RecordingFile.session_id == session_id)
        )
    ).scalars().all()
    for rf in existing_rows:
        updated = False
        if resolution and not rf.resolution:
            rf.resolution = resolution
            updated = True
        if video_codec and not rf.video_codec:
            rf.video_codec = video_codec
            updated = True
        if audio_codec and not rf.audio_codec:
            rf.audio_codec = audio_codec
            updated = True
        if updated:
            session.add(rf)


async def finalize_session_recordings_for_windows(
    session_id: uuid.UUID,
    *,
    target_id: uuid.UUID,
    master_storage_key: str,
    master_manifest_body: str | None = None,
    master_thumb_key: str | None = None,
    master_storyboard_key: str | None = None,
    master_file_size: int | None = None,
    master_duration: int | None = None,
    master_resolution: str | None = None,
    master_video_codec: str | None = None,
    master_audio_codec: str | None = None,
    master_format: str = "hls",
    master_segment_count: int = 0,
    db_scope=None,
) -> list[RecordingFile]:
    """Create per-user `RecordingFile` rows when a physical `RecordingSession` finishes.

    - Legacy sessions with zero `UserRecordingWindow` rows preserve exact single-file behavior.
    - Multi-user sessions with windows give each active/awaiting user their OWN independent
      `RecordingFile`: full-session watchers (`start_seg_idx == 0` and stayed until end)
      get the full recording, mid-stream joiners get their exact sliced clip, and users
      who paused earlier (already `completed`) are NOT given Admin's full recording.
    """
    now = utc_now()
    # Read-modify-write DB thuan (tao RecordingFile/UserRecording, cap nhat
    # window) -> BEGIN IMMEDIATE tranh BUSY_SNAPSHOT.
    scope_fn = db_scope or write_session_scope
    created_files: list[RecordingFile] = []
    windows_to_slice: list[uuid.UUID] = []

    async with scope_fn() as session:
        all_windows = list(
            (
                await session.execute(
                    select(UserRecordingWindow)
                    .where(UserRecordingWindow.session_id == session_id)
                    .order_by(UserRecordingWindow.started_at.asc(), UserRecordingWindow.id.asc())
                )
            )
            .scalars()
            .all()
        )

        max_seg_idx = max(0, int(master_segment_count) - 1) if master_segment_count > 0 else None

        # Legacy path: no UserRecordingWindow rows exist on this session -> preserve exact behavior.
        if not all_windows:
            existing_master = (
                await session.execute(
                    select(RecordingFile).where(
                        RecordingFile.session_id == session_id,
                        RecordingFile.storage_key == master_storage_key,
                    )
                )
            ).scalar_one_or_none()
            if existing_master is not None:
                await _backfill_session_recording_metadata(
                    session,
                    session_id,
                    resolution=master_resolution,
                    video_codec=master_video_codec,
                    audio_codec=master_audio_codec,
                )
                return [existing_master]

            watcher_ids = list(
                (
                    await session.execute(
                        select(UserTarget.user_id).where(
                            UserTarget.target_id == target_id,
                            UserTarget.status == "active",
                        )
                    )
                )
                .scalars()
                .all()
            )
            if not watcher_ids:
                watcher_ids = list(
                    (
                        await session.execute(
                            select(UserTarget.user_id).where(UserTarget.target_id == target_id)
                        )
                    )
                    .scalars()
                    .all()
                )

            rec_file = RecordingFile(
                session_id=session_id,
                owner_user_id=watcher_ids[0] if len(watcher_ids) == 1 else None,
                storage_key=master_storage_key,
                thumbnail_key=master_thumb_key,
                storyboard_key=master_storyboard_key,
                file_size_bytes=master_file_size,
                duration_seconds=master_duration,
                resolution=master_resolution,
                video_codec=master_video_codec,
                audio_codec=master_audio_codec,
                format=master_format,
                segment_count=master_segment_count,
                start_seg_idx=0 if master_format == "hls" and master_segment_count > 0 else None,
                end_seg_idx=max_seg_idx if master_format == "hls" else None,
                state="active",
            )
            session.add(rec_file)
            await session.flush()
            for uid in watcher_ids:
                session.add(UserRecording(user_id=uid, recording_file_id=rec_file.id))
            await _backfill_session_recording_metadata(
                session,
                session_id,
                resolution=master_resolution,
                video_codec=master_video_codec,
                audio_codec=master_audio_codec,
            )
            created_files.append(rec_file)
            return created_files

        # Window-aware path: handle every open/finalizing window individually.
        master_used = (
            await session.execute(
                select(RecordingFile.id).where(
                    RecordingFile.session_id == session_id,
                    RecordingFile.storage_key == master_storage_key,
                )
            )
        ).scalar_one_or_none() is not None

        eligible_windows = [
            w
            for w in all_windows
            if w.status not in ("completed", "empty", "failed") and w.recording_file_id is None
        ]
        if master_format != "hls" and eligible_windows:
            existing_master = (
                await session.execute(
                    select(RecordingFile).where(
                        RecordingFile.session_id == session_id,
                        RecordingFile.storage_key == master_storage_key,
                    )
                )
            ).scalar_one_or_none()
            if existing_master is None:
                rec_file = RecordingFile(
                    session_id=session_id,
                    owner_user_id=eligible_windows[0].user_id if len(eligible_windows) == 1 else None,
                    storage_key=master_storage_key,
                    thumbnail_key=master_thumb_key,
                    storyboard_key=master_storyboard_key,
                    file_size_bytes=master_file_size,
                    duration_seconds=master_duration,
                    resolution=master_resolution,
                    video_codec=master_video_codec,
                    audio_codec=master_audio_codec,
                    format=master_format,
                    segment_count=0,
                    start_seg_idx=None,
                    end_seg_idx=None,
                    state="active",
                )
                session.add(rec_file)
                await session.flush()
                created_files.append(rec_file)
            else:
                rec_file = existing_master
            for w in eligible_windows:
                existing_ur = (
                    await session.execute(
                        select(UserRecording.user_id).where(
                            UserRecording.user_id == w.user_id,
                            UserRecording.recording_file_id == rec_file.id,
                        )
                    )
                ).scalar_one_or_none()
                if existing_ur is None:
                    session.add(UserRecording(user_id=w.user_id, recording_file_id=rec_file.id))
                w.recording_file_id = rec_file.id
                w.ended_at = w.ended_at or now
                w.status = "completed"
                session.add(w)
            return created_files

        for win in eligible_windows:
            is_full_span = (
                win.start_seg_idx == 0
                and win.status in ("recording", "awaiting_session_end")
                and (win.end_seg_idx is None)
            )
            if is_full_span and not master_used:
                master_used = True
                rec_file = RecordingFile(
                    session_id=session_id,
                    owner_user_id=win.user_id,
                    storage_key=master_storage_key,
                    thumbnail_key=master_thumb_key,
                    storyboard_key=master_storyboard_key,
                    file_size_bytes=master_file_size,
                    duration_seconds=master_duration,
                    resolution=master_resolution,
                    video_codec=master_video_codec,
                    audio_codec=master_audio_codec,
                    format=master_format,
                    segment_count=master_segment_count,
                    start_seg_idx=0 if master_format == "hls" and master_segment_count > 0 else None,
                    end_seg_idx=max_seg_idx if master_format == "hls" else None,
                    state="active",
                )
                session.add(rec_file)
                await session.flush()
                session.add(UserRecording(user_id=win.user_id, recording_file_id=rec_file.id))
                win.recording_file_id = rec_file.id
                win.ended_at = win.ended_at or now
                win.end_seg_idx = max_seg_idx
                win.status = "completed"
                session.add(win)
                created_files.append(rec_file)
            else:
                win.ended_at = win.ended_at or now
                win.status = "finalizing"
                session.add(win)
                windows_to_slice.append(win.id)

        await _backfill_session_recording_metadata(
            session,
            session_id,
            resolution=master_resolution,
            video_codec=master_video_codec,
            audio_codec=master_audio_codec,
        )

    for wid in windows_to_slice:
        try:
            clip_rec = await finalize_user_window(
                wid,
                master_manifest_body=master_manifest_body,
                master_thumb_key=master_thumb_key,
                master_resolution=master_resolution,
                master_video_codec=master_video_codec,
                master_audio_codec=master_audio_codec,
                force_now=True,
                db_scope=scope_fn,
            )
            if clip_rec is not None:
                created_files.append(clip_rec)
        except Exception as exc:  # noqa: BLE001
            log.warning("window_finalize.session_end_slice_failed", window_id=str(wid), err=str(exc))

    return created_files


async def sweep_finalizing_windows_once() -> int:
    """Process any closed `UserRecordingWindow` rows ready for zero-copy clip publication."""
    now = utc_now()
    cutoff = now - timedelta(seconds=WINDOW_TAIL_GRACE_SECONDS)
    # Doc danh sach + co the ghi status finalizing trong cung scope ngan.
    async with write_session_scope() as session:
        rows = (
            await session.execute(
                select(
                    UserRecordingWindow.id,
                    UserRecordingWindow.ended_at,
                    UserRecordingWindow.status,
                    RecordingSession.status,
                )
                .join(RecordingSession, RecordingSession.id == UserRecordingWindow.session_id)
                .where(
                    UserRecordingWindow.recording_file_id.is_(None),
                    UserRecordingWindow.attempts < WINDOW_MAX_ATTEMPTS,
                    or_(
                        UserRecordingWindow.status == "finalizing",
                        (
                            UserRecordingWindow.status.in_(("recording", "awaiting_session_end"))
                            & RecordingSession.status.in_(_TERMINAL_SESSION_STATES)
                        ),
                    ),
                )
                .order_by(UserRecordingWindow.ended_at.asc())
                .limit(20)
            )
        ).all()

        ready_ids: list[uuid.UUID] = []
        for wid, ended_at, win_status, sess_status in rows:
            ended_utc = _ensure_utc(ended_at)
            is_sess_done = sess_status in _TERMINAL_SESSION_STATES
            if is_sess_done or ended_utc is None or ended_utc <= cutoff:
                if win_status in ("recording", "awaiting_session_end") and is_sess_done:
                    w = await session.get(UserRecordingWindow, wid)
                    if w is not None and w.recording_file_id is None:
                        w.ended_at = w.ended_at or now
                        w.status = "finalizing"
                        session.add(w)
                ready_ids.append(wid)

    done = 0
    for wid in ready_ids:
        try:
            res = await finalize_user_window(wid)
            if res is not None:
                done += 1
        except Exception as exc:  # noqa: BLE001
            log.warning("window_finalize.sweep_item_failed", window_id=str(wid), err=str(exc))
            # Defense-in-depth: count the failure so a persistently-broken window
            # is marked failed after WINDOW_MAX_ATTEMPTS instead of looping forever.
            try:
                async with write_session_scope() as err_session:
                    w = await err_session.get(UserRecordingWindow, wid)
                    if w is not None and w.recording_file_id is None:
                        w.attempts = (w.attempts or 0) + 1
                        w.last_error = str(exc)[:300]
                        if w.attempts >= WINDOW_MAX_ATTEMPTS:
                            w.status = "failed"
            except Exception:  # noqa: BLE001
                pass
    return done


async def window_finalize_sweeper_loop() -> None:
    """Background loop in worker process turning closed user windows into playable clips."""
    log.info("window_finalize.loop_start", interval=WINDOW_SWEEP_INTERVAL_SECONDS)
    while True:
        try:
            await sweep_finalizing_windows_once()
        except Exception as exc:  # noqa: BLE001
            log.error("window_finalize.loop_error", err=str(exc))
        await asyncio.sleep(WINDOW_SWEEP_INTERVAL_SECONDS)

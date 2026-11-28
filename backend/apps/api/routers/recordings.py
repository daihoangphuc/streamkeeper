"""Recordings: list/browse/download(presigned)/delete (spec FR8)."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import shutil
import tempfile
import time
from datetime import datetime, timedelta
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import delete, func, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.export_jobs import export_jobs
from apps.api.schemas import (
    ExportJobOut,
    MediaUrlOut,
    PlaybackOut,
    RecordingDeleteOut,
    RecordingOut,
)
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import get_session
from packages.storage import get_storage

router = APIRouter(prefix="/api/v1/recordings", tags=["recordings"])
log = get_logger("api.recordings")

# Remuxing HLS -> MP4 spawns an ffmpeg per request. On a 956 MB box, two
# concurrent exports plus the recorder is how you get OOM-killed, so exports are
# strictly serialized and the second caller is told to come back later.
_export_slot = asyncio.Semaphore(1)

# A download must work as a plain browser navigation (window.location), and a
# navigation cannot carry an Authorization header. So /export-download
# authenticates with a short-lived HMAC in the query string -- exactly the
# pattern /media already uses -- and GET /export-jobs/{job_id} is the
# Bearer-authenticated endpoint that mints one after the job finishes.
# Short TTL because the link is used immediately, within one click.
_EXPORT_TTL_SECONDS = 300

# Strong reference set to prevent Python GC from reaping running background export tasks
_ACTIVE_EXPORT_TASKS: set[asyncio.Task[Any]] = set()
_ACTIVE_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()


def _spawn_background_task(coro: Any) -> asyncio.Task[Any]:
    task = asyncio.create_task(coro)
    _ACTIVE_BACKGROUND_TASKS.add(task)
    task.add_done_callback(_ACTIVE_BACKGROUND_TASKS.discard)
    return task


def _export_sign(recording_id: str, exp: int) -> str:
    secret = (get_settings().secret_key or "change-me").encode("utf-8")
    msg = f"export:{recording_id}:{exp}".encode()
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()


def _export_verify(recording_id: str, exp: str, sig: str) -> bool:
    try:
        exp_i = int(exp)
    except (TypeError, ValueError):
        return False
    if exp_i < int(time.time()):
        return False
    return hmac.compare_digest(_export_sign(recording_id, exp_i), sig or "")


def _export_tmp_root() -> str:
    """Thu muc cha cho sk-export-*: uu tien RAM disk de giam Disk I/O.

    /dev/shm (tmpfs) tren Linux cho toc do doc/ghi o nguong RAM, ly tuong
    cho file MP4 tam truoc khi set_done(). Tu fallback ve tempdir mac dinh
    khi khong co /dev/shm (Windows/macOS), khong ghi duoc, hoac setting tat.
    """
    try:
        if get_settings().export_tmp_prefer_shm:
            shm = "/dev/shm"
            if os.path.isdir(shm) and os.access(shm, os.W_OK | os.X_OK):
                return shm
    except Exception:  # noqa: BLE001
        pass
    return tempfile.gettempdir()


_HW_ENCODER_CACHE: str | None | bool = None  # None=chua probe, False=khong co HW


def _ffmpeg_encoder_list() -> str:
    """Output cua `ffmpeg -encoders`, "" khi khong probe duoc."""
    import shutil as _shutil
    import subprocess as _sp

    ffmpeg = _shutil.which("ffmpeg")
    if not ffmpeg:
        return ""
    try:
        return (
            _sp.run(
                [ffmpeg, "-hide_banner", "-encoders"],
                capture_output=True, text=True, timeout=10,
            ).stdout
            or ""
        )
    except Exception:  # noqa: BLE001
        return ""


def _detect_hw_h264_encoder() -> str | None:
    """Probe encoder H.264 phan cung co san (nvenc -> qsv -> vaapi).

    Chi dung cho nhanh re-encode fallback (copy that bai). Duong copy chinh
    (-c:v copy) da o nguong I/O dia nen khong can GPU. Ket qua duoc cache
    theo process de khong spawn ffmpeg moi lan export.
    Tra ve ten encoder (vd "h264_nvenc") hoac None neu chi co libx264.

    Gia tri EXPORT_HWACCEL cu the (vd "h264_qsv") cung duoc verify qua
    `ffmpeg -encoders`: go sai hoac image thieu driver GPU -> warning +
    fallback libx264 thay vi de ffmpeg fail.
    """
    global _HW_ENCODER_CACHE
    if _HW_ENCODER_CACHE is not None:
        return _HW_ENCODER_CACHE or None
    try:
        mode = (get_settings().export_hwaccel or "auto").strip().lower()
    except Exception:  # noqa: BLE001
        mode = "auto"
    if mode in ("off", "none", "disable", "disabled"):
        _HW_ENCODER_CACHE = False
        return None
    encoders = _ffmpeg_encoder_list()
    if mode not in ("auto", ""):
        if mode.startswith("h264_") and mode in encoders:
            _HW_ENCODER_CACHE = mode
            return mode
        log.warning("export.hwaccel_unavailable", requested=mode)
        _HW_ENCODER_CACHE = False
        return None
    for cand in ("h264_nvenc", "h264_qsv", "h264_vaapi"):
        if cand in encoders:
            _HW_ENCODER_CACHE = cand
            return cand
    _HW_ENCODER_CACHE = False
    return None


def _export_ffmpeg_args(playlist: str, out_path: str, copy_audio: bool = True) -> list[str]:
    """Build the ffmpeg argv that remuxes an HLS playlist into an MP4 FILE.

    Dich den la mot FILE tren dia, khong phai pipe. Dieu do doi hoan toan
    bai toan so voi ban goc:

    1. File seek duoc, nen khong can +empty_moov. Dung +faststart de doi moov
       len dau, trinh duyet tua duoc ngay.

    2. Vi moov duoc ghi SAU khi mux xong, bo loc aac_adtstoasc da co du goi
       audio dau tien de dung AudioSpecificConfig truoc khi esds duoc ghi.
       Nghia la khong con ly do nao phai ma hoa lai AAC. Da kiem chung bang
       ffmpeg that: esds hop le, ffprobe doc ra extradata, giai ma sach loi,
       moov nam ngay sau ftyp. Ma hoa lai ton 1,015 giay cho 30 giay tieng;
       copy chi ton 0,026 giay -- nhanh gan 40 lan tren cung mot may.

    ``copy_audio=False`` la duong lui: neu luong audio la dinh dang khac AAC
    hoac bi hong ADTS thi bo loc se that bai, luc do moi ma hoa lai AUDIO
    (video van -c copy de giu toc do I/O). Re-encode video that su (hiem, khi
    video khong phai H.264) do `_export_reencode_args` dam nhan.
    """
    if copy_audio:
        audio_args = ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
    else:
        # Re-encode AUDIO-only: video van copy (nhanh o nguong I/O).
        audio_args = ["-c:a", "aac", "-b:a", "128k"]
    video_args = ["-c:v", "copy"]
    return [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        "-allowed_extensions", "ALL",
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-i", playlist,
        *video_args,
        *audio_args,
        "-movflags", "+faststart",
        "-threads", "0",
        "-max_muxing_queue_size", "4096",
        "-f", "mp4",
        out_path,
    ]


def _export_reencode_args(playlist: str, out_path: str, hw_encoder: str | None = None) -> list[str]:
    """Argv cho truong hop BAT BUOC re-encode video (codec la, khong copy duoc).

    - CPU: libx264 -preset veryfast -crf 23 (nhanh ~2-3x vs medium, PSNR -<1dB).
    - GPU: h264_nvenc / h264_qsv / h264_vaapi khi probe thay (nhanh 3-5x).
    Luon kem -movflags +faststart (moov dau file) va -threads 0.
    """
    if hw_encoder and hw_encoder.startswith("h264_"):
        video_args = ["-c:v", hw_encoder]
    else:
        video_args = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23"]
    return [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        "-allowed_extensions", "ALL",
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-i", playlist,
        *video_args,
        "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart",
        "-threads", "0",
        "-max_muxing_queue_size", "4096",
        "-f", "mp4",
        out_path,
    ]


def _export_ffmpeg_args_with_progress(
    playlist: str, out_path: str, copy_audio: bool = True
) -> list[str]:
    argv = _export_ffmpeg_args(playlist, out_path, copy_audio=copy_audio)
    return [argv[0], "-progress", "pipe:1", "-nostats", *argv[1:]]


def _parse_ffmpeg_progress_line(line: str) -> float | None:
    """Trả về số giây đã xử lý nếu dòng là out_time_ms=..., ngược lại None."""
    line = line.strip()
    if line.startswith("out_time_ms="):
        val = line.split("=", 1)[1].strip()
        if val == "N/A":
            return None
        try:
            return float(val) / 1000000.0
        except ValueError:
            return None
    return None


def _owned_stmt(user: User):
    has_user_rec = (
        select(literal(1))
        .select_from(UserRecording)
        .where(UserRecording.recording_file_id == RecordingFile.id)
        .correlate(RecordingFile)
        .exists()
    )
    if user.role in ("owner", "admin"):
        return (
            select(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .outerjoin(
                UserRecording,
                (UserRecording.recording_file_id == RecordingFile.id)
                & (UserRecording.user_id == user.id),
            )
            .where(
                RecordingFile.state != "deleted",
                or_(
                    UserRecording.user_id.isnot(None),
                    ~has_user_rec,
                ),
            )
        )
    return (
        select(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .outerjoin(
            UserRecording,
            (UserRecording.recording_file_id == RecordingFile.id)
            & (UserRecording.user_id == user.id),
        )
        .where(
            UserTarget.user_id == user.id,
            RecordingFile.state != "deleted",
            or_(
                UserRecording.user_id.isnot(None),
                ~has_user_rec,
            ),
        )
    )


async def _owned_recording(session: AsyncSession, user: User, recording_id: UUID, lang: str) -> RecordingFile:
    row = (
        await session.execute(_owned_stmt(user).where(RecordingFile.id == recording_id))
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.recording_not_found", lang))
    return row


@router.get("", response_model=list[RecordingOut])
async def list_recordings(
    request: Request,
    response: Response,
    target_id: UUID | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    q: str | None = Query(None, max_length=80),
    date_from: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    date_to: str | None = Query(None, pattern=r"^\d{4}-\d{2}-\d{2}$"),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Loc tu tren BE thay vi chi loc 1 trang o client: q khop storage_key HOAC
    username; date_from/date_to la ngay (YYYY-MM-DD, gioi du lieu UTC).

    Tra them header ``X-Has-More: 1/0`` (query limit+1 roi cat) de FE biet con
    trang sau khong ma khong can field `total` (giu response_model cu)."""
    q_str = q if isinstance(q, str) else None
    d_from = date_from if isinstance(date_from, str) else None
    d_to = date_to if isinstance(date_to, str) else None
    l_val = limit if isinstance(limit, int) else 50
    o_val = offset if isinstance(offset, int) else 0

    stmt = _owned_stmt(user).where(RecordingFile.file_size_bytes > 0)
    if target_id is not None:
        stmt = stmt.where(Target.id == target_id)
    if q_str:
        needle = f"%{q_str.strip().lower()}%"
        stmt = stmt.where(
            func.lower(RecordingFile.storage_key).like(needle)
            | func.lower(Target.external_username).like(needle)
        )
    if d_from:
        try:
            from_dt = datetime.fromisoformat(f"{d_from}T00:00:00+00:00")
            stmt = stmt.where(RecordingFile.created_at >= from_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_from format")
    if d_to:
        try:
            to_dt = datetime.fromisoformat(f"{d_to}T00:00:00+00:00") + timedelta(days=1)
            stmt = stmt.where(RecordingFile.created_at < to_dt)
        except (ValueError, TypeError):
            raise HTTPException(status_code=422, detail="Invalid date_to format")
    stmt = stmt.order_by(RecordingFile.created_at.desc()).limit(l_val + 1).offset(o_val)
    rows = (await session.execute(stmt)).scalars().all()
    has_more = len(rows) > l_val
    rows = rows[:l_val]
    response.headers["X-Has-More"] = "1" if has_more else "0"
    # Cho phep FE doc header custom khi goi API cross-origin (VITE_API_BASE_URL
    # tuyet doi luc dev). Same-origin qua Caddy khong can nhung vo hai.
    response.headers["Access-Control-Expose-Headers"] = "X-Has-More"

    # Prewarm any uncached thumbnails in the background (giới hạn 8 đầu,
    # giữ strong ref chống GC + nuốt lỗi từng thumbnail để 1 key hỏng không
    # spam "Task exception was never retrieved").
    storage = get_storage()
    if getattr(storage, "cache_dir", None):
        from apps.api.routers._telegram_media import _download_key_to_cache

        async def _safe_prewarm(key: str) -> None:
            try:
                await _download_key_to_cache(storage, key, storage.settings)
            except Exception as exc:  # noqa: BLE001
                log.debug("recordings.thumbnail_prewarm_failed", key=key, err=str(exc))

        _warmed = 0
        for f in rows:
            if f.thumbnail_key:
                try:
                    c_path = storage.cache_path_for(f.thumbnail_key)
                except Exception:  # noqa: BLE001
                    continue
                if not os.path.exists(c_path):
                    _spawn_background_task(_safe_prewarm(f.thumbnail_key))
                    _warmed += 1
                    if _warmed >= 8:
                        break

    return await asyncio.gather(*(RecordingOut.from_model_async(f) for f in rows))


@router.get("/{recording_id}", response_model=RecordingOut)
async def get_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    return await RecordingOut.from_model_async(row)


@router.get("/{recording_id}/playback", response_model=PlaybackOut)
async def playback_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """URL the player should load, plus the media kind so the SPA knows whether
    to hand it to hls.js or straight to <video src>.

    HLS needs a prefix-scoped signature: one grant that also covers the hundreds
    of .ts segments sitting next to the manifest.
    """
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    storage = get_storage()
    if row.format == "hls":
        if not hasattr(storage, "presign_prefix"):
            # Falling through to presign_download would hand back a manifest whose
            # every segment 403s: a player that looks fine and plays nothing.
            # Fail loudly instead of shipping that silently. (The S3 backend is
            # the only one without prefix signing; local and telegram both have it.)
            raise HTTPException(
                status_code=501,
                detail="HLS playback requires the local or telegram storage backend",
            )
        url = await storage.presign_prefix(row.storage_key)
        # Fast-start & progressive prewarm: nạp trước seg_00000.ts và các segment
        # tiếp theo vào cache đĩa VPS để khi phát và tua (seek) đạt độ trễ 0-10ms
        if getattr(storage, "cache_dir", None):
            from apps.api.routers._telegram_media import warm_playback_cache
            _spawn_background_task(warm_playback_cache(storage, row.storage_key, storage.settings))
    else:
        url = await storage.presign_download(row.storage_key)
    return {"url": url, "format": row.format}


@router.post("/{recording_id}/seek-hint", status_code=202, include_in_schema=False)
async def seek_hint(
    recording_id: UUID,
    request: Request,
    segment: int | None = Query(None, ge=0, description="Target segment index (legacy clients)"),
    time_seconds: float | None = Query(None, ge=0, description="Timeline position the player seeked to"),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """YouTube-style seek-ahead prefetch hint.

    Khi user tua video đến vị trí mới, frontend gửi vị trí GIÂY trên timeline
    (`time_seconds`) -- backend tự tra segment chứa giây đó bằng cách cộng dồn
    #EXTINF của manifest thật, đúng với mọi độ dài segment (10s/20s/30s tuỳ bản
    ghi). `segment` (index) vẫn được nhận để tương thích client cũ. Backend chủ
    động tải trước các segment xung quanh vào cache đĩa; nhờ đó khi hls.js thực
    sự request segment, dữ liệu đã sẵn sàng trên SSD.
    """
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    storage = get_storage()
    if row.format != "hls" or not getattr(storage, "cache_dir", None):
        return Response(status_code=204)
    if time_seconds is None and segment is None:
        raise HTTPException(status_code=422, detail="time_seconds or segment is required")
    if time_seconds is not None:
        from apps.api.routers._telegram_media import segment_index_for_time
        resolved = await segment_index_for_time(
            storage, row.storage_key, storage.settings, time_seconds
        )
        if resolved is None:
            return Response(status_code=204)
        segment = resolved
    from apps.api.routers._telegram_media import warm_seek_cache
    _spawn_background_task(warm_seek_cache(storage, row.storage_key, storage.settings, segment))
    return Response(status_code=202)


@router.get("/{recording_id}/download", response_model=MediaUrlOut)
async def download_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if row.format == "hls":
        # There is no single file to hand out -- the caller must create an export job,
        # which remuxes the segments into one MP4 on the fly.
        raise HTTPException(
            status_code=409,
            detail="This recording is segmented (HLS); use /export-jobs to get an MP4.",
        )
    url = await get_storage().presign_download(row.storage_key, download=True)
    if not redirect:
        # Browser fetch() can send the Bearer header but cannot read a cross-origin
        # 302 Location, so the SPA asks for the presigned URL as JSON instead.
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.get("/{recording_id}/thumbnail", response_model=MediaUrlOut)
async def thumbnail_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if not row.thumbnail_key:
        raise HTTPException(
            status_code=404, detail=t("error.thumbnail_not_found", request.state.lang)
        )
    url = await get_storage().presign_download(row.thumbnail_key)
    if not redirect:
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.delete("/{recording_id}", status_code=202, response_model=RecordingDeleteOut)
async def delete_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    if (getattr(user, "role", None) or "").lower() == "viewer":
        email = (getattr(user, "email", None) or "").strip().lower()
        if email not in get_settings().admin_emails_set:
            raise HTTPException(status_code=403, detail="Forbidden: read-only viewer role")
    from apps.worker.queue import finalize_queue

    row = await _owned_recording(session, user, recording_id, request.state.lang)

    # 1. Xoa quyen so huu cua user nay tren ban ghi
    await session.execute(
        delete(UserRecording).where(
            UserRecording.user_id == user.id,
            UserRecording.recording_file_id == recording_id,
        )
    )
    await session.flush()

    # 2. Reference counting: kiem tra xem con user nao khac giu ban ghi nay khong
    remaining = (
        await session.execute(
            select(func.count())
            .select_from(UserRecording)
            .where(UserRecording.recording_file_id == recording_id)
        )
    ).scalar_one()

    if remaining == 0:
        if row.state != "deleting":
            row.state = "deleting"
            row.delete_progress_done = 0
            row.delete_error = None
            session.add(row)
            await session.commit()

            pushed = await finalize_queue.put_unique("delete_recording", str(row.id))
            if not pushed:
                log.info("delete_recording.local_enqueue_skipped", recording_id=str(row.id))
        else:
            await session.commit()
    else:
        await session.commit()
        log.info(
            "delete_recording.unlinked_for_user",
            recording_id=str(recording_id),
            user_id=str(user.id),
            remaining=remaining,
        )

    return {"detail": "deletion_accepted", "recording_id": str(recording_id)}


async def _run_export_ffmpeg(job_id: str, args: list[str]):
    """Chay ffmpeg va bam tien do qua -progress. Tra ve (proc, stderr_bytes)."""
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        last_written = -1.0
        while True:
            line_bytes = await proc.stdout.readline()
            if not line_bytes:
                break
            secs = _parse_ffmpeg_progress_line(line_bytes.decode("utf-8", "replace"))
            if secs is not None and secs - last_written >= 1.0:
                export_jobs.set_progress(job_id, secs)
                last_written = secs
        _, err = await proc.communicate()
        return proc, err
    except BaseException:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise


async def _write_cached_export_playlist(storage, storage_key: str, out_dir: str) -> str | None:
    """Build an ffmpeg playlist that reads warmed Telegram segments from disk.

    Export already downloads each HLS segment into the shared cache. Sending
    ffmpeg back through the signed HTTP media route adds a request and proxy
    overhead per segment, so use a local playlist when every referenced file
    is present. Keep the HTTP playlist as a safe fallback for partial caches.
    """
    from apps.api.routers._telegram_media import _load_manifest_body

    try:
        body = await _load_manifest_body(storage, storage_key, get_settings())
        prefix = storage.prefix_of(storage_key)
        rewritten: list[str] = []
        found = 0
        for line in body.splitlines():
            uri = line.strip()
            if not uri or uri.startswith("#"):
                rewritten.append(line)
                continue
            # HLS segment URIs are relative to the manifest. Strip an optional
            # query string before mapping into the cache volume.
            relative = uri.split("?", 1)[0].split("#", 1)[0]
            key = f"{prefix}/{relative}"
            segment_path = storage.cache_path_for(key)
            if not await asyncio.to_thread(os.path.isfile, segment_path):
                return None
            rewritten.append(segment_path)
            found += 1
        if not found:
            return None
        local_playlist = os.path.join(out_dir, "export.m3u8")

        def write_playlist() -> None:
            with open(local_playlist, "w", encoding="utf-8") as fh:
                fh.write("\n".join(rewritten) + "\n")

        await asyncio.to_thread(write_playlist)
        return local_playlist
    except Exception as exc:  # noqa: BLE001
        log.debug("export.local_playlist_unavailable", error=str(exc))
        return None


async def _write_botapi_export_playlist(storage, storage_key: str, out_dir: str) -> str | None:
    """Use Telegram Bot API's shared local files directly when they are present.

    The API and local Bot API share the same data volume in production. Copying
    every large segment into the LRU cache before remuxing creates avoidable
    read/write I/O; ffmpeg can read these immutable source files directly.
    Remote Bot API deployments fall back to the warmed-cache playlist path.
    """
    from apps.api.routers._telegram_media import _load_manifest_body, get_or_refresh_file_path
    from packages.db.session import session_scope

    try:
        settings = get_settings()
        body = await _load_manifest_body(storage, storage_key, settings)
        prefix = storage.prefix_of(storage_key)
        entries: list[tuple[str, str]] = []
        for line in body.splitlines():
            uri = line.strip()
            if not uri or uri.startswith("#"):
                entries.append((line, ""))
                continue
            relative = uri.split("?", 1)[0].split("#", 1)[0]
            entries.append((line, f"{prefix}/{relative}"))

        keys = {key for _, key in entries if key}
        if not keys:
            return None
        async with session_scope() as session:
            requested_keys = list(keys)
            rows = []
            # Stay below older SQLite bind-variable limits on long recordings.
            for start in range(0, len(requested_keys), 500):
                rows.extend(
                    (
                        await session.execute(
                            select(TelegramObject).where(
                                TelegramObject.storage_key.in_(requested_keys[start : start + 500]),
                                TelegramObject.state == "uploaded",
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
        objects = {obj.storage_key: obj for obj in rows}
        local_paths: dict[str, str] = {}
        slots = asyncio.Semaphore(max(1, settings.export_prewarm_concurrency))

        async def resolve_local_path(key: str) -> tuple[str, str] | None:
            obj = objects.get(key)
            if not obj or not obj.file_id:
                return None
            async with slots:
                path = await get_or_refresh_file_path(obj, storage.client, settings)
                if not os.path.isabs(path) or not await asyncio.to_thread(os.path.isfile, path):
                    return None
                return key, path.replace("\\", "/")

        resolved = await asyncio.gather(*(resolve_local_path(key) for key in keys))
        if any(item is None for item in resolved):
            return None
        local_paths.update(item for item in resolved if item is not None)

        rewritten = [local_paths[key] if key else line for line, key in entries]
        local_playlist = os.path.join(out_dir, "export-local.m3u8")

        def write_playlist() -> None:
            with open(local_playlist, "w", encoding="utf-8") as fh:
                fh.write("\n".join(rewritten) + "\n")

        await asyncio.to_thread(write_playlist)
        return local_playlist
    except Exception as exc:  # noqa: BLE001
        log.debug("export.botapi_playlist_unavailable", error=str(exc))
        return None


def _export_job_cancelled(job_id: str) -> bool:
    """True neu job da o trang thai terminal truoc khi ffmpeg chay.

    DELETE /export-jobs chi huy job queued (khong kill duoc ffmpeg dang chay),
    nen task worker phai tu kiem tra sau moi diem await dai (cho slot, warm
    cache): neu user da huy trong luc cho thi dung lai thay vi remux tiep roi
    goi set_done() lam job "song lai".
    """
    job = export_jobs.get(job_id)
    return job is not None and job.state == "failed"


async def _run_export_job(job_id: str, recording_id: UUID, storage_key: str, file_size_bytes: int | None) -> None:
    acquired = False

    async def _acquire_export_slot() -> bool:
        """Chiem slot remux DUNG TRUOC khi bat dau viec nang (warm cache/ffmpeg).

        Slot KHONG duoc giu trong cua so 8s cho edge worker claim: export duoc
        edge nhan khong ton CPU/RAM local, giu slot qua buoc cho chi lam cac
        export fallback khac phai hanh vai giay vo ly. Flag `acquired` dat SAU
        khi acquire thanh cong: neu task bi cancel trong luc dang cho slot,
        CancelledError (BaseException) nhay qua khoi except o duoi; khong co
        flag thi finally van release() mot semaphore chua duoc acquire -> bien
        dem tran va cuoi cung HAI export chay dong thoi (mat dang ho RAM tren
        VPS 1GB).
        """
        nonlocal acquired
        try:
            await _export_slot.acquire()
        except Exception as exc:
            log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
            export_jobs.set_failed(job_id, str(exc))
            return False
        acquired = True
        return True

    tmp_dir = None
    success = False
    botapi_local_playlist = False
    try:
        # 3. Kiểm tra đĩa (uu tien RAM disk /dev/shm de giam Disk I/O theo TASK 2)
        # statvfs is a synchronous syscall; keep it off the single API event loop.
        def _free_bytes(path: str) -> int:
            return shutil.disk_usage(path).free

        tmp_root = _export_tmp_root()
        try:
            free_bytes = await asyncio.to_thread(_free_bytes, tmp_root)
        except OSError:
            free_bytes = 0
        needed = int((file_size_bytes or 0) * 1.5) + 512 * 1024 * 1024
        if free_bytes and free_bytes < needed:
            # RAM disk nho hon dia thuong: fallback ve tempdir truoc khi bao loi.
            default_tmp = tempfile.gettempdir()
            if tmp_root != default_tmp:
                try:
                    # One statvfs instead of two: values can differ between calls.
                    fallback_free = await asyncio.to_thread(_free_bytes, default_tmp)
                    if fallback_free >= needed:
                        tmp_root = default_tmp
                        free_bytes = fallback_free
                    else:
                        export_jobs.set_failed(job_id, "not enough disk space to build the export file")
                        return
                except OSError as exc:
                    # Khong xac dinh duoc dung luong dia fallback -> dung lai
                    # sach se thay vi lao vao mkdtemp/ffmpeg tren thu muc da
                    # biet co the khong du cho (ENOSPC giua chung).
                    export_jobs.set_failed(job_id, f"cannot verify disk space for export: {exc}")
                    return
            else:
                export_jobs.set_failed(job_id, "not enough disk space to build the export file")
                return

        # 4. Xác định playlist
        storage = get_storage()
        if getattr(storage, "supports_local_path", False) or hasattr(storage, "resolve"):
            playlist = storage.resolve(storage_key)
            if not os.path.isfile(playlist):
                export_jobs.set_failed(job_id, "manifest not found")
                return
        else:
            if not hasattr(storage, "presign_prefix"):
                export_jobs.set_failed(job_id, "export is not supported by this storage backend")
                return
            signed = await storage.presign_prefix(storage_key)
            playlist = f"http://127.0.0.1:{get_settings().api_internal_port}{signed}"

            # Xử lý trực tiếp trên Master bằng Local SSD Remuxing:
            # Tải song song toàn bộ segment về SSD trước (warm_export_cache 10 luồng),
            # sau đó FFmpeg chạy stream copy cục bộ (-c copy) cực nhanh chỉ trong vài giây,
            # tránh việc Edge Node phải kéo tuần tự hàng trăm segment qua mạng WAN gây nghẽn ở 0%.
            if not await _acquire_export_slot():
                return
            if _export_job_cancelled(job_id):
                log.info("export.cancelled_while_queued", job_id=job_id)
                return
            export_jobs.set_running(job_id)
            log.info("export.local_processing_started", job_id=job_id)
            tmp_dir = tempfile.mkdtemp(prefix="sk-export-", dir=tmp_root)
            export_jobs.set_work_dir(job_id, tmp_dir)
            botapi_playlist = await _write_botapi_export_playlist(storage, storage_key, tmp_dir)
            if botapi_playlist:
                # Bot API's source volume is already local and complete, so let
                # ffmpeg read it directly without copying every byte to tg-cache.
                playlist = botapi_playlist
                botapi_local_playlist = True
                export_jobs.set_download_progress(job_id, 1, 1)
                log.info("export.botapi_local_playlist_enabled", job_id=job_id)
            else:
                try:
                    from apps.api.routers._telegram_media import warm_export_cache

                    await warm_export_cache(
                        storage,
                        storage_key,
                        get_settings(),
                        on_progress=lambda d, t: export_jobs.set_download_progress(
                            job_id, d, t
                        ),
                    )
                except Exception as exc:  # noqa: BLE001
                    log.warning("export.warm_skipped", job_id=job_id, error=str(exc))
            if _export_job_cancelled(job_id):
                log.info("export.cancelled_during_warm", job_id=job_id)
                return

        # Nhánh local-storage không đi qua bước cho edge claim, giữ slot tại đây
        # trước khi ghi file; nhánh Telegram đã giữ slot từ pha warm cache rồi.
        if not acquired and not await _acquire_export_slot():
            return
        if _export_job_cancelled(job_id):
            log.info("export.cancelled_while_queued", job_id=job_id)
            return

        if tmp_dir is None:
            tmp_dir = tempfile.mkdtemp(prefix="sk-export-", dir=tmp_root)
            # Dang ky ngay, truoc khi ffmpeg chay. Ke tu day
            # cleanup_orphan_export_dirs() se bo qua thu muc nay.
            export_jobs.set_work_dir(job_id, tmp_dir)
        out_path = os.path.join(tmp_dir, f"recording-{recording_id}.mp4")

        if (
            not getattr(storage, "supports_local_path", False)
            and hasattr(storage, "cache_path_for")
            and not botapi_local_playlist
        ):
            local_playlist = await _write_cached_export_playlist(storage, storage_key, tmp_dir)
            if local_playlist:
                playlist = local_playlist
                log.info("export.local_playlist_enabled", job_id=job_id)

        # 5. Chạy ffmpeg
        args = _export_ffmpeg_args_with_progress(playlist, out_path, copy_audio=True)
        proc, err = await _run_export_ffmpeg(job_id, args)

        # Duong lui 1: neu copy audio that bai (luong khong phai AAC, ADTS hong)
        # thi ma hoa lai AUDIO dung mot lan. Cham hon nhung con hon khong co file.
        if proc.returncode != 0 or not os.path.isfile(out_path):
            log.warning(
                "export.copy_audio_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-800:],
            )
            try:
                if os.path.exists(out_path):
                    await asyncio.to_thread(os.remove, out_path)
            except OSError:
                pass
            proc, err = await _run_export_ffmpeg(
                job_id,
                _export_ffmpeg_args_with_progress(playlist, out_path, copy_audio=False),
            )

        # Duong lui 2 (hiem): ca copy video cung that bai (video khong phai
        # H.264) -> re-encode that su voi veryfast/crf23 hoac HW encoder.
        if proc.returncode != 0 or not os.path.isfile(out_path):
            try:
                if os.path.exists(out_path):
                    await asyncio.to_thread(os.remove, out_path)
            except OSError:
                pass
            hw = await asyncio.to_thread(_detect_hw_h264_encoder)
            re_argv = _export_reencode_args(playlist, out_path, hw_encoder=hw)
            re_argv = [re_argv[0], "-progress", "pipe:1", "-nostats", *re_argv[1:]]
            log.warning("export.retry_full_reencode", recording_id=str(recording_id), hw=hw or "libx264")
            proc, err = await _run_export_ffmpeg(job_id, re_argv)

        if proc.returncode != 0 or not os.path.isfile(out_path):
            log.error(
                "export.ffmpeg_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-2000:],
            )
            export_jobs.set_failed(job_id, "export failed")
        else:
            out_size = await asyncio.to_thread(os.path.getsize, out_path)
            export_jobs.set_done(job_id, out_path, out_size)
            success = True

    except Exception as exc:
        log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
        export_jobs.set_failed(job_id, str(exc))
    finally:
        if acquired:
            _export_slot.release()
        if not success and tmp_dir and os.path.exists(tmp_dir):
            shutil.rmtree(tmp_dir, ignore_errors=True)


@router.post("/{recording_id}/export-jobs", status_code=202, response_model=ExportJobOut)
async def create_export_job(
    recording_id: UUID,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if row.format != "hls":
        raise HTTPException(status_code=400, detail="only HLS recordings need export")

    cached_job = export_jobs.find_cached(recording_id, user.id)
    if cached_job:
        response.status_code = 200
        return {
            "job_id": cached_job.job_id,
            "state": "done",
            "percent": 100.0,
            "queue_position": 0,
            "cached": True,
        }

    for j in export_jobs.jobs.values():
        if j.recording_id == recording_id and j.user_id == user.id and j.state in ("queued", "running"):
            return {
                "job_id": j.job_id,
                "state": j.state,
                "percent": j.percent,
                "queue_position": export_jobs.queue_position(j.job_id),
                "cached": False,
            }

    job = export_jobs.create(recording_id, user.id, row.duration_seconds)
    task = asyncio.create_task(
        _run_export_job(job.job_id, recording_id, row.storage_key, row.file_size_bytes)
    )
    _ACTIVE_EXPORT_TASKS.add(task)
    task.add_done_callback(_ACTIVE_EXPORT_TASKS.discard)
    return {
        "job_id": job.job_id,
        "state": "queued",
        "percent": 0.0,
        "queue_position": export_jobs.queue_position(job.job_id),
        "cached": False,
    }


@router.get("/export-jobs/{job_id}", response_model=ExportJobOut)
async def get_export_job(
    job_id: str,
    user: User = Depends(get_current_user),
):
    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    if job.user_id != user.id:
        raise HTTPException(status_code=403, detail="forbidden")

    download_url = None
    if job.state == "done":
        exp = int(time.time()) + _EXPORT_TTL_SECONDS
        sig = _export_sign(job.job_id, exp)
        download_url = f"/api/v1/recordings/{job.recording_id}/export-download?job_id={job.job_id}&exp={exp}&sig={sig}"

    return {
        "job_id": job.job_id,
        "state": job.state,
        "phase": job.phase,
        "percent": job.percent,
        "queue_position": export_jobs.queue_position(job.job_id),
        "downloaded": job.downloaded,
        "download_total": job.download_total,
        "out_time_seconds": job.out_time_seconds,
        "duration_seconds": job.duration_seconds,
        "error": job.error,
        "download_url": download_url,
    }


@router.delete("/export-jobs/{job_id}", response_model=dict)
async def cancel_export_job(
    job_id: str,
    user: User = Depends(get_current_user),
):
    """Huy job export dang queued (chua chay ffmpeg).

    Flow TASK 2 la async (202 + poll), nut Huy giup user thoat hang doi ma
    khong doi worker tu fail_stalled sau 1h. Job running tra 409 (dang remux,
    poll tiep vai giay la xong vi -c copy o nguong I/O).
    """
    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")
    if job.user_id != user.id:
        raise HTTPException(status_code=403, detail="forbidden")
    if job.state == "done":
        return {"status": "ok", "state": "done"}
    if not export_jobs.cancel(job_id):
        raise HTTPException(status_code=409, detail="job already running, try again shortly")
    return {"status": "ok", "state": "failed"}


def _format_vtt_ts(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}"


@router.get("/{recording_id}/storyboard.vtt")
async def storyboard_vtt(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """WebVTT scrubbing preview.

    Co sprite sheet (ban ghi MOI sau khi finalize sinh `<base>/storyboard.jpg`):
    moi cue dai `interval` giay, payload `sprite.jpg#xywh=x,y,160,90` -- FE crop
    tile tuong ung bang CSS (media fragment trong <img> khong phai duong chay
    da browser). Khong co sprite: roi ve contract cu -- moi cue = 1 HLS segment
    (EXTINF that) voi cung mot thumbnail URL da ky.

    LUU Y: layout duoc tai tinh tu settings hien tai, trong khi sprite da "nung"
    luc finalize. Doi STORYBOARD_MAX_TILES/MIN_DURATION_SECONDS sau khi da co
    ban ghi se lam cue lech tile cu -- xem canh bao trong settings.py.
    """
    from apps.api.routers._telegram_media import _load_manifest_body
    from packages.core.storyboard import storyboard_layout, storyboard_vtt_body

    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if row.format != "hls":
        raise HTTPException(status_code=400, detail="only HLS recordings have a storyboard")
    storage = get_storage()
    settings = get_settings()

    duration = float(row.duration_seconds or 0)
    if row.storyboard_key and duration > 0:
        layout = storyboard_layout(
            duration,
            max_tiles=int(settings.storyboard_max_tiles),
            min_duration_seconds=float(settings.storyboard_min_duration_seconds),
        )
        if layout is not None:
            try:
                sprite_url = await storage.presign_download(row.storyboard_key)
            except Exception:  # noqa: BLE001
                sprite_url = None
            if sprite_url:
                return Response(
                    content=storyboard_vtt_body(layout, sprite_url, duration),
                    media_type="text/vtt",
                    # private: VTT chua URL da ky cua user nay, khong de cache
                    # chung phuc vu cho user khac.
                    headers={"Cache-Control": "private, max-age=3600"},
                )

    try:
        if getattr(storage, "supports_local_path", False) or hasattr(storage, "resolve"):
            manifest_path = storage.resolve(row.storage_key)
            with open(manifest_path, "r", encoding="utf-8") as fh:
                body = fh.read()
        else:
            body = await _load_manifest_body(storage, row.storage_key, storage.settings)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        log.error(
            "recording.manifest_load_failed",
            recording_id=str(recording_id),
            storage_key=row.storage_key,
            error=str(exc),
        )
        raise HTTPException(status_code=500, detail="Unable to load recording manifest") from None

    import re as _re

    extinf_re = _re.compile(r"^#EXTINF:([0-9.]+)")
    thumb_url = None
    if row.thumbnail_key:
        try:
            thumb_url = await storage.presign_download(row.thumbnail_key)
        except Exception:  # noqa: BLE001
            thumb_url = None
    cues: list[tuple[float, float]] = []
    t = 0.0
    pending: float | None = None
    for raw in body.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTINF:"):
            m = extinf_re.match(line)
            pending = float(m.group(1)) if m else 0.0
            continue
        if line.startswith("#"):
            continue
        if pending is None:
            continue
        cues.append((t, t + pending))
        t += pending
        pending = None
        if len(cues) >= 500:
            break
    if not cues:
        raise HTTPException(status_code=404, detail="no segments in manifest")
    payload = thumb_url or ""
    out = ["WEBVTT", ""]
    for start, end in cues:
        out.append(f"{_format_vtt_ts(start)} --> {_format_vtt_ts(end)}")
        out.append(payload)
        out.append("")
    return Response(
        content="\n".join(out) + "\n",
        media_type="text/vtt",
        # private: VTT chua thumbnail URL da ky cua user nay, khong de cache
        # chung phuc vu cho user khac.
        headers={"Cache-Control": "private, max-age=3600"},
    )


@router.get("/{recording_id}/export-download")
async def export_download(
    recording_id: UUID,
    job_id: str = Query(...),
    exp: str = Query(...),
    sig: str = Query(...),
):
    if not _export_verify(job_id, exp, sig):
        raise HTTPException(status_code=403, detail="invalid or expired export link")

    job = export_jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="job not found")

    if job.state != "done" or job.recording_id != recording_id:
        raise HTTPException(status_code=404, detail="file not found")

    if not job.file_path or not os.path.exists(job.file_path):
        raise HTTPException(status_code=404, detail="file not found")

    # Accept-Ranges: bytes de Starlette tu cat 206 Partial Content -> client
    # tua (seek) ngay tren file MP4 vua export ma khong tai lai tu byte 0.
    # Output da +faststart (moov dau file) nen timeline parse duoc ngay.
    return FileResponse(
        job.file_path,
        media_type="video/mp4",
        filename=f"{recording_id}.mp4",
        headers={"Accept-Ranges": "bytes"},
    )


@router.post("/cleanup-empty", response_model=dict)
async def cleanup_empty_recordings(
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
) -> dict:
    """Purges ghost 0-byte or <= 5s recording files safely via the deletion queue."""
    if (getattr(user, "role", None) or "").lower() == "viewer":
        email = (getattr(user, "email", None) or "").strip().lower()
        if email not in get_settings().admin_emails_set:
            raise HTTPException(status_code=403, detail="Forbidden: read-only viewer role")

    from apps.worker.queue import finalize_queue

    # 1. Find all 0-byte / empty recording files owned by user's targets (excluding already deleting/deleted)
    if user.role in ("owner", "admin"):
        stmt = (
            select(RecordingFile.id, RecordingFile.session_id)
            .where(
                RecordingFile.state != "deleted",
                or_(
                    RecordingFile.file_size_bytes <= 0,
                    RecordingFile.file_size_bytes.is_(None),
                    RecordingFile.duration_seconds <= 5,
                ),
            )
        )
    else:
        stmt = (
            select(RecordingFile.id, RecordingFile.session_id)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(
                UserTarget.user_id == user.id,
                RecordingFile.state != "deleted",
                or_(
                    RecordingFile.file_size_bytes <= 0,
                    RecordingFile.file_size_bytes.is_(None),
                    RecordingFile.duration_seconds <= 5,
                ),
            )
        )
    rows = (await session.execute(stmt)).all()
    file_ids = [r[0] for r in rows]
    sess_ids = list({r[1] for r in rows if r[1]})

    queued_delete_ids: list[str] = []
    if file_ids:
        await session.execute(delete(UserRecording).where(UserRecording.recording_file_id.in_(file_ids)))
        await session.execute(
            update(RecordingFile)
            .where(RecordingFile.id.in_(file_ids))
            .values(state="deleting", delete_progress_done=0, delete_error=None)
        )
        queued_delete_ids = [str(fid) for fid in file_ids]
    if sess_ids:
        await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(sess_ids),
                RecordingSession.status.in_(("finished", "completed")),
            )
            .values(status="failed", error_message="Cleaned up: 0 bytes captured")
        )
    await session.commit()
    for rec_id in queued_delete_ids:
        await finalize_queue.put_unique("delete_recording", rec_id)
    log.info("recordings.empty_cleaned", deleted_files=len(file_ids), updated_sessions=len(sess_ids))
    return {"status": "ok", "deleted_files": len(file_ids), "updated_sessions": len(sess_ids)}

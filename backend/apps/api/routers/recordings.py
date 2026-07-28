"""Recordings: list/browse/download(presigned)/delete (spec FR8)."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import shutil
import tempfile
import time
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from apps.api.auth import get_current_user
from apps.api.export_jobs import export_jobs
from apps.api.schemas import RecordingOut
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target, User, UserTarget
from packages.db.session import get_session
from packages.storage import get_storage

router = APIRouter(prefix="/api/v1/recordings", tags=["recordings"])
log = get_logger("api.recordings")

# Remuxing HLS -> MP4 spawns an ffmpeg per request. On a 956 MB box, two
# concurrent exports plus the recorder is how you get OOM-killed, so exports are
# strictly serialized and the second caller is told to come back later.
_export_slot = asyncio.Semaphore(1)

# A download must work as a plain browser navigation (window.location), and a
# navigation cannot carry an Authorization header. So /export authenticates with
# a short-lived HMAC in the query string -- exactly the pattern /media already
# uses -- and /export-url is the Bearer-authenticated endpoint that mints one.
# Short TTL because the link is used immediately, within one click.
_EXPORT_TTL_SECONDS = 300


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
    hoac bi hong ADTS thi bo loc se that bai, luc do moi ma hoa lai.
    """
    audio_args = (
        ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
        if copy_audio
        else ["-c:a", "aac", "-b:a", "128k"]
    )
    return [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        "-allowed_extensions", "ALL",
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-i", playlist,
        "-c:v", "copy",
        *audio_args,
        "-movflags", "+faststart",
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
    return (
        select(RecordingFile)
        .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
        .join(Target, Target.id == RecordingSession.target_id)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(
            UserTarget.user_id == user.id,
            RecordingFile.state != "deleted",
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
    target_id: UUID | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    stmt = _owned_stmt(user)
    if target_id is not None:
        stmt = stmt.where(Target.id == target_id)
    stmt = stmt.order_by(RecordingFile.created_at.desc()).limit(limit).offset(offset)
    rows = (await session.execute(stmt)).scalars().all()
    return [RecordingOut.from_model(f) for f in rows]


@router.get("/{recording_id}", response_model=RecordingOut)
async def get_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    return RecordingOut.from_model(row)


@router.get("/{recording_id}/playback")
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
    else:
        url = await storage.presign_download(row.storage_key)
    return {"url": url, "format": row.format}


@router.get("/{recording_id}/download")
async def download_recording(
    recording_id: UUID,
    request: Request,
    redirect: bool = Query(True),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    if row.format == "hls":
        # There is no single file to hand out -- the caller must use /export,
        # which remuxes the segments into one MP4 on the fly.
        raise HTTPException(
            status_code=409,
            detail="This recording is segmented (HLS); use /export to download an MP4.",
        )
    url = await get_storage().presign_download(row.storage_key, download=True)
    if not redirect:
        # Browser fetch() can send the Bearer header but cannot read a cross-origin
        # 302 Location, so the SPA asks for the presigned URL as JSON instead.
        return {"url": url}
    return RedirectResponse(url, status_code=302)


@router.get("/{recording_id}/export-url")
async def export_url_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Mint a short-lived signed link to /export.

    Ownership is checked HERE, with a real Bearer token. The signature handed
    back is what /export trusts, because the browser navigation that follows
    cannot send a header.
    """
    await _owned_recording(session, user, recording_id, request.state.lang)
    exp = int(time.time()) + _EXPORT_TTL_SECONDS
    sig = _export_sign(str(recording_id), exp)
    return {"url": f"/api/v1/recordings/{recording_id}/export?exp={exp}&sig={sig}"}


@router.get("/{recording_id}/export")
async def export_recording(
    recording_id: UUID,
    request: Request,
    exp: str = Query(...),
    sig: str = Query(...),
    session: AsyncSession = Depends(get_session),
):
    """Stream an HLS recording back as a single MP4, remuxed on the fly.

    Nothing is buffered: ffmpeg writes to a pipe and we forward 64 KB at a time.
    Never read the output into memory (BytesIO / .read()) -- a multi-GB
    recording would OOM-kill the API container instantly.

    Audio is re-encoded rather than copied. See _export_ffmpeg_args for why
    copying produces a file with no playable audio track.
    """
    if not _export_verify(str(recording_id), exp, sig):
        raise HTTPException(status_code=403, detail="invalid or expired export link")
    # The signature is only ever minted by /export-url, which did the ownership
    # check against a real Bearer token. Holding it is the authorization proof.
    row = (
        await session.execute(
            select(RecordingFile).where(RecordingFile.id == recording_id)
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(
            status_code=404, detail=t("error.recording_not_found", request.state.lang)
        )
    if row.format != "hls":
        url = await get_storage().presign_download(row.storage_key, download=True)
        return RedirectResponse(url, status_code=302)

    storage = get_storage()
    if getattr(storage, "supports_local_path", False) or hasattr(storage, "resolve"):
        playlist = storage.resolve(row.storage_key)
        if not os.path.isfile(playlist):
            raise HTTPException(status_code=404, detail="manifest not found")
    else:
        # Telegram backend: there is no manifest on this disk. Instead of
        # downloading the whole recording first (a multi-GB temp file on a small
        # VPS), point ffmpeg at our own /media route over loopback. ffmpeg then
        # pulls one segment at a time through the same cache + prefetch path the
        # browser uses, and memory stays flat.
        if not hasattr(storage, "presign_prefix"):
            raise HTTPException(status_code=501, detail="export is not supported by this storage backend")
        signed = await storage.presign_prefix(row.storage_key)
        playlist = f"http://127.0.0.1:{get_settings().api_internal_port}{signed}"

    # Acquire BEFORE returning the response. Checking .locked() and acquiring
    # later inside the generator is a race that two quick clicks slip through,
    # putting two ffmpeg remuxes on a 956 MB box at once.
    try:
        await asyncio.wait_for(_export_slot.acquire(), timeout=0.05)
    except asyncio.TimeoutError:
        raise HTTPException(
            status_code=429, detail="another export is running, try again shortly"
        )

    # Uoc luong cho de khong lam day o VPS. row.file_size_bytes la tong cac segment;
    # MP4 sau remux xap xi bang, nhan he so an toan 1.5 roi doi hoi con du 512 MB.
    tmp_root = tempfile.gettempdir()
    try:
        free_bytes = shutil.disk_usage(tmp_root).free
    except OSError:
        free_bytes = 0
    needed = int((row.file_size_bytes or 0) * 1.5) + 512 * 1024 * 1024
    if free_bytes and free_bytes < needed:
        _export_slot.release()
        raise HTTPException(
            status_code=507,
            detail="not enough disk space to build the export file",
        )

    tmp_dir = tempfile.mkdtemp(prefix="sk-export-", dir=tmp_root)
    out_path = os.path.join(tmp_dir, f"recording-{recording_id}.mp4")

    def _cleanup() -> None:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *_export_ffmpeg_args(playlist, out_path),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            # Van phai giu PIPE: khi ffmpeg chet o packet dau tien thi day la
            # noi duy nhat noi ly do.
            stderr=asyncio.subprocess.PIPE,
        )
        _, err = await proc.communicate()
        if proc.returncode != 0 or not os.path.isfile(out_path):
            log.error(
                "export.ffmpeg_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-2000:],
            )
            _cleanup()
            raise HTTPException(status_code=500, detail="export failed")
    except HTTPException:
        raise
    except BaseException:
        # BaseException chu khong phai Exception: client ngat ket noi giua chung
        # se nem CancelledError, va CancelledError khong phai Exception tu 3.8.
        # Bo sot no la ffmpeg mo coi tiep tuc dot CPU tren VPS.
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        _cleanup()
        raise
    finally:
        # ffmpeg da xong, nha slot ngay. Giai doan gui file khong ton CPU nen
        # khong can giu cho, neu khong mot ban ghi 3 tieng se chan moi nguoi
        # suot ca luc tai ve.
        _export_slot.release()

    # FileResponse tu xu ly header Range -> day chinh la thu cho phep tua.
    return FileResponse(
        out_path,
        media_type="video/mp4",
        filename=f"recording-{recording_id}.mp4",
        background=BackgroundTask(_cleanup),
    )


@router.get("/{recording_id}/thumbnail")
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


@router.delete("/{recording_id}", status_code=202)
async def delete_recording(
    recording_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    from apps.worker.queue import finalize_queue

    row = await _owned_recording(session, user, recording_id, request.state.lang)

    if row.state == "deleting":
        return {"detail": "deletion_accepted", "recording_id": str(recording_id)}

    row.state = "deleting"
    row.delete_progress_done = 0
    row.delete_error = None
    session.add(row)
    await session.commit()

    # Best-effort local enqueue: fast path when the API and the worker share a
    # process (tests, single-process dev runs). In production they are separate
    # containers with separate in-memory queues, so the authoritative trigger is
    # the state="deleting" row above, which the worker's delete sweeper picks
    # up within DELETE_SWEEP_INTERVAL_SECONDS. Never roll the state back here:
    # doing so is what made deletes hang forever at 0%.
    pushed = await finalize_queue.put_unique("delete_recording", str(row.id))
    if not pushed:
        log.info("delete_recording.local_enqueue_skipped", recording_id=str(row.id))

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


async def _run_export_job(job_id: str, recording_id: UUID, storage_key: str, file_size_bytes: int | None) -> None:
    try:
        await _export_slot.acquire()
    except Exception as exc:
        log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
        export_jobs.set_failed(job_id, str(exc))
        return

    tmp_dir = None
    success = False
    try:
        export_jobs.set_running(job_id)

        # 3. Kiểm tra đĩa
        tmp_root = tempfile.gettempdir()
        try:
            free_bytes = shutil.disk_usage(tmp_root).free
        except OSError:
            free_bytes = 0
        needed = int((file_size_bytes or 0) * 1.5) + 512 * 1024 * 1024
        if free_bytes and free_bytes < needed:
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
            # Keo truoc moi segment ve cache dia, chay song song. Neu bo qua
            # buoc nay ffmpeg se tu keo tung cai mot theo thu tu playlist va
            # do tre mang bi cong don theo so segment.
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

        tmp_dir = tempfile.mkdtemp(prefix="sk-export-", dir=tmp_root)
        # Dang ky ngay, truoc khi ffmpeg chay. Ke tu day
        # cleanup_orphan_export_dirs() se bo qua thu muc nay.
        export_jobs.set_work_dir(job_id, tmp_dir)
        out_path = os.path.join(tmp_dir, f"recording-{recording_id}.mp4")

        # 5. Chạy ffmpeg
        copy_audio = True
        args = _export_ffmpeg_args_with_progress(playlist, out_path, copy_audio=True)
        proc, err = await _run_export_ffmpeg(job_id, args)

        # Duong lui: neu copy audio that bai (luong khong phai AAC, ADTS hong)
        # thi ma hoa lai dung mot lan. Cham hon nhung con hon khong co file.
        if (proc.returncode != 0 or not os.path.isfile(out_path)) and copy_audio:
            log.warning(
                "export.copy_audio_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-800:],
            )
            copy_audio = False
            try:
                if os.path.exists(out_path):
                    os.remove(out_path)
            except OSError:
                pass
            proc, err = await _run_export_ffmpeg(
                job_id,
                _export_ffmpeg_args_with_progress(playlist, out_path, copy_audio=False),
            )

        if proc.returncode != 0 or not os.path.isfile(out_path):
            log.error(
                "export.ffmpeg_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-2000:],
            )
            export_jobs.set_failed(job_id, "export failed")
        else:
            export_jobs.set_done(job_id, out_path, os.path.getsize(out_path))
            success = True

    except Exception as exc:
        log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
        export_jobs.set_failed(job_id, str(exc))
    finally:
        _export_slot.release()
        if not success and tmp_dir and os.path.exists(tmp_dir):
            shutil.rmtree(tmp_dir, ignore_errors=True)


@router.post("/{recording_id}/export-jobs", status_code=202)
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

    cached_job = export_jobs.find_cached(recording_id)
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
    asyncio.create_task(
        _run_export_job(job.job_id, recording_id, row.storage_key, row.file_size_bytes)
    )
    return {
        "job_id": job.job_id,
        "state": "queued",
        "percent": 0.0,
        "queue_position": export_jobs.queue_position(job.job_id),
        "cached": False,
    }


@router.get("/export-jobs/{job_id}")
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

    return FileResponse(
        job.file_path,
        media_type="video/mp4",
        filename=f"{recording_id}.mp4",
    )


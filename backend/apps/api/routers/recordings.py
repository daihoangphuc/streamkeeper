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

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse, RedirectResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from apps.api.auth import get_current_user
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


def _export_ffmpeg_args(playlist: str, out_path: str) -> list[str]:
    """Build the ffmpeg argv that remuxes an HLS playlist into MP4 on stdout.

    Two constraints fight each other here and the combination below is the only
    one that satisfies both.

    1. The output is a pipe, which is not seekable, so the mp4 muxer needs
       +empty_moov: write the moov atom up front instead of at the end.
       +faststart is impossible for the same reason -- it rewrites the file.

    2. MPEG-TS segments carry AAC wrapped in ADTS. MP4 needs raw AAC plus an
       esds atom holding the AudioSpecificConfig. Normally ffmpeg auto-inserts
       the aac_adtstoasc bitstream filter, but that filter can only derive the
       config from the first audio packet -- which arrives *after* +empty_moov
       has already written the header. The result is either a hard mux failure
       ("Malformed AAC bitstream detected") or, with the filter forced on, a
       file whose esds is empty: video plays, audio is silent in any player
       that follows the spec, e.g. Windows Media Player.

    Re-encoding the audio sidesteps this entirely: the AAC encoder produces its
    extradata at init time, so esds is correct before the first packet exists.
    Video is still copied, so the expensive H.264 data is untouched and CPU cost
    stays negligible on a 956 MB VPS.

    Do NOT "optimise" this back to -c copy. It produces a 47 KB broken file.
    """
    return [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel", "error",
        "-allowed_extensions", "ALL",
        # The telegram backend feeds a loopback HTTP manifest instead of a file
        # path, so the HLS demuxer must be allowed to follow http/tcp children.
        # Explicitly whitelisted (not disabled) so a hostile manifest still
        # cannot make ffmpeg read arbitrary local files.
        "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
        "-i", playlist,
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "128k",
        # Ghi ra FILE chu khong phai pipe, nen dich den seek duoc va ffmpeg co
        # the doi moov len dau file. Day chinh la dieu kien de trinh duyet tua
        # duoc. Doi lai phai cho remux xong moi bat dau tra ve.
        "-movflags", "+faststart",
        "-f", "mp4",
        out_path,
    ]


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

    if finalize_queue.full():
        raise HTTPException(
            status_code=503,
            detail=t("error.queue_full", request.state.lang) if hasattr(request.state, "lang") else "Queue full",
        )

    row.state = "deleting"
    row.delete_progress_done = 0
    row.delete_error = None
    session.add(row)
    await session.commit()

    try:
        await finalize_queue.put_unique("delete_recording", str(row.id))
    except Exception as exc:
        row.state = "active"
        session.add(row)
        await session.commit()
        raise HTTPException(status_code=503, detail="Failed to enqueue delete job") from exc

    return {"detail": "deletion_accepted", "recording_id": str(recording_id)}


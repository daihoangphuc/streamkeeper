"""In-process post-processing jobs: finalize (concat/remux/thumbnail/probe/upload/notify)
and a scheduled retention cleanup. These are short, bounded, retryable units of work.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import sqlite3
import tempfile
import time
import uuid
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import and_, exists, func, or_, select, update

from apps.postprocess_worker.notify import dispatch_event
from apps.worker.queue import finalize_queue
from packages.core.domain import EventType
from packages.core.logging import get_logger
from packages.core.metrics import postprocess_duration_seconds, recordings_finished_total
from packages.core.settings import get_settings
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    UserTarget,
)
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("postprocess")


def _write_concat_file(path: str, parts: list[str], session_dir: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.writelines(f"file '{os.path.join(session_dir, name)}'\n" for name in parts)


async def _kill_proc(proc: asyncio.subprocess.Process) -> None:
    """SIGKILL roi cho tien trinh tha hat -- khong de ffmpeg zombie treo slot."""
    if proc.returncode is not None:
        return
    try:
        proc.kill()
    except ProcessLookupError:
        return
    try:
        await proc.wait()
    except Exception:  # noqa: BLE001
        pass


async def _run(cmd: list[str], *, timeout: float | None = None) -> None:
    """Chay lenh va doi ket qua, voi tran thoi gian tuyet doi.

    Khong co timeout thi MOT ffmpeg treo se giu vinh vien nut thanh toan duy
    nhat cua hang doi postprocess (postprocess_concurrency=1) ma khong ai phan
    biet duoc "dang cham" voi "da chet".
    """
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE
    )
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        await _kill_proc(proc)
        raise RuntimeError(f"{cmd[0]} timed out after {timeout:.0f}s") from None
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed ({proc.returncode}): {stderr.decode()[:400]}")


async def _ffprobe(path: str, *, timeout: float | None = None) -> dict:
    cmd = [
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        await _kill_proc(proc)
        raise RuntimeError(f"ffprobe timed out after {timeout:.0f}s on {path}") from None
    data = json.loads(out.decode() or "{}")
    fmt = data.get("format", {})
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    audio = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), {})
    width, height = video.get("width"), video.get("height")
    return {
        "duration": float(fmt.get("duration", 0) or 0),
        "resolution": f"{width}x{height}" if width and height else None,
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name"),
    }


# --- P3 viec so 2: thumbnail WebP ------------------------------------------
# WebP nhe hon JPG ~25-35% cho cung mot muc do net. Chi doi tham so dau ra cua
# ffmpeg, khong dung tai logic nghiep vu nao: neu encode that bai thi chi mat
# thumbnail, video goc va toan bo luong upload khong bi anh huong.

_THUMB_MIME = {"webp": "image/webp", "jpg": "image/jpeg"}


def _thumb_encode_args(fmt: str, settings) -> list[str]:
    """ffmpeg output args for one still frame in ``fmt``.

    compression_level 4 (mac dinh libwebp la 6) la diem can bang do tren VPS
    1 core: nhanh hon dang ke ma dung luong gan nhu khong doi. Thumbnail chi
    tao 1 lan/ban ghi va postprocess_concurrency=1, nen tai CPU them la mot
    xung nhip ngan, khong phai tai lien tuc.
    """
    if fmt == "webp":
        return [
            "-frames:v", "1",
            "-c:v", "libwebp",
            "-quality", str(settings.thumbnail_webp_quality),
            "-compression_level", str(settings.thumbnail_webp_compression_level),
            "-preset", "picture",
        ]
    return ["-frames:v", "1", "-q:v", "4"]


async def _make_thumbnail(
    sdir: str, base: str, source: str, settings, seek: float | None = None
) -> tuple[str, str, str, bool]:
    """Render one thumbnail and return ``(path, storage_key, content_type, ok)``.

    Falls back to JPG when the WebP encoder is unavailable or fails, so a build
    of ffmpeg without libwebp degrades to the old behaviour instead of shipping
    recordings with no thumbnail at all.
    """
    order = [settings.thumbnail_format]
    if settings.thumbnail_format != "jpg":
        order.append("jpg")
    seek_args = ["-ss", str(seek)] if seek is not None else []
    timeout = float(getattr(settings, "ffmpeg_thumbnail_timeout_seconds", 120.0))
    last_err: str | None = None
    for fmt in order:
        path = os.path.join(sdir, f"thumb.{fmt}")
        try:
            await _run(
                ["ffmpeg", "-y", *seek_args, "-i", source, *_thumb_encode_args(fmt, settings), path],
                timeout=timeout,
            )
        except Exception as exc:  # noqa: BLE001
            last_err = str(exc)
            log.warning("thumbnail.failed", fmt=fmt, err=last_err)
            continue
        if os.path.exists(path) and os.path.getsize(path) > 0:
            if fmt != settings.thumbnail_format:
                log.warning("thumbnail.fallback_used", fmt=fmt, wanted=settings.thumbnail_format)
            return path, f"{base}/thumb.{fmt}", _THUMB_MIME[fmt], True
        log.warning("thumbnail.empty_output", fmt=fmt)
    # Khong tao duoc thumbnail nao: van tra ve key mac dinh nhung ok=False, ban
    # ghi se co thumbnail_key=None (UI da xu ly truong hop nay tu truoc).
    fmt = settings.thumbnail_format
    return (
        os.path.join(sdir, f"thumb.{fmt}"),
        f"{base}/thumb.{fmt}",
        _THUMB_MIME[fmt],
        False,
    )


async def _fail(session_id, message: str) -> None:
    async with session_scope() as session:
        await session.execute(
            update(RecordingSession)
            .where(RecordingSession.id == session_id)
            .values(status="failed", phase="failed", error_message=message[:500])
        )


_PROGRESS_SEGMENT_STRIDE = 5
_PROGRESS_MIN_INTERVAL_SECONDS = 2.0


async def _update_progress(
    session_id: uuid.UUID,
    phase: str,
    done: int,
    total: int,
    bytes_done: int,
    bytes_total: int,
) -> None:
    try:
        # Touch key hang doi moi lan cap nhat progress: mot stream dai (hang
        # nghin segment, Telegram cham nhip) khong the bi coi la "stale" nua
        # vi job dang bao cao hoat dong. Day cung la nhip giu lease song.
        finalize_queue.touch("finalize", str(session_id))
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(
                    phase=phase,
                    progress_done=done,
                    progress_total=total,
                    progress_bytes_done=bytes_done,
                    progress_bytes_total=bytes_total,
                    progress_updated_at=datetime.now(UTC),
                )
            )
    except Exception as exc:  # noqa: BLE001
        log.warning("finalize.update_progress_failed", session_id=str(session_id), err=str(exc))


# --- HLS finalize helpers (Phase A) ----------------------------------------

def _hls_segments(sdir: str) -> list[str]:
    """Finished segment filenames, sorted. `.tmp` files (ffmpeg still writing)
    are excluded by the strict name match.
    """
    pattern = re.compile(r"^seg_(\d{5})\.ts$")
    try:
        entries = os.listdir(sdir)
    except OSError:
        return []
    return sorted(n for n in entries if pattern.match(n))


def _playlist_segments(sdir: str) -> list[str]:
    """Segment ten trong index.m3u8.

    Ke tu khi recorder day segment len storage ngay trong luc ghi (va xoa khoi
    scratch), danh sach file .ts tren dia KHONG con la toan bo ban ghi. Playlist
    moi la nguon su that.
    """
    pattern = re.compile(r"^seg_(\d{5})\.ts$")
    try:
        with open(os.path.join(sdir, "index.m3u8"), encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    return sorted(n for n in (ln.strip() for ln in lines) if pattern.match(n))


async def _uploaded_objects(base: str) -> dict[str, tuple[int, str]]:
    """Trang thai tung segment da nam tren storage, tra ve theo ten file.

    Tra ve ``name -> (size_bytes, state)``: state cho phep lan thu lai SKIP
    nhung segment da upload thanh cong (idempotent retry) thay vi upload lai
    ca ban ghi; size dung de tinh dung luong tong.
    """
    try:
        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(
                        TelegramObject.storage_key,
                        TelegramObject.size_bytes,
                        TelegramObject.state,
                    ).where(TelegramObject.storage_key.like(f"{base}/seg_%"))
                )
            ).all()
    except Exception:  # noqa: BLE001
        return {}
    return {key.rsplit("/", 1)[-1]: (int(size or 0), state) for key, size, state in rows}


async def _uploaded_sizes(base: str) -> dict[str, int]:
    """Kich thuoc cua nhung object da nam tren storage, tra ve theo ten segment.

    Dung de tinh dung tong dung luong ban ghi khi phan lon segment da duoc
    streaming upload day di va xoa khoi dia.
    """
    try:
        async with session_scope() as session:
            rows = (
                await session.execute(
                    select(TelegramObject.storage_key, TelegramObject.size_bytes).where(
                        TelegramObject.storage_key.like(f"{base}/seg_%")
                    )
                )
            ).all()
    except Exception:  # noqa: BLE001
        return {}
    return {key.rsplit("/", 1)[-1]: int(size or 0) for key, size in rows}


def _close_playlist(playlist: str) -> float:
    """Turn the still-open live playlist into a finished VOD one and return its
    total duration (sum of #EXTINF), which is exact and free -- no ffprobe pass
    over the whole recording.

    Written to a temp file then os.replace'd so a crash mid-write can never
    leave a truncated playlist behind.
    """
    with open(playlist, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    total = 0.0
    for line in lines:
        if line.startswith("#EXTINF:"):
            try:
                total += float(line[len("#EXTINF:"):].split(",", 1)[0])
            except ValueError:
                continue

    body = [ln for ln in lines if ln.strip() != "#EXT-X-ENDLIST"]
    if not any(ln.startswith("#EXT-X-PLAYLIST-TYPE") for ln in body):
        # Insert right after the #EXTM3U header so the tag is spec-legal.
        insert_at = 1 if body and body[0].startswith("#EXTM3U") else 0
        body.insert(insert_at, "#EXT-X-PLAYLIST-TYPE:VOD")
    body.append("#EXT-X-ENDLIST")

    tmp = playlist + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write("\n".join(body) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, playlist)
    return total


async def _claim_finalize(session_id: uuid.UUID) -> int:
    """Claim quyen finalize duy nhat cho session, tra ve so lan da thu (>=1).

    Day la lease/claim thay cho khoa dedup 1h trong queue: mot lan thu MOI chi
    duoc chay khi (a) session chua tung o trang thai finalizing, hoac (b) lan
    truoc da nha lease (progress_updated_at = NULL khi that bai), hoac (c) lan
    truoc chet cung ma khong cap nhat progress trong finalize_retry_stale_seconds.

    Tra ve 0 nghia la co mot lan finalize KHAC van con song (progress con moi):
    ke goi phai lui khoi ngay thay vi chay song song -- truoc day day chinh la
    kich ban double-finalize: key queue het han giua chung, reconcile dua lai
    vao hang doi, lan thu hai dung vao unique constraint va be mot session
    khoe khoan thanh "failed".
    """
    settings = get_settings()
    stale = float(getattr(settings, "finalize_retry_stale_seconds", 300.0))
    cutoff = datetime.now(UTC) - timedelta(seconds=stale)
    async with session_scope() as session:
        res = await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_id,
                or_(
                    RecordingSession.status != "finalizing",
                    RecordingSession.progress_updated_at.is_(None),
                    RecordingSession.progress_updated_at < cutoff,
                ),
            )
            .values(
                status="finalizing",
                retry_count=RecordingSession.retry_count + 1,
                progress_updated_at=datetime.now(UTC),
            )
        )
        claimed = (res.rowcount or 0) > 0
    if not claimed:
        return 0
    async with session_scope() as session:
        row = await session.get(RecordingSession, session_id)
        return int(row.retry_count) if row is not None else 1


async def _release_finalize_lease(session_id: uuid.UUID, error_message: str) -> None:
    """Nha lease sau mot lan thu that bai (NHUNG con se thu lai).

    progress_updated_at = NULL la dieu kien de lan thu lai (delay 30s) vuot qua
    CAS trong _claim_finalize ma khong phai doi het cua so stale 300s. Neu
    tien trinh chet truoc khi kip len lich thu lai, reconcile van cuu duoc
    session vi status van la "finalizing" va RecordingFile chua ton tai.
    """
    try:
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(
                    phase="retrying",
                    error_message=error_message[:500],
                    progress_updated_at=None,
                )
            )
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "finalize.lease_release_failed", session_id=str(session_id), err=str(exc)
        )


_retry_tasks: set[asyncio.Task] = set()


def _schedule_finalize_retry(session_id: uuid.UUID, delay_seconds: float, attempt: int) -> None:
    """Len lich thu lai finalize sau delay, KHONG chan slot postprocess.

    Task duoc giu tham chieu trong tap module-level (kem done-callback discard)
    -- create_task ma khong giu reference co the bi garbage collect giua chung.
    Neu worker chet truoc khi task kip chay, reconcile loop van dua session
    vao hang doi lai (status="finalizing", RecordingFile NULL).
    """

    async def _requeue_later() -> None:
        await asyncio.sleep(max(0.0, delay_seconds))
        pushed = await finalize_queue.put_unique("finalize", str(session_id))
        if pushed:
            log.info(
                "finalize.retry_enqueued",
                session_id=str(session_id),
                attempt=attempt,
                delay_seconds=delay_seconds,
            )
        else:
            # Key con ket (job cu chua duoc ack, hoac da co ban khac trong hang
            # doi): reconcile se don lai sau nay, khong can lam gi them.
            log.info(
                "finalize.retry_enqueue_skipped",
                session_id=str(session_id),
                attempt=attempt,
            )

    task = asyncio.create_task(_requeue_later())
    _retry_tasks.add(task)
    task.add_done_callback(_retry_tasks.discard)


async def finalize_session(session_id: str | uuid.UUID) -> None:
    # Queue day sang dang chuoi (queue.py ep str()), nhung cot khoa chinh la
    # Uuid(as_uuid=True). SQLite khong co kieu UUID gon nen SQLAlchemy phai goi
    # value.hex de dong goi -> chuoi khong co .hex -> AttributeError.
    # Postgres/asyncpg chap nhan ca chuoi nen loi nay chi xuat hien tren SQLite.
    if isinstance(session_id, str):
        session_id = uuid.UUID(session_id)
    settings = get_settings()
    started = time.monotonic()
    sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
    platform_code = "unknown"
    target_id = None
    attempt = 0  # so lan thu hien tai (0 = chua claim); duoc _claim_finalize cap nhat
    try:
        async with session_scope() as session:
            rec = await session.get(RecordingSession, session_id)
            if rec is None:
                return
            existing = (await session.execute(
                select(RecordingFile).where(RecordingFile.session_id == session_id).limit(1)
            )).scalar_one_or_none()
            if rec.status == "completed" or existing is not None:
                log.info("finalize.already_completed", session_id=str(session_id))
                return
            target = await session.get(Target, rec.target_id)
            platform_code = target.platform.code
            username = target.external_username
            target_id = rec.target_id

        # Claim lease truoc khi lam bat cu viec nang nao: neu mot lan finalize
        # khac van con song (progress con moi) thi lui khoi ngay. Khong co buoc
        # nay, hai lan thu chay song song khi key queue het han giua chung va
        # lan thua be session khoe thanh "failed" (xem _claim_finalize).
        attempt = await _claim_finalize(session_id)
        if attempt == 0:
            log.info(
                "finalize.claim_rejected",
                session_id=str(session_id),
                reason="another_attempt_active",
            )
            return
        log.info("finalize.claimed", session_id=str(session_id), attempt=attempt)

        on_disk = set(_hls_segments(sdir)) if os.path.isdir(sdir) else set()
        # Hop dia + playlist: nhung segment da duoc streaming upload day di roi
        # xoa khoi scratch VAN thuoc ve ban ghi nay.
        segments = sorted(on_disk | set(_playlist_segments(sdir)))
        parts = (
            sorted(f for f in os.listdir(sdir) if f.endswith(".mkv") and f.startswith("part_"))
            if os.path.isdir(sdir)
            else []
        )
        playlist = os.path.join(sdir, "index.m3u8")
        is_hls = bool(segments) and os.path.isfile(playlist)

        if not is_hls and not parts:
            await _fail(session_id, "no segments to finalize")
            recordings_finished_total.labels(platform=platform_code, result="failed").inc()
            return

        storage = get_storage(settings)
        await storage.ensure_bucket()
        base = f"{platform_code}/{username}/{session_id}"
        # thumb / thumb_key / thumb_type duoc quyet dinh khi render (webp hoac
        # jpg fallback) -- xem _make_thumbnail.

        if is_hls:
            # ---- HLS path: no concat, no remux, no second copy of the video ----
            # Chi xet file 0 byte trong so nhung file CON tren dia -- segment da
            # upload xong thi khong con o day nua va khong phai la loi.
            empty = [
                n for n in segments
                if n in on_disk and os.path.getsize(os.path.join(sdir, n)) == 0
            ]
            if empty:
                log.warning("finalize.empty_segments", count=len(empty), session_id=str(session_id))
                segments = [n for n in segments if n not in set(empty)]
                on_disk -= set(empty)
                for name in empty:
                    try:
                        os.remove(os.path.join(sdir, name))
                    except OSError:
                        pass
            if not segments:
                await _fail(session_id, "no playable segments to finalize")
                recordings_finished_total.labels(platform=platform_code, result="failed").inc()
                return

            duration = int(await asyncio.to_thread(_close_playlist, playlist))
            # Kich thuoc lay tu dia neu file con do, nguoc lai lay tu bang object
            # da luu tru. uploaded_names = segment da upload THANH CONG o lan thu
            # truoc -- lan thu lai bo qua chung (idempotent retry), chi upload
            # phan con thieu.
            remote_objects = await _uploaded_objects(base)
            remote_sizes = {name: size for name, (size, _state) in remote_objects.items()}
            uploaded_names = {
                name for name, (_size, state) in remote_objects.items() if state == "uploaded"
            }

            def _seg_size(name: str) -> int:
                if name in on_disk:
                    try:
                        return os.path.getsize(os.path.join(sdir, name))
                    except OSError:
                        return 0
                return remote_sizes.get(name, 0)

            total_bytes = sum(_seg_size(n) for n in segments)
            biggest = max((_seg_size(n) for n in segments), default=0)
            limit = settings.hls_max_segment_mb * 1024 * 1024
            if biggest > limit:
                # Not fatal now, but phase B's archive tier has a hard per-object
                # ceiling, so record it loudly while it is cheap to notice.
                log.warning(
                    "finalize.segment_too_large",
                    biggest_bytes=biggest,
                    limit_bytes=limit,
                    session_id=str(session_id),
                )

            # Thumbnail from the segment nearest 10% in -- decoding one 6s segment
            # costs nothing, versus seeking into a multi-GB file.
            # Voi streaming upload, segment o moc 10% thuong da roi khoi dia, nen
            # chon segment con lai tren dia gan moc do nhat.
            disk_order = [n for n in segments if n in on_disk]
            if disk_order:
                wanted = segments[min(len(segments) - 1, int(len(segments) * 0.1))]
                probe_name = wanted if wanted in on_disk else disk_order[0]
                probe_target = os.path.join(sdir, probe_name)
            else:
                probe_target = None

            if probe_target is not None:
                thumb, thumb_key, thumb_type, thumb_ok = await _make_thumbnail(
                    sdir, base, probe_target, settings
                )
                probe = await _ffprobe(
                    probe_target,
                    timeout=float(getattr(settings, "ffprobe_timeout_seconds", 60.0)),
                )
            else:
                # Khong con segment nao tren dia (moi thu da luu tru xong).
                # Thieu thumbnail khong duoc phep lam hong ban ghi.
                log.warning("finalize.no_local_segment_for_probe", session_id=str(session_id))
                thumb, thumb_key, thumb_type, thumb_ok = ("", "", "", False)
                probe = {"duration": 0.0, "width": None, "height": None}

            if duration <= 0:
                # Playlist had no usable #EXTINF -- fall back to probing.
                duration = int((probe.get("duration") or 0) * len(segments))

            video_key = f"{base}/index.m3u8"
            # Move file by file. Never read a recording into memory: on a 956 MB
            # box a single buffered GB-scale file is an instant OOM kill.
            #
            # With the Telegram backend this loop is also rate-limited to roughly
            # one object per second, so a 3-hour recording is ~1800 segments and
            # ~30 minutes of uploading. That is fine -- it runs in the background
            # worker and the recording is already safe on disk -- but it must be
            # crash-resumable and it must log progress, otherwise an operator
            # watching the logs concludes the worker has hung.
            total = len(segments)
            bytes_done = 0
            last_written_done = 0
            last_written_time = time.monotonic()

            await _update_progress(
                session_id, "uploading", 0, total, 0, total_bytes
            )

            # Upload SONG SONG thay vi tuan tu.
            #
            # Truoc day vong lap nay upload tung segment mot va moi lan upload
            # con bi TelegramClient cham nhip 1.2s, nen mot ban ghi vai phut
            # (hang chuc segment) mat nhieu phut chi de ngoi doi -- do chinh la
            # cam giac "bam Stop xong treo hon 10 phut". Bay gio N upload chay
            # cung luc (TELEGRAM_UPLOAD_CONCURRENCY) va client tu gian nhip khi
            # Telegram tra 429, nen thong luong cao hon nhieu lan ma van an toan.
            upload_concurrency = max(
                1, int(getattr(settings, "telegram_upload_concurrency", 1))
            )
            if settings.storage_backend != "telegram":
                # Local/S3 khong co gioi han rate cua Bot API; giu tuan tu de
                # khong doi hanh vi da on dinh cua hai backend nay.
                upload_concurrency = 1
            slots = asyncio.Semaphore(upload_concurrency)
            progress_lock = asyncio.Lock()
            done_count = 0

            async def _upload_segment(name: str) -> None:
                nonlocal bytes_done, done_count, last_written_done, last_written_time
                seg_path = os.path.join(sdir, name)
                seg_size = _seg_size(name)
                async with slots:
                    if name in uploaded_names:
                        # Lan thu truoc da upload thanh cong segment nay: bo qua
                        # de retry la idempotent (khong gui lai Telegram, khong
                        # tinh nhip 429). Da bao gom trong bytes_done o duoi.
                        pass
                    elif os.path.exists(seg_path):
                        await storage.upload_file(seg_path, f"{base}/{name}", "video/mp2t")
                        if settings.stream_upload_enabled and settings.stream_upload_delete_after:
                            # Giai phong scratch ngay: khong co ly do giu lai mot
                            # ban sao sau khi object da nam an toan tren storage.
                            try:
                                os.remove(seg_path)
                            except OSError:
                                pass
                    elif name not in remote_sizes:
                        # Khong co tren dia VA khong co tren storage -> that su mat.
                        log.error(
                            "finalize.segment_missing", name=name, session_id=str(session_id)
                        )

                async with progress_lock:
                    bytes_done += seg_size
                    done_count += 1
                    index = done_count
                    now = time.monotonic()

                    if (
                        (index - last_written_done >= _PROGRESS_SEGMENT_STRIDE)
                        or (now - last_written_time >= _PROGRESS_MIN_INTERVAL_SECONDS)
                        or (index == total)
                    ):
                        await _update_progress(
                            session_id,
                            "uploading",
                            index,
                            total,
                            bytes_done,
                            total_bytes,
                        )
                        last_written_done = index
                        last_written_time = now

                    if index % 25 == 0 or index == total:
                        log.info(
                            "finalize.upload_progress",
                            session_id=str(session_id),
                            uploaded=index,
                            total=total,
                        )

            await asyncio.gather(*(_upload_segment(name) for name in segments))
            # The playlist goes LAST on purpose: its presence is what makes the
            # recording discoverable, so publishing it before every segment is
            # stored would expose a manifest with 404-ing segments.
            await _update_progress(
                session_id, "finalizing", total, total, total_bytes, total_bytes
            )
            await storage.upload_file(playlist, video_key, "application/vnd.apple.mpegurl")
            if thumb_ok:
                try:
                    await storage.upload_file(thumb, thumb_key, thumb_type)
                except Exception as exc:  # noqa: BLE001
                    # Lỗi upload thumbnail KHÔNG được làm hỏng cả bản ghi: video
                    # đã an toàn trên storage, chỉ là thiếu ảnh đại diện. Trước
                    # đây exception ở đây khiến finalize crash trước khi tạo row
                    # RecordingFile -> bản ghi không hiện trên /recordings.
                    log.warning(
                        "finalize.thumbnail_upload_failed",
                        err=str(exc),
                        session_id=str(session_id),
                    )
                    thumb_ok = False

            media_format = "hls"
            segment_count = len(segments)
            size_bytes = total_bytes
        else:
            # ---- Legacy mkv path: unchanged behaviour ----
            remux_timeout = float(getattr(settings, "ffmpeg_remux_timeout_seconds", 3600.0))
            final_mp4 = os.path.join(sdir, "final.mp4")
            if len(parts) == 1:
                part_file = os.path.join(sdir, parts[0])
                await _run(
                    ["ffmpeg", "-y", "-i", part_file, "-c", "copy", "-movflags", "+faststart", final_mp4],
                    timeout=remux_timeout,
                )
            else:
                concat_path = os.path.join(sdir, "parts.txt")
                await asyncio.to_thread(_write_concat_file, concat_path, parts, sdir)
                await _run(
                    ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat_path, "-c", "copy", "-movflags", "+faststart", final_mp4],
                    timeout=remux_timeout,
                )

            probe = await _ffprobe(
                final_mp4, timeout=float(getattr(settings, "ffprobe_timeout_seconds", 60.0))
            )
            duration = int(probe["duration"])
            seek = max(int(duration * 0.1), 0)
            thumb, thumb_key, thumb_type, thumb_ok = await _make_thumbnail(
                sdir, base, final_mp4, settings, seek=seek
            )

            video_key = f"{base}/final.mp4"
            await _update_progress(session_id, "finalizing", 0, 1, 0, os.path.getsize(final_mp4) if os.path.exists(final_mp4) else 0)
            upload = await storage.upload_file(final_mp4, video_key, "video/mp4")
            if thumb_ok:
                try:
                    await storage.upload_file(thumb, thumb_key, thumb_type)
                except Exception as exc:  # noqa: BLE001
                    # Lỗi upload thumbnail KHÔNG được làm hỏng cả bản ghi: video
                    # đã an toàn trên storage, chỉ là thiếu ảnh đại diện. Trước
                    # đây exception ở đây khiến finalize crash trước khi tạo row
                    # RecordingFile -> bản ghi không hiện trên /recordings.
                    log.warning(
                        "finalize.thumbnail_upload_failed",
                        err=str(exc),
                        session_id=str(session_id),
                    )
                    thumb_ok = False

            media_format = "mp4"
            segment_count = 0
            size_bytes = upload.size_bytes
            await _update_progress(session_id, "finalizing", 1, 1, size_bytes, size_bytes)

        async with session_scope() as session:
            session.add(
                RecordingFile(
                    session_id=session_id,
                    storage_key=video_key,
                    thumbnail_key=thumb_key if thumb_ok else None,
                    file_size_bytes=size_bytes,
                    duration_seconds=duration,
                    resolution=probe["resolution"],
                    video_codec=probe["video_codec"],
                    audio_codec=probe["audio_codec"],
                    format=media_format,
                    segment_count=segment_count,
                )
            )
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(
                    status="completed",
                    phase="done",
                    progress_done=segment_count if media_format == "hls" else 1,
                    progress_total=segment_count if media_format == "hls" else 1,
                    progress_bytes_done=size_bytes,
                    progress_bytes_total=size_bytes,
                    progress_updated_at=datetime.now(UTC),
                )
            )

        recordings_finished_total.labels(platform=platform_code, result="completed").inc()
        await dispatch_event(
            EventType.RECORDING_FINISHED.value,
            target_id,
            {"session_id": str(session_id), "storage_key": video_key, "duration_seconds": duration},
        )
        log.info(
            "finalize.completed",
            session_id=str(session_id),
            duration=duration,
            format=media_format,
            segments=segment_count,
        )

        # Only clean up scratch directory after successful upload & DB commit.
        # With a slow archive tier (Telegram) this line is the last safety net:
        # if any object is still not in state 'uploaded', keep the scratch copy
        # so a retry can finish the job instead of losing the footage.
        if await storage_upload_complete(storage, base):
            # to_thread: xoa hang nghin segment la IO dia dong loat, chay dong
            # bo tren event loop se chan toan bo vong lap khac cua worker.
            await asyncio.to_thread(shutil.rmtree, sdir, True)
        else:
            log.warning("finalize.scratch_retained", session_id=str(session_id), reason="archive_incomplete")
    except Exception as exc:  # noqa: BLE001
        # exc_info giu lai toan bo cause chain: truoc day chi co str(exc) nen
        # nguyen nhan goc cua dung mot loi can debug nhat he thong bi mat.
        log.error(
            "finalize.error",
            session_id=str(session_id),
            err=str(exc),
            attempt=attempt,
            exc_info=True,
        )
        max_attempts = int(getattr(settings, "finalize_max_attempts", 5))
        if attempt >= 1 and attempt < max_attempts:
            # Con duoc phep thu lai: nha lease (de lan thu sau vuot qua CAS)
            # va len lich dua lai vao hang doi sau delay. Footage van nguyen
            # tren scratch + nhung segment da upload khong bi gui lai.
            delay = float(getattr(settings, "finalize_retry_delay_seconds", 30.0))
            await _release_finalize_lease(session_id, str(exc))
            _schedule_finalize_retry(session_id, delay, attempt)
            recordings_finished_total.labels(
                platform=platform_code, result="retry_scheduled"
            ).inc()
        else:
            # Het so lan thu (hoac loi xay ra truoc khi claim): that bai vinh
            # vien. Webhook RECORDING_FAILED chi phat o day -- truoc day moi
            # lan exception deu phat, spam webhook khi dang thu lai.
            await _fail(session_id, str(exc))
            recordings_finished_total.labels(platform=platform_code, result="failed").inc()
            await dispatch_event(
                EventType.RECORDING_FAILED.value,
                target_id,
                {"session_id": str(session_id), "error": str(exc)},
            )
    finally:
        postprocess_duration_seconds.observe(time.monotonic() - started)


async def scratch_sweeper_loop() -> None:
    """Xoa thu muc scratch mo coi: phien da ket thuc nhung thu muc con sot.

    finalize_session() chi rmtree khi upload thanh cong tron ven. Moi nhanh
    khac -- phien that bai, ffmpeg khong ra byte nao, worker bi khoi dong lai
    giua chung -- deu de lai thu muc nam do vinh vien. Tren o dia nho cua VPS
    day la mot vet ro ri cham nhung khong bao gio tu lanh.
    """
    settings = get_settings()
    root = settings.recorder_local_scratch_dir
    max_age = settings.scratch_max_age_hours * 3600
    while True:
        await asyncio.sleep(settings.scratch_sweep_interval_seconds)
        try:
            names = await asyncio.to_thread(os.listdir, root)
        except OSError:
            continue
        candidates: list[tuple[str, UUID]] = []
        for name in names:
            path = os.path.join(root, name)
            if not os.path.isdir(path):
                continue
            try:
                session_uuid = UUID(name)
            except ValueError:
                continue
            try:
                age = time.time() - os.path.getmtime(path)
            except OSError:
                continue
            if age < max_age:
                continue
            candidates.append((path, session_uuid))
        if not candidates:
            continue
        removed = 0
        for path, session_uuid in candidates:
            try:
                async with session_scope() as session:
                    row = await session.get(RecordingSession, session_uuid)
                    status = row.status if row is not None else None
            except Exception as exc:  # noqa: BLE001
                log.warning("scratch_sweep.db_error", err=str(exc))
                continue
            # Chi xoa khi phien da ket thuc han (hoac ban ghi khong con ton
            # tai). Mot phien dang ghi thi thu muc phai duoc giu nguyen.
            #
            # Rieng phien "failed": scratch la ban sao CUOI CUNG cua footage
            # (co the da co mot phan segment tren storage ma finalize khong
            # hoan tat). Truoc day no bi xoa sau scratch_max_age_hours mac
            # dinh (6h) -- dung luc can cuu du lieu thu cong thi mat sach.
            # Cho phep lau hon dai de co cua so canh bao/cuu hoat.
            if status == "failed":
                if age < settings.scratch_failed_max_age_hours * 3600:
                    continue
            elif status not in (None, "completed"):
                continue
            try:
                await asyncio.to_thread(shutil.rmtree, path, True)
                removed += 1
            except Exception as exc:  # noqa: BLE001
                log.warning("scratch_sweep.rmtree_failed", path=path, err=str(exc))
        if removed:
            log.info("scratch_sweep.done", removed=removed)


DELETE_PROGRESS_MIN_DELTA = 5
DELETE_PROGRESS_MIN_INTERVAL = 2.0
SQLITE_BACKUP_INTERVAL_SECONDS = 6 * 3600


async def delete_recording_objects(recording_id: UUID | str) -> None:
    rec_uuid = UUID(str(recording_id)) if isinstance(recording_id, str) else recording_id
    try:
        # Step 1: Read recording row & build target objects list in short DB session
        async with session_scope() as session:
            row = (
                await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
            ).scalar_one_or_none()
            if row is None:
                log.info("delete_recording.not_found", recording_id=str(rec_uuid))
                return
            if row.state == "deleted":
                log.info("delete_recording.already_deleted", recording_id=str(rec_uuid))
                return

            storage_key = row.storage_key
            thumbnail_key = row.thumbnail_key
            rec_format = row.format

            prefix = storage_key.rsplit("/", 1)[0] if rec_format == "hls" and "/" in storage_key else None
            tg_objects: list[tuple[UUID, str]] = []
            if prefix and rec_format == "hls":
                stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                    TelegramObject.storage_key.like(f"{prefix}/%"),
                    TelegramObject.state != "deleted",
                )
                res_tg = await session.execute(stmt_tg)
                tg_objects = list(res_tg.all())
                if thumbnail_key and not any(k == thumbnail_key for _, k in tg_objects):
                    stmt_thumb = select(TelegramObject.id, TelegramObject.storage_key).where(
                        TelegramObject.storage_key == thumbnail_key,
                        TelegramObject.state != "deleted",
                    )
                    res_thumb = await session.execute(stmt_thumb)
                    tg_objects.extend(list(res_thumb.all()))
            else:
                stmt_tg = select(TelegramObject.id, TelegramObject.storage_key).where(
                    TelegramObject.storage_key.in_([k for k in (storage_key, thumbnail_key) if k]),
                    TelegramObject.state != "deleted",
                )
                res_tg = await session.execute(stmt_tg)
                tg_objects = list(res_tg.all())

            target_ids: list[UUID] = [row[0] for row in tg_objects]
            if target_ids:
                total_objects = len(target_ids)
            else:
                keys_to_delete = [k for k in (storage_key, thumbnail_key) if k]
                total_objects = len(keys_to_delete) if keys_to_delete else 1

            row.delete_progress_total = total_objects
            row.delete_progress_done = 0
            row.delete_error = None
            session.add(row)

        # Step 2: Delete objects without holding DB session
        settings = get_settings()
        storage = get_storage(settings)

        done_count = 0
        failed_count = 0
        last_written_done = 0
        first_error: str | None = None

        if rec_format == "hls":
            delete_task = asyncio.create_task(storage.delete(storage_key))
            try:
                if target_ids:
                    while not delete_task.done():
                        done_set, _ = await asyncio.wait({delete_task}, timeout=DELETE_PROGRESS_MIN_INTERVAL)
                        if done_set:
                            break
                        # Xoa hang nghin object qua Telegram co the vuot qua
                        # nguong stale cua key queue: bao cao hoat dong moi vong.
                        finalize_queue.touch("delete_recording", str(rec_uuid))
                        async with session_scope() as session:
                            done_count = 0
                            chunk_size = 500
                            for i in range(0, len(target_ids), chunk_size):
                                chunk = target_ids[i : i + chunk_size]
                                stmt_cnt = select(func.count(TelegramObject.id)).where(
                                    TelegramObject.id.in_(chunk),
                                    TelegramObject.state == "deleted"
                                )
                                done_count += (await session.execute(stmt_cnt)).scalar() or 0

                        if done_count - last_written_done >= DELETE_PROGRESS_MIN_DELTA:
                            async with session_scope() as session:
                                r = (await session.execute(
                                    select(RecordingFile).where(RecordingFile.id == rec_uuid)
                                )).scalar_one_or_none()
                                if r:
                                    r.delete_progress_done = done_count
                                    session.add(r)
                            last_written_done = done_count
            except Exception as exc:  # noqa: BLE001
                if first_error is None:
                    first_error = str(exc)

            try:
                await delete_task
            except Exception as exc:  # noqa: BLE001
                if first_error is None:
                    first_error = str(exc)

            async with session_scope() as session:
                if target_ids:
                    res_objs = []
                    chunk_size = 500
                    for i in range(0, len(target_ids), chunk_size):
                        chunk = target_ids[i : i + chunk_size]
                        stmt_objs = select(TelegramObject).where(TelegramObject.id.in_(chunk))
                        res_chunk = (await session.execute(stmt_objs)).scalars().all()
                        res_objs.extend(res_chunk)

                    failed_count = 0
                    done_count = 0
                    for o in res_objs:
                        if o.state != "deleted":
                            failed_count += 1
                            if first_error is None and o.last_error:
                                first_error = o.last_error
                        else:
                            done_count += 1
                else:
                    done_count = total_objects
        else:
            keys_to_delete = [k for k in (storage_key, thumbnail_key) if k]
            if keys_to_delete:
                try:
                    await storage.delete(*keys_to_delete)
                except Exception as exc:  # noqa: BLE001
                    if first_error is None:
                        first_error = str(exc)

                async with session_scope() as session:
                    stmt_objs = select(TelegramObject).where(TelegramObject.storage_key.in_(keys_to_delete))
                    res_objs = (await session.execute(stmt_objs)).scalars().all()

                    failed_count = 0
                    done_count = 0
                    for o in res_objs:
                        if o.state != "deleted":
                            failed_count += 1
                            if first_error is None and o.last_error:
                                first_error = o.last_error
                        else:
                            done_count += 1

                    found_keys = {o.storage_key for o in res_objs}
                    for k in keys_to_delete:
                        if k not in found_keys:
                            done_count += 1
            else:
                done_count = total_objects

        # Step 3: Finalize recording state in short DB session
        async with session_scope() as session:
            r = (
                await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
            ).scalar_one_or_none()
            if r:
                if failed_count > 0 or first_error is not None:
                    err_base = first_error or "Deletion failed for some objects"
                    full_err = f"{err_base} ({failed_count}/{total_objects} object thất bại)"
                    r.state = "active"
                    r.delete_error = full_err[:300]
                    r.delete_progress_done = done_count
                    session.add(r)
                    log.warning(
                        "delete_recording.partial_failure",
                        recording_id=str(rec_uuid),
                        error=r.delete_error,
                    )
                else:
                    r.state = "deleted"
                    r.delete_progress_done = r.delete_progress_total
                    r.delete_error = None
                    r.deleted_at = datetime.now(UTC)
                    session.add(r)
                    log.info("delete_recording.complete", recording_id=str(rec_uuid))

    except Exception as exc:  # noqa: BLE001
        log.error("delete_recording.failed", recording_id=str(rec_uuid), err=str(exc))
        try:
            async with session_scope() as session:
                r = (
                    await session.execute(select(RecordingFile).where(RecordingFile.id == rec_uuid))
                ).scalar_one_or_none()
                if r:
                    r.state = "active"
                    r.delete_error = str(exc)[:300]
                    session.add(r)
        except Exception:  # noqa: BLE001
            pass


async def retention_cleanup() -> None:
    settings = get_settings()
    cutoff = datetime.now(UTC) - timedelta(days=settings.retention_days)

    # Session 1: Read expired active recording IDs
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(RecordingFile.id).where(
                    RecordingFile.created_at < cutoff,
                    RecordingFile.state == "active",
                )
            )
        ).scalars().all()
        expired_ids = list(rows)

    if not expired_ids:
        log.info("retention.cleanup", queued=0, total_expired=0, retention_days=settings.retention_days)
        return

    # Session 2: Update state to deleting for all candidates
    async with session_scope() as session:
        stmt = select(RecordingFile).where(RecordingFile.id.in_(expired_ids))
        res = await session.execute(stmt)
        for f in res.scalars().all():
            f.state = "deleting"
            f.delete_progress_done = 0
            f.delete_error = None
            session.add(f)

    # Enqueue outside DB session
    queued_ids: list[UUID] = []
    failed_ids: list[UUID] = []
    for rec_id in expired_ids:
        pushed = await finalize_queue.put_unique("delete_recording", str(rec_id))
        if pushed:
            queued_ids.append(rec_id)
        else:
            failed_ids.append(rec_id)

    # Session 3: Revert failed ones back to active in a short session
    if failed_ids:
        async with session_scope() as session:
            stmt = select(RecordingFile).where(RecordingFile.id.in_(failed_ids))
            res = await session.execute(stmt)
            for f in res.scalars().all():
                f.state = "active"
                session.add(f)

    log.info("retention.cleanup", queued=len(queued_ids), total_expired=len(expired_ids), retention_days=settings.retention_days)




async def postprocess_loop(queue: asyncio.Queue[tuple[str, str] | str] | None = None) -> None:
    if queue is None:
        queue = finalize_queue
    settings = get_settings()
    async def worker() -> None:
        while True:
            job = await queue.get()
            if isinstance(job, tuple) and len(job) == 2:
                kind, item_id = str(job[0]), str(job[1])
            else:
                kind, item_id = "finalize", str(job)

            try:
                if kind == "finalize":
                    await finalize_session(item_id)
                elif kind == "delete_recording":
                    await delete_recording_objects(item_id)
                else:
                    log.warning("postprocess.unknown_job_kind", kind=kind, item_id=item_id)
            except Exception as exc:  # noqa: BLE001
                log.error("postprocess.worker_error", kind=kind, item_id=item_id, err=str(exc))
            finally:
                if hasattr(queue, "ack"):
                    queue.ack(kind, item_id)
                queue.task_done()

    log.info("postprocess.loop_start")
    await asyncio.gather(*(worker() for _ in range(max(1, settings.postprocess_concurrency))))



async def retention_loop() -> None:
    log.info("retention.loop_start")
    while True:
        try:
            await retention_cleanup()
        except Exception as exc:  # noqa: BLE001
            log.error("retention.error", err=str(exc))
        await asyncio.sleep(3600)


# Nhip mac dinh; co the ghi de bang DELETE_SWEEP_INTERVAL_SECONDS trong .env.
# 5.0 giay cu = 17.280 lan danh thuc/ngay va ~35.000 query/ngay (orphan_sweep co
# 3 JOIN) cho mot su kien xay ra vai lan moi tuan. API van day thang vao hang doi
# nen thao tac xoa VAN tuc thi; sweeper chi con la co che tu chua lanh.
DELETE_SWEEP_INTERVAL_SECONDS = 60.0


async def delete_sweep_once() -> int:
    """Requeue rows another process marked as deleting.

    finalize_queue is process-local (apps/worker/queue.py), so a delete
    enqueued by the API container has no consumer there. The DB row state is
    the real source of truth: this sweeper turns it into a job inside the
    worker process. It also self-heals rows left in deleting by a crash or
    restart. Rows carrying delete_error are skipped so a permanently failing
    object cannot hot-loop; a fresh user-triggered delete clears that column
    and makes the row eligible again.
    """
    async with session_scope() as session:
        res = await session.execute(
            select(RecordingFile.id).where(
                RecordingFile.state == "deleting",
                RecordingFile.delete_error.is_(None),
            )
        )
        ids = [str(row[0]) for row in res.all()]
    # Enqueue outside the DB session: the pool holds a single connection and
    # put_unique never touches the database.
    queued = 0
    for rec_id in ids:
        if await finalize_queue.put_unique("delete_recording", rec_id):
            queued += 1
    if queued:
        log.info("delete_sweeper.requeued", count=queued)
    return queued


async def orphan_sweep_once() -> int:
    """Mark recordings whose target nobody watches any more.

    ``DELETE /targets/{id}`` already marks the target's recordings, but it cannot
    see the future: a target deleted while a recording is still running gets that
    recording's row created *later*, when the recorder finalizes. Without this
    sweep those segments would stay in the Telegram chat forever, invisible in the
    UI. It also heals anything an API crash left half-done.

    An archived target with no watcher is the marker: that state is only ever set
    by a delete that removed the last watcher.
    """
    async with session_scope() as session:
        watched = exists().where(UserTarget.target_id == Target.id)
        ids = (
            await session.execute(
                select(RecordingFile.id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .join(Target, Target.id == RecordingSession.target_id)
                .where(
                    Target.status == "archived",
                    ~watched,
                    RecordingFile.state.notin_(["deleted", "deleting"]),
                )
            )
        ).scalars().all()
        if not ids:
            return 0
        await session.execute(
            update(RecordingFile)
            .where(RecordingFile.id.in_(ids))
            .values(state="deleting", delete_progress_done=0, delete_error=None)
        )
        await session.commit()
    log.info("orphan_sweeper.marked", count=len(ids))
    return len(ids)


async def delete_sweeper_loop() -> None:
    settings = get_settings()
    interval = float(
        getattr(settings, "delete_sweep_interval_seconds", DELETE_SWEEP_INTERVAL_SECONDS)
    )
    # orphan_sweep chi bat truong hop target bi xoa GIUA luc dang ghi -- hiem,
    # nen no chay o nhip rieng, thua hon nhieu, thay vi bam theo delete_sweep.
    orphan_interval = float(getattr(settings, "orphan_sweep_interval_seconds", 600.0))
    log.info("delete_sweeper.loop_start", interval=interval, orphan_interval=orphan_interval)
    last_orphan = 0.0
    while True:
        try:
            now = time.monotonic()
            if now - last_orphan >= orphan_interval:
                last_orphan = now
                await orphan_sweep_once()
            await delete_sweep_once()
        except Exception as exc:  # noqa: BLE001
            log.error("delete_sweeper.error", err=str(exc))
        await asyncio.sleep(interval)


async def sqlite_maintenance_loop() -> None:
    """Checkpoint + ANALYZE dinh ky cho SQLite.

    Voi journal_mode=WAL, mot reader song lau (stream SSE giu ket noi mo hang
    gio) co the chan auto-checkpoint, khien -wal phinh len vo han: moi lan doc
    sau do phai duyet them WAL, va do chinh la mot phan cua 2,95 GB block-read
    dang thay. wal_checkpoint(TRUNCATE) ep gop WAL ve lai file chinh.
    """
    settings = get_settings()
    interval = int(getattr(settings, "sqlite_maintenance_interval_seconds", 21600))
    db_path = _sqlite_path_from_url(settings.database_url)
    if not db_path:
        return
    log.info("sqlite_maintenance.loop_start", interval=interval)

    def _maintain(path: str) -> None:
        conn = sqlite3.connect(path, timeout=15)
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            conn.execute("PRAGMA optimize")
        finally:
            conn.close()

    while True:
        await asyncio.sleep(interval)
        try:
            await asyncio.to_thread(_maintain, db_path)
            log.info("sqlite_maintenance.done")
        except Exception as exc:  # noqa: BLE001
            log.warning("sqlite_maintenance.failed", err=str(exc))



def _sqlite_path_from_url(url: str) -> str | None:
    if not (url.startswith("sqlite:") or url.startswith("sqlite+aiosqlite:")):
        return None
    if ":memory:" in url:
        return None

    prefix_async = "sqlite+aiosqlite://"
    prefix_sync = "sqlite://"
    if url.startswith(prefix_async):
        path = url[len(prefix_async):]
    elif url.startswith(prefix_sync):
        path = url[len(prefix_sync):]
    else:
        return None

    if path.startswith("/"):
        path = path[1:]
    return path


def _vacuum_into_sync(db_path: str, out_path: str) -> None:
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(f"VACUUM INTO '{out_path.replace(chr(39), chr(39) * 2)}'")
    finally:
        conn.close()


async def _run_one_backup(settings: object, db_path: str) -> None:
    fd, tmp_path = tempfile.mkstemp(suffix="-backup.db")
    os.close(fd)
    if os.path.exists(tmp_path):
        os.remove(tmp_path)

    if not os.path.isfile(db_path):
        log.error("backup.db_missing", path=db_path)
        return

    try:
        # 1. VACUUM INTO via pure sqlite3
        await asyncio.to_thread(_vacuum_into_sync, db_path, tmp_path)

        if not os.path.isfile(tmp_path):
            log.error("backup.failed", error="Vacuum completed but file not found")
            return

        size = os.path.getsize(tmp_path)
        if size > 18 * 1024 * 1024:
            log.warning("backup.too_large", size_bytes=size)
            return

        # 2. Upload
        storage = get_storage(settings)
        dt_str = datetime.now(UTC).strftime("%Y%m%d-%H%M")
        backup_key = f"backups/streamkeeper-{dt_str}.db"

        await storage.upload_file(tmp_path, backup_key, "application/octet-stream")
        log.info("backup.success", key=backup_key, size_bytes=size)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass


async def sqlite_backup_loop() -> None:
    settings = get_settings()
    db_url = settings.database_url or ""
    db_path = _sqlite_path_from_url(db_url)
    if not db_path or settings.storage_backend != "telegram":
        log.info("backup.skipped", db_url=db_url, backend=settings.storage_backend)
        return

    while True:
        try:
            await _run_one_backup(settings, db_path)
        except Exception as exc:  # noqa: BLE001
            log.error("backup.loop_error", err=str(exc))
        await asyncio.sleep(SQLITE_BACKUP_INTERVAL_SECONDS)


async def storage_upload_complete(storage: object, base: str) -> bool:
    if not getattr(storage, "supports_local_path", True) and hasattr(storage, "client"):
        async with session_scope() as session:
            stmt_total = select(func.count(TelegramObject.id)).where(
                TelegramObject.storage_key.like(f"{base}/%")
            )
            res_total = await session.execute(stmt_total)
            total_count = res_total.scalar() or 0
            if total_count == 0:
                return False

            stmt = select(func.count(TelegramObject.id)).where(
                TelegramObject.storage_key.like(f"{base}/%"),
                TelegramObject.state != "uploaded",
                TelegramObject.state != "deleted",
            )
            res = await session.execute(stmt)
            count = res.scalar() or 0
            return count == 0
    return True


async def telegram_reconcile_loop() -> None:
    settings = get_settings()
    if settings.storage_backend != "telegram":
        # Must not return: _supervised_loop restarts a cleanly-returning task
        # immediately and with no delay, which turns "nothing to do" into a
        # 100%-CPU spin on a one-core box. Park the task instead.
        log.info("telegram.reconcile.disabled", backend=settings.storage_backend)
        while True:
            await asyncio.sleep(3600)

    while True:
        try:
            # Reconcile finalize_session
            cutoff = datetime.now(UTC) - timedelta(seconds=settings.recorder_orphan_stale_seconds)
            async with session_scope() as session:
                stmt_ses = (
                    select(
                        RecordingSession.id,
                        Platform.code,
                        Target.external_username
                    )
                    .join(Target, Target.id == RecordingSession.target_id)
                    .join(Platform, Platform.id == Target.platform_id)
                    .outerjoin(RecordingFile, RecordingFile.session_id == RecordingSession.id)
                    .where(
                        RecordingFile.id.is_(None),
                        or_(
                            RecordingSession.status == "finalizing",
                            and_(
                                RecordingSession.status.in_(["claimed", "recording"]),
                                or_(
                                    RecordingSession.heartbeat_at.is_(None),
                                    RecordingSession.heartbeat_at < cutoff
                                )
                            )
                        )
                    )
                )
                res_ses = await session.execute(stmt_ses)
                candidate_sessions = [(row[0], row[1], row[2]) for row in res_ses.all()]

            requeue_ids = []
            storage = get_storage(settings)
            for sid, platform_code, username in candidate_sessions:
                base = f"{platform_code}/{username}/{sid}"
                if await storage_upload_complete(storage, base):
                    requeue_ids.append(sid)

            if requeue_ids:
                from apps.worker.queue import finalize_queue
                enqueued_count = 0
                for sid in requeue_ids:
                    pushed = await finalize_queue.put_unique("finalize", str(sid))
                    if pushed:
                        enqueued_count += 1
                        log.info("reconcile.requeued_finalize", session_id=str(sid))
                if enqueued_count > 0:
                    log.info("reconcile.requeued_finalize_summary", count=enqueued_count)

            storage = get_storage(settings)

            async with session_scope() as session:
                stmt = select(TelegramObject).where(
                    TelegramObject.state.in_(["pending", "uploading", "failed"]),
                    TelegramObject.attempts < 10,
                )
                res = await session.execute(stmt)
                failed_objects = res.scalars().all()

            for obj in failed_objects:
                key_parts = obj.storage_key.split("/")
                if len(key_parts) < 4:
                    continue
                session_id = key_parts[2]
                filename = key_parts[3]
                scratch_dir = os.path.join(settings.recorder_local_scratch_dir, session_id)
                scratch_path = os.path.join(scratch_dir, filename)

                if os.path.isfile(scratch_path):
                    log.info("telegram.reconcile.retry_upload", key=obj.storage_key, path=scratch_path)
                    try:
                        await storage.upload_file(scratch_path, obj.storage_key, obj.content_type)
                    except Exception as e:
                        log.error("telegram.reconcile.upload_failed", key=obj.storage_key, error=str(e))
                else:
                    log.warning("telegram.reconcile.scratch_lost", key=obj.storage_key)
                    async with session_scope() as session:
                        stmt_update = select(TelegramObject).where(TelegramObject.id == obj.id)
                        res_update = await session.execute(stmt_update)
                        db_obj = res_update.scalar_one_or_none()
                        if db_obj:
                            db_obj.state = "failed"
                            db_obj.last_error = "Scratch file lost"
                            session.add(db_obj)
        except Exception as exc:
            log.error("telegram.reconcile.error", err=str(exc))

        await asyncio.sleep(15 * 60)

"""In-process post-processing jobs: finalize (concat/remux/thumbnail/probe/upload/notify)
and a scheduled retention cleanup. These are short, bounded, retryable units of work.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update

from apps.postprocess_worker.notify import dispatch_event
from packages.core.domain import EventType
from packages.core.logging import get_logger
from packages.core.metrics import postprocess_duration_seconds, recordings_finished_total
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession, Target
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("postprocess")


def _write_concat_file(path: str, parts: list[str], session_dir: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.writelines(f"file '{os.path.join(session_dir, name)}'\n" for name in parts)


async def _run(cmd: list[str]) -> None:
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE
    )
    _, stderr = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed ({proc.returncode}): {stderr.decode()[:400]}")


async def _ffprobe(path: str) -> dict:
    cmd = [
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    out, _ = await proc.communicate()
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


async def _fail(session_id, message: str) -> None:
    async with session_scope() as session:
        await session.execute(
            update(RecordingSession)
            .where(RecordingSession.id == session_id)
            .values(status="failed", error_message=message[:500])
        )


async def finalize_session(session_id: str) -> None:
    settings = get_settings()
    started = time.monotonic()
    sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
    platform_code = "unknown"
    target_id = None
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

        parts = (
            sorted(f for f in os.listdir(sdir) if f.endswith(".mkv") and f.startswith("part_"))
            if os.path.isdir(sdir)
            else []
        )
        if not parts:
            await _fail(session_id, "no segments to finalize")
            recordings_finished_total.labels(platform=platform_code, result="failed").inc()
            return

        final_mp4 = os.path.join(sdir, "final.mp4")
        if len(parts) == 1:
            part_file = os.path.join(sdir, parts[0])
            await _run(["ffmpeg", "-y", "-i", part_file, "-c", "copy", "-movflags", "+faststart", final_mp4])
        else:
            concat_path = os.path.join(sdir, "parts.txt")
            await asyncio.to_thread(_write_concat_file, concat_path, parts, sdir)
            await _run(["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat_path, "-c", "copy", "-movflags", "+faststart", final_mp4])

        probe = await _ffprobe(final_mp4)
        duration = int(probe["duration"])
        thumb = os.path.join(sdir, "thumb.jpg")
        seek = max(int(duration * 0.1), 0)
        try:
            await _run(["ffmpeg", "-y", "-ss", str(seek), "-i", final_mp4, "-frames:v", "1", thumb])
        except Exception as exc:  # noqa: BLE001
            log.warning("thumbnail.failed", err=str(exc))
        thumb_ok = os.path.exists(thumb)

        storage = get_storage(settings)
        await storage.ensure_bucket()
        base = f"{platform_code}/{username}/{session_id}"
        video_key = f"{base}/final.mp4"
        thumb_key = f"{base}/thumb.jpg"
        upload = await storage.upload_file(final_mp4, video_key, "video/mp4")
        if thumb_ok:
            await storage.upload_file(thumb, thumb_key, "image/jpeg")

        async with session_scope() as session:
            session.add(
                RecordingFile(
                    session_id=session_id,
                    storage_key=video_key,
                    thumbnail_key=thumb_key if thumb_ok else None,
                    file_size_bytes=upload.size_bytes,
                    duration_seconds=duration,
                    resolution=probe["resolution"],
                    video_codec=probe["video_codec"],
                    audio_codec=probe["audio_codec"],
                    format="mp4",
                )
            )
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(status="completed")
            )

        recordings_finished_total.labels(platform=platform_code, result="completed").inc()
        await dispatch_event(
            EventType.RECORDING_FINISHED.value,
            target_id,
            {"session_id": str(session_id), "storage_key": video_key, "duration_seconds": duration},
        )
        log.info("finalize.completed", session_id=str(session_id), duration=duration)

        # Only clean up scratch directory after successful upload & DB commit
        shutil.rmtree(sdir, ignore_errors=True)
    except Exception as exc:  # noqa: BLE001
        log.error("finalize.error", session_id=str(session_id), err=str(exc))
        await _fail(session_id, str(exc))
        recordings_finished_total.labels(platform=platform_code, result="failed").inc()
        await dispatch_event(
            EventType.RECORDING_FAILED.value,
            target_id,
            {"session_id": str(session_id), "error": str(exc)},
        )
    finally:
        postprocess_duration_seconds.observe(time.monotonic() - started)


async def retention_cleanup() -> None:
    settings = get_settings()
    cutoff = datetime.now(UTC) - timedelta(days=settings.retention_days)
    storage = get_storage(settings)
    async with session_scope() as session:
        rows = (
            await session.execute(select(RecordingFile).where(RecordingFile.created_at < cutoff))
        ).scalars().all()
        for f in rows:
            await storage.delete(f.storage_key, f.thumbnail_key or "")
            await session.delete(f)
    log.info("retention.cleanup", removed=len(rows), retention_days=settings.retention_days)


async def postprocess_loop(queue: asyncio.Queue[str] | None = None) -> None:
    if queue is None:
        from apps.worker.queue import finalize_queue
        queue = finalize_queue
    settings = get_settings()
    async def worker() -> None:
        while True:
            session_id = await queue.get()
            try:
                await finalize_session(session_id)
            except Exception as exc:  # noqa: BLE001
                log.error("postprocess.worker_error", session_id=str(session_id), err=str(exc))
            finally:
                if hasattr(queue, "ack"):
                    queue.ack(session_id)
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

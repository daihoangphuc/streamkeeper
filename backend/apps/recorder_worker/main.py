"""Recorder worker: claims pending sessions via SELECT ... FOR UPDATE SKIP LOCKED,
supervises FFmpeg, heartbeats, continues segments on URL expiry, and recovers
orphans on boot. This is intentionally NOT an ARQ/Celery task (spec section 6).
"""
from __future__ import annotations

import asyncio
import os
import random
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import urlsplit

from sqlalchemy import select, text, update

from apps.recorder_worker import supervisor
from packages.adapters.base import ResolvedTarget
from packages.adapters.registry import AdapterRegistry
from packages.core.logging import bind_session, clear_context, configure_logging, get_logger
from packages.core.metrics import (
    active_recordings,
    orphans_recovered_total,
    recordings_started_total,
)
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingSession, Target
from packages.db.session import session_scope

WORKER_ID = os.environ.get("WORKER_ID") or f"recorder-{uuid.uuid4().hex[:8]}"
log = get_logger("recorder")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _pick_proxy(settings) -> str | None:
    """Pick one proxy from the configured comma-separated pool (if any). The
    recorder shells out to ffmpeg, so it must apply the proxy itself -- the
    httpx client proxy only covers live-detection, not the actual stream pull.
    """
    pool = [
        p.strip()
        for p in (settings.tiktok_proxy_pool_url or "").split(",")
        if p.strip()
    ]
    return random.choice(pool) if pool else None


async def build_registry() -> AdapterRegistry:
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(Platform.code, Platform.adapter_class).where(Platform.is_enabled.is_(True))
            )
        ).all()
    return AdapterRegistry.from_rows([(r[0], r[1]) for r in rows])


async def claim_session(session) -> uuid.UUID | None:
    row = (
        await session.execute(
            text(
                "SELECT id FROM recording_sessions WHERE status = 'pending' "
                "ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1"
            )
        )
    ).first()
    if row is None:
        return None
    session_id = row[0]
    await session.execute(
        text(
            "UPDATE recording_sessions SET status='claimed', worker_id=:wid, "
            "heartbeat_at=now(), started_at=COALESCE(started_at, now()) WHERE id=:sid"
        ),
        {"wid": WORKER_ID, "sid": str(session_id)},
    )
    return session_id


async def _set_status(session_id, status: str, ended: bool = False) -> None:
    async with session_scope() as session:
        values = {"status": status, "heartbeat_at": _now()}
        if ended:
            values["ended_at"] = _now()
        await session.execute(
            update(RecordingSession).where(RecordingSession.id == session_id).values(**values)
        )


async def _fail_session(session_id, message: str) -> None:
    async with session_scope() as session:
        await session.execute(
            update(RecordingSession)
            .where(RecordingSession.id == session_id)
            .values(status="failed", error_message=message[:500], ended_at=_now())
        )


async def _heartbeat_loop(session_id, interval: int) -> None:
    while True:
        await asyncio.sleep(interval)
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(heartbeat_at=_now())
            )


async def _enqueue_finalize(settings, session_id) -> None:
    from apps.worker.queue import finalize_queue
    await finalize_queue.put(str(session_id))


async def _supervise_segment(proc, adapter, resolved, stop_check=None) -> tuple[bool, bool]:
    """Wait for ffmpeg to exit, polling ~every 5s for a manual stop request.

    Returns ``(still_live, stopped)``. When ``stopped`` is True the caller must
    not start another segment: the partial segment already written to disk is
    finalized as-is (footage from stream start up to the moment Stop was hit).
    """
    while True:
        try:
            await asyncio.wait_for(proc.wait(), timeout=5)
            break
        except asyncio.TimeoutError:
            if stop_check is not None and await stop_check():
                log.info("session.stop_requested")
                await supervisor.terminate(proc)
                return False, True
            continue
    if stop_check is not None and await stop_check():
        return False, True
    try:
        status = await adapter.check_live(resolved)
        return status.is_live, False
    except Exception:  # noqa: BLE001
        return False, False


async def run_session(registry, settings, session_id) -> None:
    bind_session(str(session_id))
    active_recordings.inc()
    platform_code = "unknown"
    try:
        async with session_scope() as session:
            rec = await session.get(RecordingSession, session_id)
            target = await session.get(Target, rec.target_id)
            platform_code = target.platform.code
            quality_pref = target.quality_pref
            resolved = ResolvedTarget(
                platform_code=platform_code,
                external_username=target.external_username,
                external_user_id=target.external_user_id,
                room_id=rec.room_external_id or (target.metadata_json or {}).get("room_id"),
            )
        adapter = registry.get(platform_code)
        if adapter is None:
            await _fail_session(session_id, f"no adapter for {platform_code}")
            return
        recordings_started_total.labels(platform=platform_code).inc()
        log.info(
            "session.claimed",
            platform=platform_code,
            room_id=resolved.room_id,
            username=resolved.external_username,
            quality=quality_pref,
        )
        sdir = supervisor.session_dir(settings.recorder_local_scratch_dir, session_id)
        proxy = _pick_proxy(settings)
        if proxy:
            log.info("recorder.proxy_enabled", host=urlsplit(proxy).netloc or "?")
        log.info("session.dir_ready", session_id=str(session_id))
        await _set_status(session_id, "recording")
        log.info("session.recording", session_id=str(session_id))
        last_stop_check = 0.0
        cached_stop = False

        async def stop_check() -> bool:
            nonlocal last_stop_check, cached_stop
            now = time.monotonic()
            if now - last_stop_check < 3.0:
                return cached_stop
            last_stop_check = now
            try:
                async with session_scope() as session:
                    rec = await session.get(RecordingSession, session_id)
                    cached_stop = bool(rec and rec.stop_requested)
                    return cached_stop
            except Exception:  # noqa: BLE001
                return cached_stop

        heartbeat = asyncio.create_task(
            _heartbeat_loop(session_id, settings.recorder_heartbeat_interval_seconds)
        )
        part = 0
        written = 0
        stopped = False
        try:
            while True:
                if await stop_check():
                    stopped = True
                    break
                log.info("renditions.fetch", room_id=resolved.room_id)
                try:
                    renditions = await asyncio.wait_for(
                        adapter.get_stream_renditions(resolved), timeout=45
                    )
                except asyncio.TimeoutError:
                    log.error("renditions.fetch_timeout", room_id=resolved.room_id)
                    break
                log.info(
                    "renditions.ok", room_id=resolved.room_id, count=len(renditions)
                )
                log.info(
                    "renditions.inventory",
                    room_id=resolved.room_id,
                    available=[
                        f"{r.quality}:{getattr(r, 'protocol', '?')}"
                        for r in renditions
                    ],
                )
                rendition = supervisor.select_rendition(renditions, quality_pref)
                if rendition is None:
                    log.warning(
                        "rendition.none",
                        room_id=resolved.room_id,
                        count=len(renditions),
                    )
                    break
                log.info(
                    "renditions.selected",
                    quality=rendition.quality,
                    protocol=getattr(rendition, "protocol", None),
                    host=urlsplit(rendition.url).netloc or None,
                )
                if not await supervisor.verify_stream_flowing(
                    rendition.url, rendition.headers, proxy=proxy
                ):
                    status = await adapter.check_live(resolved)
                    if not status.is_live:
                        break
                    await asyncio.sleep(2)
                    continue
                log.info("verify.ok", host=urlsplit(rendition.url).netloc or None)
                out_path = os.path.join(sdir, f"part_{part:03d}.mkv")
                proc = await supervisor.start_ffmpeg(
                    rendition.url, out_path, rendition.headers, proxy=proxy
                )
                log.info("ffmpeg.spawn", out_path=out_path, pid=getattr(proc, "pid", None))
                still_live, stopped = await _supervise_segment(
                    proc, adapter, resolved, stop_check
                )
                seg_bytes = os.path.getsize(out_path) if os.path.exists(out_path) else 0
                if seg_bytes > 0:
                    written += 1
                    log.info(
                        "segment.captured",
                        part=part,
                        bytes=seg_bytes,
                        session_id=str(session_id),
                    )
                else:
                    # ffmpeg produced a 0-byte file -- surface *why* by tailing the
                    # per-segment stderr log (e.g. TikTok CDN "End of file" on .ts).
                    log.warning(
                        "segment.empty",
                        part=part,
                        ffmpeg_log=supervisor.tail_file(f"{out_path}.log"),
                        session_id=str(session_id),
                    )
                part += 1
                if stopped or not still_live:
                    break
        finally:
            heartbeat.cancel()
            try:
                await heartbeat
            except asyncio.CancelledError:
                pass
        if stopped:
            log.info("session.stopped", session_id=str(session_id), parts=written)
        if written == 0:
            if stopped:
                await _fail_session(
                    session_id, "stopped by user before any data was captured"
                )
                return
            # Never captured a single segment -- almost always TikTok returned a
            # live room with no playable pull URLs (datacenter IP / cookie gating).
            # Fail loudly with an actionable message instead of finalizing nothing.
            log.warning("recorder.no_segments", session_id=str(session_id))
            await _fail_session(
                session_id,
                "no stream captured: TikTok returned a live room but no playable "
                "pull URLs (likely datacenter-IP/region/cookie gating -- set "
                "TIKTOK_COOKIE_SESSION and/or TIKTOK_PROXY_POOL_URL)",
            )
            return
        await _set_status(session_id, "finalizing", ended=True)
        await _enqueue_finalize(settings, session_id)
    except Exception as exc:  # noqa: BLE001
        log.error("recorder.session_error", err=str(exc))
        await _fail_session(session_id, str(exc))
    finally:
        active_recordings.dec()
        clear_context()


async def recover_orphans(settings) -> None:
    async with session_scope() as session:
        rows = (
            await session.execute(
                text(
                    "SELECT id FROM recording_sessions WHERE status IN "
                    "('claimed','recording','finalizing') AND heartbeat_at IS NOT NULL "
                    "AND heartbeat_at < now() - make_interval(secs => :stale)"
                ),
                {"stale": settings.recorder_orphan_stale_seconds},
            )
        ).all()
        ids = [r[0] for r in rows]
    for session_id in ids:
        sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
        has_parts = os.path.isdir(sdir) and any(f.endswith(".mkv") for f in os.listdir(sdir))
        if has_parts:
            await _set_status(session_id, "finalizing", ended=True)
            await _enqueue_finalize(settings, session_id)
            orphans_recovered_total.labels(outcome="finalized").inc()
            log.info("orphan.finalized", session_id=str(session_id))
        else:
            await _fail_session(session_id, "orphaned: no local segments after crash")
            orphans_recovered_total.labels(outcome="failed").inc()
            log.info("orphan.failed", session_id=str(session_id))


async def run() -> None:
    configure_logging()
    settings = get_settings()
    registry = await build_registry()
    await recover_orphans(settings)
    log.info("recorder.start", worker_id=WORKER_ID, platforms=registry.codes())
    running: set[asyncio.Task] = set()
    try:
        while True:
            running = {task for task in running if not task.done()}
            low_disk = (
                supervisor.free_disk_gb(settings.recorder_local_scratch_dir)
                < settings.recorder_min_free_disk_gb
            )
            if len(running) >= settings.recorder_max_concurrent_sessions or low_disk:
                await asyncio.sleep(2)
                continue
            async with session_scope() as session:
                session_id = await claim_session(session)
            if session_id is None:
                await asyncio.sleep(2)
                continue
            running.add(asyncio.create_task(run_session(registry, settings, session_id)))
    finally:
        await registry.close()


if __name__ == "__main__":
    asyncio.run(run())


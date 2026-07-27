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
from datetime import UTC, datetime, timedelta
from urllib.parse import urlsplit

from sqlalchemy import exists, or_, select, text, update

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
from packages.db.models import Platform, RecordingFile, RecordingSession, Target
from packages.db.session import session_scope

WORKER_ID = os.environ.get("WORKER_ID") or f"recorder-{uuid.uuid4().hex[:8]}"
log = get_logger("recorder")


def _now() -> datetime:
    return datetime.now(UTC)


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
    if get_settings().database_url and get_settings().database_url.startswith("sqlite+"):
        row = (await session.execute(
            select(RecordingSession.id).where(RecordingSession.status == "pending")
            .order_by(RecordingSession.created_at).limit(1)
        )).first()
        if row is None:
            return None
        result = await session.execute(update(RecordingSession).where(
            RecordingSession.id == row[0], RecordingSession.status == "pending"
        ).values(status="claimed", worker_id=WORKER_ID, heartbeat_at=_now(),
                 started_at=_now()))
        return row[0] if result.rowcount == 1 else None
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


async def _record_selected_quality(session_id, rendition) -> None:
    """Persist the quality:protocol actually being recorded.

    recording_sessions.quality existed but nothing ever wrote to it, so the
    Session History column was always blank -- exactly the number needed to
    prove whether a recording ran at `source` or silently dropped to `hd`.
    Never let a diagnostics write break a recording: log and move on.
    """
    protocol = getattr(rendition, "protocol", None)
    value = f"{rendition.quality}:{protocol}" if protocol else rendition.quality
    try:
        async with session_scope() as session:
            await session.execute(
                update(RecordingSession)
                .where(RecordingSession.id == session_id)
                .values(quality=value[:64])
            )
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "recorder.record_quality_failed", session_id=str(session_id), err=str(exc)
        )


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
            .values(status="failed", phase="failed", error_message=message[:500], ended_at=_now())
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
    await finalize_queue.put_unique("finalize", str(session_id))


async def _supervise_segment(
    proc,
    adapter,
    resolved,
    stop_check=None,
    progress=None,
    no_data_timeout: float = 60.0,
) -> tuple[bool, bool]:
    """Wait for ffmpeg to exit, polling ~every 5s for a manual stop request.

    Returns ``(still_live, stopped)``. When ``stopped`` is True the caller must
    not start another segment: the partial segment already written to disk is
    finalized as-is (footage from stream start up to the moment Stop was hit).

    ``progress`` returns the number of finished segments on disk. ffmpeg does
    NOT exit when a live playlist keeps answering EOF: with -reconnect_at_eof it
    retries forever (observed: 31946 reconnects in 6 minutes, zero segments), so
    a dead rendition pins the process and its concurrency slot until a human
    hits Stop. If nothing lands within ``no_data_timeout`` we kill it and report
    still_live=True so the caller can blacklist that rendition and fall back.
    """
    started = time.monotonic()
    baseline = progress() if progress is not None else None
    while True:
        try:
            await asyncio.wait_for(proc.wait(), timeout=5)
            break
        except TimeoutError:
            if stop_check is not None and await stop_check():
                log.info("session.stop_requested")
                await supervisor.terminate(proc)
                return False, True
            if baseline is not None:
                waited = time.monotonic() - started
                if progress() > baseline:
                    # Bytes are flowing -- stop watching the clock for this spawn.
                    baseline = None
                elif waited > no_data_timeout:
                    log.warning(
                        "segment.starved",
                        waited_seconds=round(waited, 1),
                        no_data_timeout=no_data_timeout,
                    )
                    await supervisor.terminate(proc)
                    return True, False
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
    written = 0
    proc = None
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
        stopped = False
        # "hls" writes seg_NNNNN.ts + index.m3u8 straight into sdir; "mkv" keeps
        # the legacy one-file-per-part behaviour as a rollback path.
        use_hls = settings.recording_format == "hls"
        # Renditions that already burned a spawn without producing one segment.
        # TikTok advertises `source` HLS playlists that answer EOF forever and
        # whose first .ts dies on TLS, yet ffprobe still validates them -- so the
        # only trustworthy signal is "we tried it and got no bytes". Remembering
        # that lets the next iteration fall back to fhd:flv instead of retrying
        # the same dead URL until the broadcast ends.
        failed_rendition_urls: set[str] = set()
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
                except TimeoutError:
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
                # P3 viec so 1: thu lan luot cac ung vien theo do net giam dan.
                # Truoc day chi chon 1 rendition (FLV truoc bat ke do net) roi
                # verify; neu `source` chi co tren HLS thi ban ghi bi tut xuong
                # `hd` ma khong ai biet. Nay ffprobe se xac nhan tung ung vien:
                # luong net nhat duoc thu truoc, chi roi ve FLV thap hon khi
                # luong net that su khong ra byte -> giu nguyen lop chong ban
                # ghi 0 byte.
                candidates = supervisor.rendition_candidates(
                    renditions,
                    quality_pref,
                    prefer_quality=settings.recorder_prefer_quality,
                    limit=settings.recorder_max_rendition_attempts,
                )
                if failed_rendition_urls:
                    kept = [c for c in candidates if c.url not in failed_rendition_urls]
                    if kept:
                        # Never drop the last option: a rendition that produced
                        # nothing is still better than giving up on the session.
                        candidates = kept
                if not candidates:
                    log.warning(
                        "rendition.none",
                        room_id=resolved.room_id,
                        count=len(renditions),
                    )
                    break
                log.info(
                    "renditions.candidates",
                    room_id=resolved.room_id,
                    prefer_quality=settings.recorder_prefer_quality,
                    order=[
                        f"{r.quality}:{getattr(r, 'protocol', '?')}"
                        for r in candidates
                    ],
                )
                rendition = None
                for attempt, candidate in enumerate(candidates, start=1):
                    log.info(
                        "renditions.selected",
                        attempt=attempt,
                        attempts_total=len(candidates),
                        quality=candidate.quality,
                        protocol=getattr(candidate, "protocol", None),
                        host=urlsplit(candidate.url).netloc or None,
                    )
                    if await supervisor.verify_stream_flowing(
                        candidate.url, candidate.headers, proxy=proxy
                    ):
                        rendition = candidate
                        log.info(
                            "verify.ok",
                            quality=candidate.quality,
                            protocol=getattr(candidate, "protocol", None),
                            host=urlsplit(candidate.url).netloc or None,
                            attempt=attempt,
                        )
                        break
                    log.warning(
                        "renditions.rejected",
                        attempt=attempt,
                        quality=candidate.quality,
                        protocol=getattr(candidate, "protocol", None),
                        reason="no bytes flowing (ffprobe)",
                    )
                if rendition is None:
                    status = await adapter.check_live(resolved)
                    if not status.is_live:
                        break
                    await asyncio.sleep(2)
                    continue
                # Ghi lai chat luong THUC SU dang ghi vao cot recording_sessions
                # .quality: day la du lieu de kiem chung "co dung source khong"
                # tren bang Session History, truoc day cot nay luon rong.
                await _record_selected_quality(session_id, rendition)
                if use_hls:
                    # Continue numbering where the previous spawn stopped, and mark
                    # a discontinuity on every respawn so the player's timeline
                    # does not break at the join.
                    start_number = supervisor.next_segment_index(sdir)
                    segments_before = start_number
                    log_path = os.path.join(sdir, "ffmpeg.log")
                    out_desc = supervisor.playlist_path(sdir)
                    proc = await supervisor.start_ffmpeg_hls(
                        rendition.url,
                        sdir,
                        start_number=start_number,
                        discontinuity=part > 0,
                        segment_seconds=settings.hls_segment_seconds,
                        headers=rendition.headers,
                        proxy=proxy,
                        input_protocol=getattr(rendition, "protocol", None),
                    )
                else:
                    out_path = os.path.join(sdir, f"part_{part:03d}.mkv")
                    log_path = f"{out_path}.log"
                    out_desc = out_path
                    proc = await supervisor.start_ffmpeg(
                        rendition.url, out_path, rendition.headers, proxy=proxy,
                        input_protocol=getattr(rendition, "protocol", None),
                    )
                log.info("ffmpeg.spawn", out_path=out_desc, pid=getattr(proc, "pid", None))
                try:
                    still_live, stopped = await _supervise_segment(
                        proc,
                        adapter,
                        resolved,
                        stop_check,
                        progress=(
                            (lambda: supervisor.count_segments(sdir))
                            if use_hls
                            else None
                        ),
                    )
                finally:
                    await supervisor.terminate(proc)
                    proc = None
                if use_hls:
                    # Progress is measured in finished .ts segments, not file size:
                    # index.m3u8 is non-empty even when zero video was captured.
                    produced = supervisor.count_segments(sdir) - segments_before
                    captured = produced > 0
                    extra = {"segments": produced}
                else:
                    seg_bytes = os.path.getsize(out_path) if os.path.exists(out_path) else 0
                    captured = seg_bytes > 0
                    extra = {"bytes": seg_bytes}
                if captured:
                    written += 1
                    log.info(
                        "segment.captured",
                        part=part,
                        session_id=str(session_id),
                        **extra,
                    )
                else:
                    # ffmpeg captured nothing -- surface *why* by tailing the
                    # stderr log (e.g. TikTok CDN "End of file" on .ts).
                    failed_rendition_urls.add(rendition.url)
                    log.warning(
                        "segment.empty",
                        part=part,
                        quality=rendition.quality,
                        protocol=getattr(rendition, "protocol", None),
                        ffmpeg_log=supervisor.tail_file(log_path),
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
        try:
            async with session_scope() as session:
                await session.execute(
                    update(RecordingSession)
                    .where(RecordingSession.id == session_id)
                    .values(phase="closing")
                )
        except Exception as exc:  # noqa: BLE001
            log.warning("recorder.set_phase_closing_failed", session_id=str(session_id), err=str(exc))
        await _set_status(session_id, "finalizing", ended=True)
        await _enqueue_finalize(settings, session_id)
    except asyncio.CancelledError:
        log.info("session.cancelled", session_id=str(session_id), parts=written)
        if written > 0:
            try:
                async def _set_phase_closing():
                    async with session_scope() as session:
                        await session.execute(
                            update(RecordingSession)
                            .where(RecordingSession.id == session_id)
                            .values(phase="closing")
                        )
                await asyncio.shield(_set_phase_closing())
            except Exception as exc:  # noqa: BLE001
                log.warning("recorder.set_phase_closing_failed", session_id=str(session_id), err=str(exc))
            try:
                await asyncio.shield(_set_status(session_id, "finalizing", ended=True))
            except Exception as exc:  # noqa: BLE001
                log.error("session.cancel_status_failed", session_id=str(session_id), err=str(exc))
            try:
                await asyncio.wait_for(_enqueue_finalize(settings, session_id), timeout=2.0)
            except (TimeoutError, asyncio.TimeoutError, asyncio.CancelledError, Exception) as exc:
                log.warning(
                    "session.finalize_enqueue_deferred",
                    session_id=str(session_id),
                    reason=str(exc) or "timeout/full",
                )
        raise
    except Exception as exc:  # noqa: BLE001
        log.error("recorder.session_error", err=str(exc))
        await _fail_session(session_id, str(exc))
    finally:
        active_recordings.dec()
        clear_context()


async def recover_orphans(settings, running_session_ids: set[uuid.UUID] | None = None) -> None:
    """Recover abandoned work for the single unified worker sharing this scratch volume.

    Deployments with multiple independent scratch volumes must not share this
    recovery loop; run one unified worker per volume or provide distributed
    ownership/segment storage before enabling cross-host recovery.
    """
    running_session_ids = running_session_ids or set()
    cutoff = _now() - timedelta(seconds=settings.recorder_orphan_stale_seconds)
    has_recording_file = exists(
        select(RecordingFile.id).where(RecordingFile.session_id == RecordingSession.id)
    )
    async with session_scope() as session:
        rows = (await session.execute(
            select(RecordingSession).where(
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                or_(RecordingSession.worker_id.is_(None), RecordingSession.worker_id != WORKER_ID,
                    RecordingSession.heartbeat_at.is_(None), RecordingSession.heartbeat_at < cutoff),
                ~has_recording_file,
            )
        )).scalars().all()
        ids = [row.id for row in rows if row.id not in running_session_ids]
    for session_id in ids:
        async with session_scope() as session:
            # Conditional ownership prevents two sweeps from finalizing the
            # same row. A fresh heartbeat makes it invisible to later sweeps.
            claimed = await session.execute(
                update(RecordingSession)
                .where(
                    RecordingSession.id == session_id,
                    RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                    or_(RecordingSession.worker_id.is_(None), RecordingSession.worker_id != WORKER_ID,
                        RecordingSession.heartbeat_at.is_(None), RecordingSession.heartbeat_at < cutoff),
                    ~has_recording_file,
                )
                .values(worker_id=WORKER_ID, heartbeat_at=_now())
            )
            if claimed.rowcount != 1:
                continue
        sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
        # Recoverable footage is either legacy .mkv parts or HLS .ts segments.
        # Missing the .ts case here would fail every crashed HLS session even
        # though its segments are sitting on disk, fully playable.
        has_parts = os.path.isdir(sdir) and any(
            f.endswith(".mkv") or f.endswith(".ts") for f in os.listdir(sdir)
        )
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
    running: dict[asyncio.Task, uuid.UUID] = {}
    async def orphan_sweeper() -> None:
        while True:
            await asyncio.sleep(45)
            try:
                await recover_orphans(settings, set(running.values()))
            except Exception as exc:  # noqa: BLE001
                log.error("orphan.sweep_error", err=str(exc))
    sweep = asyncio.create_task(orphan_sweeper())
    try:
        while True:
            running = {task: session_id for task, session_id in running.items() if not task.done()}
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
            task = asyncio.create_task(run_session(registry, settings, session_id))
            running[task] = session_id
    finally:
        sweep.cancel()
        tasks = list(running.keys())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(sweep, return_exceptions=True)
        await registry.close()


if __name__ == "__main__":
    asyncio.run(run())


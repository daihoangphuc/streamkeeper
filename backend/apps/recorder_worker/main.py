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

from sqlalchemy import and_, exists, func, or_, select, text, update

from apps.recorder_worker import supervisor
from apps.worker.queue import wait_session_opened_or_timeout
from packages.adapters.base import AdapterError, ResolvedTarget, TargetNotFoundError
from packages.adapters.registry import AdapterRegistry
from packages.core.logging import bind_session, clear_context, configure_logging, get_logger
from packages.core.metrics import (
    active_recordings,
    orphans_recovered_total,
    recordings_started_total,
)
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingFile, RecordingSession, Target, WorkerNode
from packages.db.session import session_scope
from packages.storage.telegram_client import (
    TelegramFloodWaitError,
    TelegramTransportError,
)

WORKER_ID = os.environ.get("WORKER_ID") or f"recorder-{uuid.uuid4().hex[:8]}"
log = get_logger("recorder")


def _now() -> datetime:
    return datetime.now(UTC)


# --- Idle-loop cost reduction (single-user / 1-CPU VPS) -----------------------
# The claim loop used to wake every 2s and, on EVERY pass, ran a COUNT(WorkerNode)
# (always 0 on deployments without edge nodes) plus a synchronous statvfs on the
# shared event loop. On an idle day that is ~86k SELECTs and ~43k disk syscalls.
# Cache both briefly (disk/node availability changes on a scale of minutes, not
# seconds) and move the disk syscall off the event loop.
_EDGE_COUNT_TTL_SECONDS = 30.0
_DISK_FREE_TTL_SECONDS = 30.0
_CLAIM_IDLE_SLEEP_SECONDS = 8.0   # idle only; keep 2s while sessions are running
# Orphan sweep stale cutoff is 90s; sweeping every 30s still recovers within
# ~2 minutes while cutting idle write transactions (2 reap UPDATEs + query)
# versus the old hardcoded 20s (same repair latency budget: 90 + 30 <= 120s).
_ORPHAN_SWEEP_INTERVAL_SECONDS = 30.0
_edge_count_cache: tuple[float, int] | None = None
_disk_free_cache: tuple[float, float] | None = None


async def _online_edge_nodes_count(session) -> int:
    """Schedulable edge-node count, cached briefly to avoid a query per poll."""
    global _edge_count_cache
    now_mono = time.monotonic()
    if (
        _edge_count_cache is not None
        and now_mono - _edge_count_cache[0] < _EDGE_COUNT_TTL_SECONDS
    ):
        return _edge_count_cache[1]
    edge_cutoff = _now() - timedelta(seconds=35)
    count = (
        await session.execute(
            select(func.count(WorkerNode.id)).where(
                WorkerNode.status == "online",
                WorkerNode.last_heartbeat_at >= edge_cutoff,
                WorkerNode.active_slots < WorkerNode.max_slots,
            )
        )
    ).scalar_one_or_none() or 0
    _edge_count_cache = (now_mono, int(count))
    return _edge_count_cache[1]


async def _free_disk_gb_cached(path: str) -> float:
    """statvfs in a worker thread, cached briefly (free space changes slowly)."""
    global _disk_free_cache
    now_mono = time.monotonic()
    if (
        _disk_free_cache is not None
        and now_mono - _disk_free_cache[0] < _DISK_FREE_TTL_SECONDS
    ):
        return _disk_free_cache[1]
    free = await asyncio.to_thread(supervisor.free_disk_gb, path)
    _disk_free_cache = (now_mono, free)
    return free


# --- Phase-2 resilience helpers (pure / easily unit-tested) -------------------
# Production backend is a 2 vCPU / 1 GB RAM VPS: total concurrent sessions stay
# at recorder_max_concurrent_sessions (8), but real FFmpeg processes (heavier
# than the Rust transmuxer) get their own smaller global cap.
_FFMPEG_MAX_CONCURRENT_CAP = 4
# When the Rust transmuxer fails to start, supervisor.start_hls_recording
# transparently falls back to FFmpeg *inside* the spawn call, so the caller
# only learns the real engine after the process exists. Give that process a
# short grace window to obtain a slot while already recording; past it, kill
# and respawn after a slot frees so the FFmpeg cap is not exceeded for long.
_FFMPEG_SLOT_SPAWN_GRACE_SECONDS = 5.0
_ffmpeg_semaphore: asyncio.Semaphore | None = None


def _claim_backoff_seconds(consecutive_errors: int, *, base: float = 2.0, cap: float = 60.0) -> float:
    """Exponential backoff for claim-loop transient errors (0 errors -> no wait)."""
    if consecutive_errors <= 0:
        return 0.0
    return min(cap, base * (2 ** min(consecutive_errors - 1, 10)))


def _rendition_no_progress_limit(settings) -> int:
    """Max consecutive rounds producing no new segment before ending a session."""
    try:
        limit = int(getattr(settings, "recorder_rendition_no_progress_max_rounds", 10))
    except (TypeError, ValueError):
        limit = 10
    return max(1, limit)


def _rendition_retry_backoff_seconds(no_progress_streak: int) -> float:
    """Growing delay between no-progress rendition rounds (2s, 4s, ... cap 60s)."""
    if no_progress_streak <= 0:
        return 0.0
    return min(60.0, 2.0 * (2 ** min(no_progress_streak - 1, 10)))


def _update_no_progress_streak(streak: int, *, produced_segment: bool) -> int:
    """Any new segment proves the live is recording fine: reset the streak."""
    return 0 if produced_segment else streak + 1


def _no_progress_exhausted(streak: int, limit: int) -> bool:
    return streak >= max(1, limit)


def _ffmpeg_slot_limit(settings) -> int:
    try:
        limit = int(getattr(settings, "recorder_ffmpeg_max_concurrent_sessions", 4))
    except (TypeError, ValueError):
        limit = 4
    # Hard cap at 4 regardless of config: 1 GB RAM cannot host more FFmpeg
    # processes alongside everything else, even if the setting is raised.
    return max(1, min(_FFMPEG_MAX_CONCURRENT_CAP, limit))


def _ffmpeg_slot_wait_timeout_seconds(settings) -> float:
    try:
        timeout = float(getattr(settings, "recorder_ffmpeg_slot_wait_timeout_seconds", 180))
    except (TypeError, ValueError):
        timeout = 180.0
    return max(1.0, timeout)


def _get_ffmpeg_semaphore(settings) -> asyncio.Semaphore:
    """Lazy global FFmpeg semaphore. Created once per worker run (run() resets
    it); a changed setting therefore takes effect on worker restart, which is
    also when settings are reloaded. Recreating it while holders exist would
    silently break the cap, so we never swap it mid-flight."""
    global _ffmpeg_semaphore
    if _ffmpeg_semaphore is None:
        _ffmpeg_semaphore = asyncio.Semaphore(_ffmpeg_slot_limit(settings))
    return _ffmpeg_semaphore


async def _acquire_ffmpeg_slot(
    settings, stop_check=None, timeout_seconds: float | None = None
) -> tuple[str, asyncio.Semaphore | None]:
    """Wait for an FFmpeg slot, honouring stop requests and a deadline.

    Returns ("acquired", sem) / ("stopped", None) / ("timeout", None).
    The acquire runs as its own task so polling stop/deadline does not churn
    the semaphore's FIFO waiter queue (re-queueing every poll could starve a
    session behind later arrivals); it is only cancelled on stop/timeout.
    """
    sem = _get_ffmpeg_semaphore(settings)
    timeout = (
        _ffmpeg_slot_wait_timeout_seconds(settings)
        if timeout_seconds is None
        else max(0.0, float(timeout_seconds))
    )
    deadline = time.monotonic() + timeout
    acquire_task = asyncio.ensure_future(sem.acquire())
    try:
        while True:
            if acquire_task.done():
                acquire_task.result()
                if stop_check is not None and await stop_check():
                    sem.release()
                    return "stopped", None
                return "acquired", sem
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                acquire_task.cancel()
                await asyncio.gather(acquire_task, return_exceptions=True)
                # Race: slot granted just as we gave up -- hand it back.
                if acquire_task.done() and not acquire_task.cancelled() and acquire_task.exception() is None:
                    sem.release()
                return "timeout", None
            if stop_check is not None and await stop_check():
                acquire_task.cancel()
                await asyncio.gather(acquire_task, return_exceptions=True)
                if acquire_task.done() and not acquire_task.cancelled() and acquire_task.exception() is None:
                    sem.release()
                return "stopped", None
            await asyncio.wait({acquire_task}, timeout=min(1.0, remaining))
    except asyncio.CancelledError:
        acquire_task.cancel()
        await asyncio.gather(acquire_task, return_exceptions=True)
        if acquire_task.done() and not acquire_task.cancelled() and acquire_task.exception() is None:
            sem.release()
        raise


async def _sleep_respecting_stop(seconds: float, stop_check) -> bool:
    """Sleep in slices so a Stop request is honoured promptly. True if stopped."""
    deadline = time.monotonic() + max(0.0, seconds)
    while True:
        if stop_check is not None and await stop_check():
            return True
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return False
        await asyncio.sleep(min(1.0, remaining))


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
    """Claims a pending recording session with Edge-First Priority.

    When one or more remote Edge Worker Nodes are Online and have available slots,
    the Master Worker grants a 45-second grace window to allow Edge Nodes to claim first.
    If no Edge Node claims the job within 45 seconds (or if all Edge Nodes are busy/offline),
    the Master Worker immediately claims the session as a fallback safety net.
    """
    now = _now()

    # Check if there are active online edge worker nodes with free slots.
    # Cached: this count is 0 on single-node deployments and used to cost one
    # SELECT on every 2s claim-loop pass (~43k queries/day while idle).
    edge_nodes_count = await _online_edge_nodes_count(session)

    # If edge workers are available, grant a 45-second grace window to let Edge Nodes claim all jobs first.
    # Edge nodes poll every 3s and take 4-6s to resolve streams. 45s ensures Edge Nodes absorb all live targets
    # across their combined pool (e.g. 30 slots) before Master VPS ever needs to record locally.
    # When all Tier 1+2 edge nodes are offline/full but Smol Auto-Wake has funded standby nodes, grant a
    # short 15s wake window so Smol can cold-boot (<1s) + register + claim before Main VPS records locally.
    if edge_nodes_count > 0:
        grace_seconds = 45
    else:
        from apps.worker.smol_autowake import (
            SMOL_STANDBY_WAKE_GRACE_SECONDS,
            has_standby_smol_capacity,
        )

        grace_seconds = SMOL_STANDBY_WAKE_GRACE_SECONDS if has_standby_smol_capacity() else 0
    created_before = now - timedelta(seconds=grace_seconds)

    db_url = get_settings().database_url
    if db_url and db_url.startswith("sqlite+"):
        row = (await session.execute(
            select(RecordingSession.id).where(
                RecordingSession.status == "pending",
                RecordingSession.stop_requested.is_(False),
                RecordingSession.created_at <= created_before,
            )
            .order_by(RecordingSession.created_at).limit(1)
        )).first()
        if row is None:
            return None
        result = await session.execute(update(RecordingSession).where(
            RecordingSession.id == row[0], RecordingSession.status == "pending",
            RecordingSession.stop_requested.is_(False),
        ).values(status="claimed", worker_id=WORKER_ID, heartbeat_at=_now(),
                 started_at=_now()))
        return row[0] if result.rowcount == 1 else None

    # Postgres / MySQL branch
    row = (
        await session.execute(
            text(
                "SELECT id FROM recording_sessions WHERE status = 'pending' "
                "AND stop_requested = false "
                "AND created_at <= :created_before "
                "ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1"
            ),
            {"created_before": created_before},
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
    previous = None
    async with session_scope() as session:
        previous_row = (await session.execute(select(
            RecordingSession.status, RecordingSession.worker_id
        ).where(RecordingSession.id == session_id))).one_or_none()
        previous = previous_row.status if previous_row else None
        node_id = previous_row.worker_id if previous_row else None
        values = {"status": status, "heartbeat_at": _now()}
        if ended:
            values["ended_at"] = _now()
        await session.execute(
            update(RecordingSession).where(RecordingSession.id == session_id).values(**values)
        )
    log.info("recording.status_transition", session_id=str(session_id), node_id=node_id,
             status_before=previous, status_after=status, committed=True, at=_now().isoformat())


async def _fail_session(session_id, message: str) -> None:
    async with session_scope() as session:
        await session.execute(
            update(RecordingSession)
            .where(RecordingSession.id == session_id)
            .values(status="failed", phase="failed", error_message=message[:500], ended_at=_now())
        )


async def _heartbeat_watcher(running: dict, interval: float) -> None:
    """Batch heartbeat: 1 UPDATE duy nhat cho tat ca phien dang chay."""
    sleep_for = max(0.01, float(interval))
    while True:
        await asyncio.sleep(sleep_for)
        ids = list(running.values())
        if not ids:
            continue
        try:
            async with session_scope() as session:
                await session.execute(
                    update(RecordingSession)
                    .where(RecordingSession.id.in_(ids))
                    .values(heartbeat_at=_now())
                )
        except Exception as exc:  # noqa: BLE001
            log.warning("session.heartbeat_batch_failed", count=len(ids), err=str(exc))


async def _enqueue_finalize(settings, session_id) -> None:
    from apps.worker.queue import finalize_queue
    await finalize_queue.put_unique("finalize", str(session_id))


# --- Stop "cua chung" cho moi phien -----------------------------------------
# Truoc day MOI phien tu mo mot session_scope moi 3 giay chi de doc mot cot
# boolean cua chinh no: 5 phien = 5 transaction moi 3 giay = ~144.000 lan doc
# mot dong DB moi ngay. Bay gio MOT task doc TAT CA co stop trong mot query.
_stop_flags: set[uuid.UUID] = set()


def _prune_finished(running: dict) -> None:
    """Drop finished tasks and their stop flags (flags are only read by a live session)."""
    for done_task in [t for t in running if t.done()]:
        session_id = running.pop(done_task, None)
        if session_id is not None:
            _stop_flags.discard(session_id)


async def _stop_watcher(running: dict, poll_seconds: float) -> None:
    """Giu _stop_flags dong bo voi cot stop_requested cho cac phien dang chay."""
    while True:
        try:
            ids = list(running.values())
            if ids:
                async with session_scope() as session:
                    rows = (
                        await session.execute(
                            select(RecordingSession.id).where(
                                RecordingSession.id.in_(ids),
                                RecordingSession.stop_requested.is_(True),
                            )
                        )
                    ).scalars().all()
                # Chi THEM vao, khong bao gio bo di: mot yeu cau dung da phat ra
                # thi phai duoc ton trong ke ca khi mot lan doc sau do that bai.
                _stop_flags.update(rows)
        except Exception as exc:  # noqa: BLE001
            log.warning("stop_watcher.error", err=str(exc))
        await asyncio.sleep(poll_seconds)


async def _stream_upload_loop(
    settings, sdir: str, base: str, session_id, *, chat_id=None, bot_token=None
) -> None:
    """Day segment len storage NGAY TRONG LUC ghi, thay vi doi den finalize.

    Vi sao an toan: voi hls_flags temp_file, ffmpeg ghi vao seg_N.ts.tmp roi moi
    rename thanh seg_N.ts. Mot file da mang ten seg_N.ts la file BAT BIEN --
    ffmpeg khong bao gio mo lai no. Ta van chua lai `stream_upload_keep_tail`
    segment moi nhat lam bien an toan.

    Chong treo: loi RIENG mot segment (poison) khong duoc chan dau hang --
    segment sau van upload, segment loi bi defer voi backoff mu sau K lan
    that bai (khong ghi DB failure moi tick, khong xoa file local; finalize
    thu lai phan con thieu). Loi HE THONG (flood/circuit/transport) thi pause
    toan loop dung retry_after thay vi poke Telegram dang limit/sap.
    """
    from packages.storage import get_storage

    storage = get_storage(settings)
    try:
        await storage.ensure_bucket()
    except Exception as exc:  # noqa: BLE001
        log.warning("stream_upload.bucket_failed", err=str(exc), session_id=str(session_id))
        return
    uploaded: set[str] = set()
    uploaded_inits: set[str] = set()
    failures: dict[str, int] = {}
    defer_until: dict[str, float] = {}
    poison_max = max(1, int(getattr(settings, "stream_upload_poison_max_failures", 3) or 3))
    poison_base = max(
        1.0, float(getattr(settings, "stream_upload_poison_defer_seconds", 60.0) or 60.0)
    )
    poison_cap = max(
        poison_base,
        float(getattr(settings, "stream_upload_poison_max_defer_seconds", 1800.0) or 1800.0),
    )
    # Per-session cache: directory mtime invalidates it, so the uploaded set and
    # its ordering are identical to a fresh scandir every tick.
    name_cache: dict[str, tuple[int, list[str]]] = {}
    keep_tail = max(0, int(settings.stream_upload_keep_tail))

    def _note_poison(name: str, exc: Exception) -> None:
        count = failures.get(name, 0) + 1
        failures[name] = count
        if count >= poison_max:
            defer = min(poison_base * (2 ** min(count - poison_max, 10)), poison_cap)
            defer_until[name] = time.monotonic() + defer
            log.warning(
                "stream_upload.poison_deferred",
                session_id=str(session_id),
                name=name,
                failures=count,
                defer_seconds=round(defer, 1),
                err=str(exc),
            )
        else:
            log.warning(
                "stream_upload.segment_failed",
                session_id=str(session_id),
                name=name,
                failures=count,
                err=str(exc),
            )

    def _deferred(name: str) -> bool:
        until = defer_until.get(name)
        return until is not None and time.monotonic() < until

    while True:
        await asyncio.sleep(settings.stream_upload_interval_seconds)
        try:
            # Always upload CMAF init*.mp4 segments BEFORE media fragments, and
            # keep init*.mp4 on scratch for finalize thumbnail extraction and
            # transmuxer respawn reuse.
            for init_name in supervisor.init_file_names(sdir):
                if init_name in uploaded_inits or _deferred(init_name):
                    continue
                init_path = os.path.join(sdir, init_name)
                try:
                    init_size = os.path.getsize(init_path)
                except OSError:
                    continue
                if init_size <= 0:
                    continue
                try:
                    if getattr(storage, "supports_local_path", False):
                        import shutil

                        copy_path = os.path.join(sdir, f".{init_name}.upload_copy")
                        try:
                            await asyncio.to_thread(shutil.copyfile, init_path, copy_path)
                            await storage.upload_file(
                                copy_path, f"{base}/{init_name}", "video/mp4", chat_id=chat_id, bot_token=bot_token
                            )
                        finally:
                            if os.path.exists(copy_path):
                                try:
                                    os.remove(copy_path)
                                except OSError:
                                    pass
                    else:
                        await storage.upload_file(
                            init_path, f"{base}/{init_name}", "video/mp4", chat_id=chat_id, bot_token=bot_token
                        )
                except (TelegramFloodWaitError, TelegramTransportError):
                    raise
                except Exception as exc:  # noqa: BLE001 - poison init must not block segments
                    _note_poison(init_name, exc)
                    continue
                uploaded_inits.add(init_name)
                failures.pop(init_name, None)
                defer_until.pop(init_name, None)

            names = supervisor.segment_names_cached(sdir, name_cache)
            ready = names[: len(names) - keep_tail] if keep_tail else names
            for name in ready:
                if name in uploaded or _deferred(name):
                    continue
                path = os.path.join(sdir, name)
                try:
                    size = os.path.getsize(path)
                except OSError:
                    uploaded.add(name)
                    continue
                if size <= 0:
                    continue
                seg_mime = "video/iso.segment" if name.lower().endswith(".m4s") else "video/mp2t"
                try:
                    await storage.upload_file(
                        path, f"{base}/{name}", seg_mime, chat_id=chat_id, bot_token=bot_token
                    )
                except (TelegramFloodWaitError, TelegramTransportError):
                    raise
                except Exception as exc:  # noqa: BLE001 - poison segment: defer, keep going
                    _note_poison(name, exc)
                    continue
                uploaded.add(name)
                failures.pop(name, None)
                defer_until.pop(name, None)
                if settings.stream_upload_delete_after:
                    try:
                        os.remove(path)
                    except OSError:
                        pass
        except asyncio.CancelledError:
            raise
        except TelegramFloodWaitError as exc:
            # Bot dang bi flood-limit / circuit mo: bam lai sau 5s chi lam keo
            # dai gioi han cua Telegram. Nghi dung nhip Telegram chi dinh roi
            # thu lai; segment van nguyen tren scratch va reconcile/finalize
            # se don phan con lai.
            pause = min(float(exc.retry_after or 0.0) or 300.0, 3600.0)
            log.warning(
                "stream_upload.flood_paused",
                session_id=str(session_id),
                pause_seconds=round(pause, 1),
            )
            await asyncio.sleep(pause)
        except TelegramTransportError as exc:
            # Transport sap (DNS/local bot-api chet): nghi ngan thay vi quay
            # vong 8s poke lien tuc; footage van tren scratch.
            log.warning(
                "stream_upload.transport_paused",
                session_id=str(session_id),
                err=str(exc),
            )
            await asyncio.sleep(60.0)
        except Exception as exc:  # noqa: BLE001
            # Khong bao gio duoc lam gay phien ghi: finalize se don not phan con
            # lai, va telegram_reconcile_loop la luoi an toan cuoi cung.
            log.warning(
                "stream_upload.error", err=str(exc), session_id=str(session_id)
            )


async def _supervise_segment(
    proc,
    adapter,
    resolved,
    stop_check=None,
    progress=None,
    no_data_timeout: float = 60.0,
    disk_low_check=None,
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
    last_disk_check = started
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
            now_m = time.monotonic()
            if disk_low_check is not None and (now_m - last_disk_check) >= 20.0:
                last_disk_check = now_m
                if await disk_low_check():
                    log.error("recorder.critical_low_disk_stopping_session")
                    await supervisor.terminate(proc)
                    return False, True
            if baseline is not None:
                waited = now_m - started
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
    except TargetNotFoundError:
        return False, False
    except AdapterError as exc:
        # A transient TikTok/WAF failure is not proof that the live ended. Keep
        # the session open so the next rendition refresh can recover; the
        # adapter error is now observable instead of silently ending footage.
        log.warning(
            "recorder.live_check_retryable_error",
            platform=resolved.platform_code,
            error_type=type(exc).__name__,
        )
        return True, False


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
            # Streaming upload writes straight to storage; it must use the same
            # per-user chat/token as finalize, otherwise segments land in the
            # default system channel and playback 404s (finalize then skips
            # re-uploading them because TelegramObject rows already exist).
            from packages.db.storage_routing import (
                get_session_storage_credentials,
                pin_session_storage_routing,
            )

            if isinstance(rec, RecordingSession):
                user_chat_id, user_bot_token = await pin_session_storage_routing(session, rec)
            else:
                user_chat_id, user_bot_token = await get_session_storage_credentials(session, session_id)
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
            parsed_proxy = urlsplit(proxy)
            safe_host = (
                f"{parsed_proxy.hostname}:{parsed_proxy.port}"
                if parsed_proxy.hostname and parsed_proxy.port
                else (parsed_proxy.hostname or "?")
            )
            log.info("recorder.proxy_enabled", host=safe_host)
        log.info("session.dir_ready", session_id=str(session_id))
        await _set_status(session_id, "recording")
        log.info("session.recording", session_id=str(session_id))
        # Doc co dung tu tap hop dung chung ma _stop_watcher cap nhat: khong con
        # query DB nao trong duong nong cua tung phien.
        async def stop_check() -> bool:
            return session_id in _stop_flags

        # Heartbeat duoc gom vao _heartbeat_watcher chung cua worker (1 UPDATE/chu ky)
        # thay vi mo N task/transaction rieng cho N phien.
        # base phai khop CHINH XAC voi khoa ma finalize_session dung, neu khong
        # playlist se tro toi nhung object khong ton tai.
        storage_base = f"{platform_code}/{resolved.external_username}/{session_id}"
        uploader = None
        if settings.stream_upload_enabled and settings.recording_format == "hls":
            uploader = asyncio.create_task(
                _stream_upload_loop(
                    settings,
                    sdir,
                    storage_base,
                    session_id,
                    chat_id=user_chat_id,
                    bot_token=user_bot_token,
                )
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
        live_check_errors = 0
        # Consecutive rounds with no new segment (all renditions rejected,
        # spawn captured nothing, or no FFmpeg slot). A live that keeps
        # answering "still live" but never yields bytes must not pin one of
        # the 8 session slots forever: back off, and after the limit end the
        # session safely (finalize what exists / fail clearly). Any captured
        # segment resets the streak, so a healthy live is never cut.
        no_progress_streak = 0
        no_progress_limit = _rendition_no_progress_limit(settings)
        no_progress_exhausted = False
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
                except (TimeoutError, AdapterError, TargetNotFoundError) as exc:
                    log.warning(
                        "renditions.fetch_failed",
                        room_id=resolved.room_id,
                        error_type=type(exc).__name__,
                        err=str(exc),
                    )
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
                        candidate.url,
                        candidate.headers,
                        proxy=proxy,
                        protocol=getattr(candidate, "protocol", None),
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
                    try:
                        status = await adapter.check_live(resolved)
                        if not status.is_live:
                            break
                        live_check_errors = 0
                    except TargetNotFoundError:
                        break
                    except AdapterError as exc:
                        live_check_errors += 1
                        log.warning(
                            "recorder.check_live_error",
                            room_id=resolved.room_id,
                            attempt=live_check_errors,
                            err=str(exc),
                        )
                        if live_check_errors >= 3:
                            break
                    no_progress_streak = _update_no_progress_streak(
                        no_progress_streak, produced_segment=False
                    )
                    if _no_progress_exhausted(no_progress_streak, no_progress_limit):
                        no_progress_exhausted = True
                        log.warning(
                            "recorder.rendition_no_progress_exhausted",
                            session_id=str(session_id),
                            streak=no_progress_streak,
                            limit=no_progress_limit,
                            reason="all renditions rejected",
                        )
                        break
                    if await _sleep_respecting_stop(
                        _rendition_retry_backoff_seconds(no_progress_streak), stop_check
                    ):
                        stopped = True
                        break
                    continue
                # Ghi lai chat luong THUC SU dang ghi vao cot recording_sessions
                # .quality: day la du lieu de kiem chung "co dung source khong"
                # tren bang Session History, truoc day cot nay luon rong.
                await _record_selected_quality(session_id, rendition)
                # --- FFmpeg slot: cap rieng <=4, Rust khong bi gioi han nay ---
                # Du doan engine truoc spawn: neu chac chan FFmpeg (engine=
                # ffmpeg / khong co binary Rust / mkv) thi giu slot TRUOC khi
                # spawn. Neu du doan Rust ma supervisor tu fallback sang
                # FFmpeg ben trong start_hls_recording thi chi biet sau spawn:
                # cho grace ngan de lay slot trong luc dang ghi, qua grace thi
                # terminate + cho slot + respawn FFmpeg truc tiep, de khong
                # vuot tran FFmpeg lau tren VPS 1 GB.
                from apps.recorder_worker import transmuxer as _transmuxer

                predicted_rust = use_hls and _transmuxer.should_use_rust_transmuxer(settings)
                ffmpeg_sem = None
                slot_outcome = None
                still_live = False
                proc_rc = None
                spawned = False
                supervised = False
                segments_before = 0
                try:
                    if not predicted_rust:
                        slot_outcome, ffmpeg_sem = await _acquire_ffmpeg_slot(
                            settings, stop_check
                        )
                    if slot_outcome == "stopped":
                        stopped = True
                    elif slot_outcome != "timeout":
                        if use_hls:
                            # Continue numbering where the previous spawn stopped, and mark
                            # a discontinuity on every respawn so the player's timeline
                            # does not break at the join.
                            start_number = supervisor.next_segment_index(sdir)
                            segments_before = start_number
                            log_path = os.path.join(sdir, "ffmpeg.log")
                            out_desc = supervisor.playlist_path(sdir)
                            proc = await supervisor.start_hls_recording(
                                rendition.url,
                                sdir,
                                start_number=start_number,
                                discontinuity=part > 0,
                                segment_seconds=settings.hls_segment_seconds,
                                headers=rendition.headers,
                                proxy=proxy,
                                input_protocol=getattr(rendition, "protocol", None),
                                settings=settings,
                            )
                        else:
                            out_path = os.path.join(sdir, f"part_{part:03d}.mkv")
                            log_path = f"{out_path}.log"
                            out_desc = out_path
                            proc = await supervisor.start_ffmpeg(
                                rendition.url, out_path, rendition.headers, proxy=proxy,
                                input_protocol=getattr(rendition, "protocol", None),
                            )
                        spawned = True

                        async def _disk_critical() -> bool:
                            free_gb = await _free_disk_gb_cached(settings.recorder_local_scratch_dir)
                            floor_gb = max(0.5, float(settings.recorder_min_free_disk_gb) * 0.4)
                            if free_gb < floor_gb:
                                from packages.core.alerts import emit_alert

                                await emit_alert(
                                    settings,
                                    "recorder_disk_critical",
                                    severity="critical",
                                    title="Recorder scratch disk critically low; stopping active recording safely",
                                    details=f"free_gb={free_gb:.2f} floor_gb={floor_gb:.2f} session_id={session_id}",
                                )
                                return True
                            return False

                        engine_used = getattr(proc, "engine", "ffmpeg")
                        if use_hls and engine_used != "rust" and ffmpeg_sem is None:
                            # Rust start failed and supervisor fell back to
                            # FFmpeg internally: this process must hold a slot.
                            slot_outcome, ffmpeg_sem = await _acquire_ffmpeg_slot(
                                settings,
                                stop_check,
                                timeout_seconds=_FFMPEG_SLOT_SPAWN_GRACE_SECONDS,
                            )
                            if slot_outcome != "acquired":
                                await supervisor.terminate(proc)
                                proc = None
                                if slot_outcome == "stopped":
                                    stopped = True
                                else:
                                    remaining_wait = max(
                                        0.0,
                                        _ffmpeg_slot_wait_timeout_seconds(settings)
                                        - _FFMPEG_SLOT_SPAWN_GRACE_SECONDS,
                                    )
                                    slot_outcome, ffmpeg_sem = await _acquire_ffmpeg_slot(
                                        settings, stop_check, timeout_seconds=remaining_wait
                                    )
                                    if slot_outcome == "stopped":
                                        stopped = True
                                    elif slot_outcome == "acquired":
                                        await supervisor.salvage_tmp_segments(sdir)
                                        start_number = supervisor.next_segment_index(sdir)
                                        respawn_container = supervisor.normalize_hls_container(
                                            getattr(settings, "hls_container", "ts")
                                        )
                                        respawn_kwargs = (
                                            {"container": respawn_container}
                                            if respawn_container == "fmp4"
                                            else {}
                                        )
                                        proc = await supervisor.start_ffmpeg_hls(
                                            rendition.url,
                                            sdir,
                                            start_number=start_number,
                                            discontinuity=(
                                                part > 0
                                                or supervisor.total_segment_count(sdir)
                                                > segments_before
                                            ),
                                            segment_seconds=settings.hls_segment_seconds,
                                            headers=rendition.headers,
                                            proxy=proxy,
                                            input_protocol=getattr(rendition, "protocol", None),
                                            **respawn_kwargs,
                                        )
                                        engine_used = "ffmpeg"
                        if proc is not None:
                            log.info(
                                "ffmpeg.spawn",
                                out_path=out_desc,
                                pid=getattr(proc, "pid", None),
                                engine=engine_used,
                            )
                            supervised = True
                            try:
                                still_live, stopped = await _supervise_segment(
                                    proc,
                                    adapter,
                                    resolved,
                                    stop_check,
                                    progress=(
                                        (lambda: supervisor.total_segment_count(sdir))
                                        if use_hls
                                        else None
                                    ),
                                    disk_low_check=_disk_critical,
                                )
                            finally:
                                proc_rc = getattr(proc, "returncode", None)
                                await supervisor.terminate(proc)
                                proc = None

                        # Transparent fallback to FFmpeg if the native Rust transmuxer rejected
                        # an exotic codec/encrypted HLS stream before writing any segment.
                        if (
                            use_hls
                            and engine_used == "rust"
                            and proc_rc == 42
                            and not stopped
                            and settings.recorder_engine != "rust"
                            and supervisor.total_segment_count(sdir) == segments_before
                        ):
                            log.warning(
                                "recorder.transmuxer_unsupported_fallback_ffmpeg",
                                session_id=str(session_id),
                                quality=rendition.quality,
                                protocol=getattr(rendition, "protocol", None),
                            )
                            if ffmpeg_sem is None:
                                slot_outcome, ffmpeg_sem = await _acquire_ffmpeg_slot(
                                    settings, stop_check
                                )
                            if slot_outcome == "stopped":
                                stopped = True
                            elif slot_outcome != "timeout":
                                fallback_container = supervisor.normalize_hls_container(
                                    getattr(settings, "hls_container", "ts")
                                )
                                fallback_kwargs = (
                                    {"container": fallback_container} if fallback_container == "fmp4" else {}
                                )
                                proc = await supervisor.start_ffmpeg_hls(
                                    rendition.url,
                                    sdir,
                                    start_number=start_number,
                                    discontinuity=part > 0,
                                    segment_seconds=settings.hls_segment_seconds,
                                    headers=rendition.headers,
                                    proxy=proxy,
                                    input_protocol=getattr(rendition, "protocol", None),
                                    **fallback_kwargs,
                                )
                                log.info(
                                    "ffmpeg.spawn",
                                    out_path=out_desc,
                                    pid=getattr(proc, "pid", None),
                                    engine="ffmpeg_fallback",
                                )
                                try:
                                    still_live, stopped = await _supervise_segment(
                                        proc,
                                        adapter,
                                        resolved,
                                        stop_check,
                                        progress=(lambda: supervisor.total_segment_count(sdir)),
                                        disk_low_check=_disk_critical,
                                    )
                                finally:
                                    await supervisor.terminate(proc)
                                    proc = None
                finally:
                    if ffmpeg_sem is not None:
                        ffmpeg_sem.release()
                if not spawned:
                    # Chua spawn gi ca (cho slot timeout / stop khi cho slot):
                    # khong co segment de dem, tinh la mot vong no-progress.
                    if stopped:
                        break
                    no_progress_streak = _update_no_progress_streak(
                        no_progress_streak, produced_segment=False
                    )
                    log.warning(
                        "recorder.ffmpeg_slot_wait_timeout",
                        session_id=str(session_id),
                        streak=no_progress_streak,
                        limit=no_progress_limit,
                    )
                    if _no_progress_exhausted(no_progress_streak, no_progress_limit):
                        no_progress_exhausted = True
                        break
                    if await _sleep_respecting_stop(
                        _rendition_retry_backoff_seconds(no_progress_streak), stop_check
                    ):
                        stopped = True
                        break
                    continue
                if use_hls:
                    # Progress is measured in finished .ts segments, not file size:
                    # index.m3u8 is non-empty even when zero video was captured.
                    #
                    # Neu ffmpeg thoat ma con bo lai mot .ts.tmp (bi kill vi Stop,
                    # hoac stream dut giua segment), cuu no truoc khi dem -- neu
                    # khong doan phim do bi vut va, khi day la segment DUY NHAT,
                    # ca phien bi danh dau "khong bat duoc du lieu nao".
                    await supervisor.salvage_tmp_segments(sdir)
                    # Dem tren HOP dia+playlist. count_segments(dia) tru di mot
                    # chi so segment la phep tru sai don vi va cho ket qua AM ngay
                    # khi streaming upload xoa bot file khoi scratch.
                    produced = supervisor.total_segment_count(sdir) - segments_before
                    captured = produced > 0
                    extra = {"segments": produced}
                else:
                    seg_bytes = os.path.getsize(out_path) if os.path.exists(out_path) else 0
                    captured = seg_bytes > 0
                    extra = {"bytes": seg_bytes}
                if captured:
                    written += 1
                    # Segment moi = live dang ghi tot: reset streak de khong
                    # bao gio cat mot live that dang co tien trien.
                    no_progress_streak = _update_no_progress_streak(
                        no_progress_streak, produced_segment=True
                    )
                    live_check_errors = 0
                    log.info(
                        "segment.captured",
                        part=part,
                        session_id=str(session_id),
                        **extra,
                    )
                else:
                    # ffmpeg captured nothing -- surface *why* by tailing the
                    # stderr log (e.g. TikTok CDN "End of file" on .ts).
                    # Chi blacklist khi rendition that su duoc ghi va that bai;
                    # vong bi chan boi FFmpeg slot khong phai loi cua rendition.
                    if supervised and slot_outcome != "timeout":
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
                if stopped:
                    break
                if slot_outcome == "timeout":
                    # Khong lay duoc FFmpeg slot trong deadline: tinh mot vong
                    # no-progress (tru khi grace spawn da kip ghi segment).
                    if captured:
                        continue
                    no_progress_streak = _update_no_progress_streak(
                        no_progress_streak, produced_segment=False
                    )
                    log.warning(
                        "recorder.ffmpeg_slot_wait_timeout",
                        session_id=str(session_id),
                        streak=no_progress_streak,
                        limit=no_progress_limit,
                    )
                    if _no_progress_exhausted(no_progress_streak, no_progress_limit):
                        no_progress_exhausted = True
                        break
                    if await _sleep_respecting_stop(
                        _rendition_retry_backoff_seconds(no_progress_streak), stop_check
                    ):
                        stopped = True
                        break
                    continue
                if not still_live:
                    break
                if not captured:
                    no_progress_streak = _update_no_progress_streak(
                        no_progress_streak, produced_segment=False
                    )
                    if _no_progress_exhausted(no_progress_streak, no_progress_limit):
                        no_progress_exhausted = True
                        log.warning(
                            "recorder.rendition_no_progress_exhausted",
                            session_id=str(session_id),
                            streak=no_progress_streak,
                            limit=no_progress_limit,
                            reason="spawn captured no segment",
                        )
                        break
                    if await _sleep_respecting_stop(
                        _rendition_retry_backoff_seconds(no_progress_streak), stop_check
                    ):
                        stopped = True
                        break
        finally:
            if uploader is not None:
                uploader.cancel()
                await asyncio.gather(uploader, return_exceptions=True)
        if stopped:
            log.info("session.stopped", session_id=str(session_id), parts=written)
        if written == 0 and use_hls:
            # Kiem tra lan cuoi trươc khi vut bo bat cu thu gi: mot segment duoc
            # cuu tu .tmp, hoac footage tu mot spawn truoc do, van la ban ghi hop
            # le. Day la luoi an toan cho dung bug "bam Stop -> mat sach".
            await supervisor.salvage_tmp_segments(sdir)
            recovered = supervisor.total_segment_count(sdir)
            if recovered > 0:
                log.warning(
                    "session.salvaged_footage",
                    session_id=str(session_id),
                    segments=recovered,
                )
                written = recovered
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
            if no_progress_exhausted:
                await _fail_session(
                    session_id,
                    f"no stream captured: rendition produced no segment after "
                    f"{no_progress_limit} consecutive rounds (live kept reporting "
                    f"live but yielded no bytes / no FFmpeg slot)",
                )
                return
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
            except (asyncio.CancelledError, Exception) as exc:  # CancelledError is a BaseException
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


async def reap_cancelled_pending() -> int:
    """Dong so cac phien "pending" ma nguoi dung da bam Stop.

    claim_session gio bo qua chung, nen neu khong don thi chung se nam mai o
    "pending" va giu cho trong chi muc phien hoat dong. Danh dau "failed" (thay
    vi mot trang thai moi) vi toan bo API/UI hien chi biet 5 gia tri:
    pending / claimed / recording / finalizing / completed / failed -- them gia
    tri thu 6 se lam vo cac bo loc san co.
    """
    async with session_scope() as session:
        result = await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.status == "pending",
                RecordingSession.stop_requested.is_(True),
            )
            .values(
                status="failed",
                phase="failed",
                error_message="cancelled by user before recording started",
                ended_at=_now(),
            )
        )
        n = result.rowcount or 0
    if n:
        log.info("session.cancelled_before_start", count=n)
    return n


async def reap_stale_failover_pending(max_age_seconds: int = 120) -> int:
    """Dọn các phiên failover_reassigned bị kẹt ở pending quá lâu.

    Một phiên sau khi bị failover về pending nếu quá 120s mà không worker nào
    ghi được (do stream rớt, streamer tắt live, hoặc TikTok chặn resolve), thì
    phải đánh dấu "failed" để giải phóng partial unique index `uq_recording_sessions_active_target`.
    Điều này cho phép poller thăm dò lại từ đầu và tạo phiên ghi mới sạch sẽ
    nếu streamer vẫn còn live.
    """
    cutoff = _now() - timedelta(seconds=max_age_seconds)
    async with session_scope() as session:
        result = await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.status == "pending",
                RecordingSession.phase == "failover_reassigned",
                or_(
                    RecordingSession.heartbeat_at.is_(None),
                    RecordingSession.heartbeat_at < cutoff,
                ),
            )
            .values(
                status="failed",
                phase="failed",
                error_message="failover timed out: stream unreachable after node disconnect",
                ended_at=_now(),
            )
        )
        n = result.rowcount or 0
    if n:
        log.warning("session.stale_failover_reaped", count=n)
    return n


async def recover_orphans(settings, running_session_ids: set[uuid.UUID] | None = None) -> None:
    """Recover abandoned work for the single unified worker sharing this scratch volume.

    Deployments with multiple independent scratch volumes must not share this
    recovery loop; run one unified worker per volume or provide distributed
    ownership/segment storage before enabling cross-host recovery.
    """
    running_session_ids = running_session_ids or set()
    try:
        await reap_cancelled_pending()
        await reap_stale_failover_pending(max_age_seconds=120)
    except Exception as exc:  # noqa: BLE001
        log.warning("session.reap_cancelled_failed", err=str(exc))
    cutoff = _now() - timedelta(seconds=settings.recorder_orphan_stale_seconds)
    edge_stale_secs = max(
        45, int(getattr(settings, "edge_node_heartbeat_timeout_seconds", 45) or 45) + 10
    )
    edge_cutoff = _now() - timedelta(seconds=edge_stale_secs)
    has_recording_file = exists(
        select(RecordingFile.id).where(
            RecordingFile.session_id == RecordingSession.id,
            or_(
                RecordingFile.storage_key.like("%/index.m3u8"),
                RecordingFile.format == "mp4",
            ),
        )
    )
    stale_predicate = or_(
        and_(
            or_(RecordingSession.worker_id.is_(None), RecordingSession.worker_id == WORKER_ID),
            or_(
                RecordingSession.heartbeat_at.is_(None),
                RecordingSession.heartbeat_at < cutoff,
            ),
        ),
        and_(
            RecordingSession.worker_id.is_not(None),
            RecordingSession.worker_id != WORKER_ID,
            or_(
                RecordingSession.heartbeat_at.is_(None),
                RecordingSession.heartbeat_at < edge_cutoff,
            ),
        ),
    )
    # Retained edge sessions (finalizing + phase="retrying") hold the only
    # copy of their tail segments on the node's disk, and older edge workers
    # do not list them in heartbeat active_session_ids, so their session
    # heartbeat goes stale while the node itself is alive and its retained
    # sweeper (120s cadence) is still flushing. Stealing such a session here
    # makes the node terminal-reject and delete the tail. Protect it while
    # the owning node's own heartbeat is fresh; once the node truly dies,
    # last_heartbeat_at ages past edge_cutoff and salvage proceeds as before.
    retained_protected = and_(
        RecordingSession.status == "finalizing",
        RecordingSession.phase == "retrying",
        RecordingSession.worker_id.is_not(None),
        RecordingSession.worker_id != WORKER_ID,
        exists(
            select(WorkerNode.id).where(
                WorkerNode.node_name == RecordingSession.worker_id,
                WorkerNode.last_heartbeat_at.is_not(None),
                WorkerNode.last_heartbeat_at >= edge_cutoff,
            )
        ),
    )
    async with session_scope() as session:
        rows = (await session.execute(
            select(RecordingSession).where(
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                stale_predicate,
                ~retained_protected,
                ~has_recording_file,
            )
        )).scalars().all()
        ids = [row.id for row in rows if row.id not in running_session_ids]
    for session_id in ids:
        dead_worker_id: str | None = None
        was_stop_requested = False
        was_failover_phase = False
        async with session_scope() as session:
            # Doc nguoi so huu GOC TRUOC khi claim: neu doc sau thi worker_id
            # da bi ghi đe bang WORKER_ID cua chinh minh va nhanh auto-failover
            # (worker_id != WORKER_ID) tro thanh dead code -- moi phien edge
            # worker bi lat se bi danh dau "failed" thay vi duoc ghi lai de
            # ghi tiep. Dat lai "failover_reassigned" de mot lan lat khong bi
            # ghi lai vo han neu khong node nao nhan duoc job.
            prior = await session.get(RecordingSession, session_id)
            if prior is not None:
                dead_worker_id = prior.worker_id
                was_stop_requested = bool(prior.stop_requested)
                was_failover_phase = prior.phase == "failover_reassigned"
            # Edge-owned sessions with no local parts must NOT be claimed by
            # overwriting worker_id/heartbeat here: salvage CAS requires the
            # original owner + stale heartbeat, and overwriting first would
            # steal ownership from a node that later returns to upload its
            # tail. Only verify the row still matches; salvage lease is the
            # cross-process guard. Local-parts/local sessions keep the
            # conditional ownership claim below.
            is_edge_owned = bool(dead_worker_id and dead_worker_id != WORKER_ID)
            sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
            has_parts = os.path.isdir(sdir) and (
                any(f.endswith((".mkv", ".ts", ".m4s")) for f in os.listdir(sdir))
                or bool(supervisor.playlist_segment_names(sdir))
            )
            if is_edge_owned and not has_parts:
                still = (
                    await session.execute(
                        select(RecordingSession.id).where(
                            RecordingSession.id == session_id,
                            RecordingSession.status.in_(
                                ("claimed", "recording", "finalizing")
                            ),
                            stale_predicate,
                            ~retained_protected,
                            ~has_recording_file,
                        )
                    )
                ).scalar_one_or_none()
                if still is None:
                    continue
            else:
                # Conditional ownership prevents two sweeps from finalizing
                # the same row. A fresh heartbeat makes it invisible later.
                claimed = await session.execute(
                    update(RecordingSession)
                    .where(
                        RecordingSession.id == session_id,
                        RecordingSession.status.in_(
                            ("claimed", "recording", "finalizing")
                        ),
                        stale_predicate,
                        ~retained_protected,
                        ~has_recording_file,
                    )
                    .values(worker_id=WORKER_ID, heartbeat_at=_now())
                )
                if claimed.rowcount != 1:
                    continue
        # Recoverable footage is either legacy .mkv parts or HLS .ts segments.
        # Missing the .ts case here would fail every crashed HLS session even
        # though its segments are sitting on disk, fully playable.
        # Khong duoc chi nhin vao file .ts tren dia: streaming upload xoa
        # segment ngay sau khi day len Telegram, nen mot phien da ghi duoc
        # hang chuc phut co the chi con lai moi index.m3u8. Neu bo sot truong
        # hop do thi worker khoi dong lai se danh hong phien va vut toan bo
        # thuoc phim da nam an toan tren archive tier.
        if has_parts:
            await _set_status(session_id, "finalizing", ended=True)
            await _enqueue_finalize(settings, session_id)
            orphans_recovered_total.labels(outcome="finalized").inc()
            log.info("orphan.finalized", session_id=str(session_id))
            continue
        if dead_worker_id and dead_worker_id != WORKER_ID:
            from apps.postprocess_worker.edge_salvage import salvage_edge_session

            salvaged = False
            try:
                salvaged = await salvage_edge_session(
                    session_id,
                    reason=f"recovered after edge node {dead_worker_id} disconnect",
                    spawn_continuation=not was_stop_requested,
                )
            except Exception as exc:  # noqa: BLE001
                log.warning(
                    "orphan.edge_salvage_failed",
                    session_id=str(session_id),
                    dead_worker=dead_worker_id,
                    err=str(exc),
                )
            if salvaged:
                orphans_recovered_total.labels(outcome="finalized").inc()
                log.warning(
                    "orphan.edge_salvaged_and_split",
                    session_id=str(session_id),
                    dead_worker=dead_worker_id,
                )
                continue
            if not was_stop_requested and not was_failover_phase:
                # Remote Edge Worker dropped before uploading any segments:
                # re-dispatch to pending ONCE so Master or another healthy node resumes.
                async with session_scope() as session:
                    # CAS: only redispatch while this sweep still owns the
                    # row (salvage may have raced a live owner returning).
                    result = await session.execute(
                        update(RecordingSession)
                        .where(
                            RecordingSession.id == session_id,
                            RecordingSession.worker_id == dead_worker_id,
                            RecordingSession.status.in_(
                                ("claimed", "recording", "finalizing")
                            ),
                            stale_predicate,
                            ~has_recording_file,
                        )
                        .values(
                            status="pending",
                            worker_id=None,
                            heartbeat_at=_now(),
                            phase="failover_reassigned",
                        )
                    )
                    redispatched = (result.rowcount or 0) == 1
                if not redispatched:
                    continue
                orphans_recovered_total.labels(outcome="redispatched").inc()
                log.warning(
                    "orphan.auto_failover_redispatch",
                    session_id=str(session_id),
                    dead_worker=dead_worker_id,
                )
                continue

        async with session_scope() as session:
            # CAS fail: never flip a session another owner has since claimed
            # or completed while salvage was running. Edge-owned rows were
            # not claimed above, so they must still be heartbeat-stale;
            # locally claimed rows carry our fresh heartbeat instead.
            fail_conditions = [
                RecordingSession.id == session_id,
                RecordingSession.worker_id
                == (dead_worker_id if dead_worker_id else WORKER_ID),
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                ~has_recording_file,
            ]
            if dead_worker_id and dead_worker_id != WORKER_ID:
                fail_conditions.append(stale_predicate)
            result = await session.execute(
                update(RecordingSession).where(*fail_conditions)
                .values(
                    status="failed",
                    phase="failed",
                    error_message="orphaned: no local segments after crash",
                    ended_at=_now(),
                )
            )
            failed = (result.rowcount or 0) == 1
        if not failed:
            continue
        orphans_recovered_total.labels(outcome="failed").inc()
        log.info("orphan.failed", session_id=str(session_id))


async def run() -> None:
    global _edge_count_cache, _disk_free_cache, _ffmpeg_semaphore
    configure_logging()
    settings = get_settings()
    # Fresh caches on every worker start (also keeps in-process tests isolated).
    _edge_count_cache = None
    _disk_free_cache = None
    _ffmpeg_semaphore = None
    registry = await build_registry()
    await recover_orphans(settings)
    log.info("recorder.start", worker_id=WORKER_ID, platforms=registry.codes())
    running: dict[asyncio.Task, uuid.UUID] = {}
    async def orphan_sweeper() -> None:
        while True:
            await asyncio.sleep(_ORPHAN_SWEEP_INTERVAL_SECONDS)
            try:
                await recover_orphans(settings, set(running.values()))
            except Exception as exc:  # noqa: BLE001
                log.error("orphan.sweep_error", err=str(exc))
    sweep = asyncio.create_task(orphan_sweeper())
    # Mot task duy nhat doc cot stop_requested cho TAT CA phien dang chay va
    # cap nhat _stop_flags. Neu khong khoi dong no thi _stop_flags vinh vien
    # rong -> stop_check() luon False -> nut Stop tren giao dien khong co tac
    # dung nao, phien chi ket thuc khi stream tu tat.
    stopper = asyncio.create_task(
        _stop_watcher(running, settings.recorder_stop_poll_seconds)
    )
    heartbeater = asyncio.create_task(
        _heartbeat_watcher(running, settings.recorder_heartbeat_interval_seconds)
    )
    claim_errors = 0
    try:
        while True:
            try:
                # Phai SUA TAI CHO, khong duoc gan lai. _stop_watcher giu tham chieu
                # toi chinh doi tuong dict nay; gan lai se khien no doc mai mot ban
                # sao cu va khong bao gio thay phien moi.
                _prune_finished(running)
                low_disk = (
                    await _free_disk_gb_cached(settings.recorder_local_scratch_dir)
                    < settings.recorder_min_free_disk_gb
                )
                idle = not running
                if len(running) >= settings.recorder_max_concurrent_sessions or low_disk:
                    # Idle (no active recordings) is the common state on a single-user
                    # box: poll slowly instead of hammering SQLite/disk 43k times/day.
                    claim_errors = 0
                    await wait_session_opened_or_timeout(
                        _CLAIM_IDLE_SLEEP_SECONDS if idle else 2
                    )
                    continue
                async with session_scope() as session:
                    session_id = await claim_session(session)
                claim_errors = 0
                if session_id is None:
                    # A-R2: wake immediately when the poller (same process)
                    # opens a session; otherwise keep the timed poll so
                    # sessions created by other processes are still claimed.
                    await wait_session_opened_or_timeout(
                        _CLAIM_IDLE_SLEEP_SECONDS if idle else 2
                    )
                    continue
                task = asyncio.create_task(run_session(registry, settings, session_id))
                running[task] = session_id
            except asyncio.CancelledError:
                # Shutdown that su: chi duong nay moi vao finally huy session.
                raise
            except Exception as exc:  # noqa: BLE001
                # Loi transient (DB/disk check/claim) khong duoc giet vong lap
                # hay huy cac phien dang ghi: log, backoff co tran, thu lai.
                claim_errors += 1
                backoff = _claim_backoff_seconds(claim_errors)
                log.error(
                    "recorder.claim_loop_error",
                    err=str(exc),
                    error_type=type(exc).__name__,
                    consecutive_errors=claim_errors,
                    backoff_seconds=backoff,
                    running_sessions=len(running),
                )
                await asyncio.sleep(backoff)
    finally:
        sweep.cancel()
        stopper.cancel()
        heartbeater.cancel()
        tasks = list(running.keys())
        for task in tasks:
            task.cancel()
            _stop_flags.discard(running[task])
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(sweep, stopper, heartbeater, return_exceptions=True)
        try:
            from apps.recorder_worker.transmuxer import shutdown_daemon

            await shutdown_daemon()
        except Exception as exc:  # noqa: BLE001
            log.warning("recorder.transmuxer_shutdown_failed", err=str(exc))
        await registry.close()


if __name__ == "__main__":
    from packages.core.signals import run_with_graceful_shutdown

    asyncio.run(run_with_graceful_shutdown(run))

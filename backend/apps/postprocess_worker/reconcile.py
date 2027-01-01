"""Finalize retry sweeper (backend-agnostic) + Telegram object repair.

Hai trach nhiem, hai nhip:
- sweep_finalize_retries_once(): quet moi finalize_retry_sweep_interval_seconds
  (mac dinh 30s) cac session finalizing den han next_retry_at (lich retry
  BEN VUNG do finalize.py persist) hoac lease da chet (progress NULL/stale,
  next_retry_at NULL -- crash truoc khi kip persist / row cu), bat ke storage
  backend. Day la duong cuu duy nhat can thiet sau restart/queue-day/cancel.
- _telegram_object_repair_once(): tu chua lanh upload Telegram hong, chi khi
  backend=telegram, nhip telegram_reconcile_interval_seconds (mac dinh 900s).

Ten telegram_reconcile_loop giu nguyen de khong vo import o worker/main.py.
"""
from __future__ import annotations

import asyncio
import os
import time
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import and_, case, func, or_, select

from apps.postprocess_worker.finalize import (
    hls_segments,
    playlist_segments,
    storage_upload_complete,
)
from apps.postprocess_worker.notify import dispatch_event
from apps.postprocess_worker.progress import fail_session
from apps.worker.queue import finalize_queue
from packages.core.domain import EventType
from packages.core.logging import _mask_string, get_logger
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingFile, RecordingSession, Target, TelegramObject
from packages.db.session import session_scope, write_session_scope
from packages.storage import get_storage

log = get_logger("postprocess")

# Setting moi (getattr + default, luong config se khai bao chinh thuc):
#   finalize_retry_sweep_interval_seconds (mac dinh 30)
#   telegram_reconcile_interval_seconds   (mac dinh 900)
DEFAULT_SWEEP_INTERVAL_SECONDS = 30.0
DEFAULT_TELEGRAM_REPAIR_INTERVAL_SECONDS = 900.0
_SWEEP_BATCH_LIMIT = 200


def _as_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def finalize_sweep_decision(
    *,
    status: str,
    next_retry_at: datetime | None,
    progress_updated_at: datetime | None,
    reference_at: datetime | None,
    now: datetime,
    stale_seconds: float,
    max_finalizing_hours: float,
) -> str:
    """Pure predicate for one finalizing session: enqueue / give_up / skip.

    - Lease tuoi (progress moi hon stale window) -> skip, ke ca next_retry_at
      da den han: attempt dang chay so huu session, claim CAS cung se tu choi.
      Chi khi lease da nha (progress NULL) hoac chet (stale) moi xet tiep.
    - next_retry_at o tuong lai -> skip: ton trong flood-wait retry_after /
      backoff, khong requeue truoc han.
    - Qua tran finalize_max_finalizing_hours (tinh tu ended_at/created_at)
      -> give_up de nha target khoi partial unique index.
    - Con lai (next_retry_at den han, hoac NULL + lease NULL/stale) -> enqueue.
    """
    if status != "finalizing":
        return "skip"
    now_utc = _as_utc(now) or datetime.now(UTC)
    progress_utc = _as_utc(progress_updated_at)
    if progress_utc is not None and progress_utc >= now_utc - timedelta(
        seconds=max(0.0, float(stale_seconds))
    ):
        return "skip"
    # Give-up ceiling beats a future retry schedule (flood retry_after can
    # push next_retry_at past the ceiling); a fresh lease above still skips.
    reference_utc = _as_utc(reference_at)
    if reference_utc is not None and max_finalizing_hours > 0:
        age_hours = (now_utc - reference_utc).total_seconds() / 3600.0
        if age_hours >= float(max_finalizing_hours):
            return "give_up"
    retry_utc = _as_utc(next_retry_at)
    if retry_utc is not None and retry_utc > now_utc:
        return "skip"
    return "enqueue"


def _has_local_recoverable_footage(scratch_root: str, sid: uuid.UUID) -> bool:
    sdir = os.path.join(scratch_root, str(sid))
    if not os.path.isdir(sdir):
        return False
    if hls_segments(sdir) or playlist_segments(sdir):
        return True
    try:
        return any(f.endswith(".mkv") and f.startswith("part_") for f in os.listdir(sdir))
    except OSError:
        return False


async def sweep_finalize_retries_once(settings=None) -> int:
    """Enqueue due/stale finalize retries for ANY storage backend.

    Returns the number of jobs enqueued. next_retry_at is deliberately NOT
    cleared on enqueue (claim_finalize clears it): if the queued job is lost
    to a restart before it runs, the next sweep simply enqueues it again,
    and queue dedup + claim CAS prevent parallel runs meanwhile.
    """
    settings = settings or get_settings()
    now = datetime.now(UTC)
    stale_seconds = float(getattr(settings, "finalize_retry_stale_seconds", 300.0))
    stale_cutoff = now - timedelta(seconds=stale_seconds)
    orphan_cutoff = now - timedelta(
        seconds=float(getattr(settings, "recorder_orphan_stale_seconds", 120.0))
    )
    max_hours = float(getattr(settings, "finalize_max_finalizing_hours", 12.0))

    async with session_scope() as session:
        stmt_ses = (
            select(
                RecordingSession.id,
                Platform.code,
                Target.external_username,
                RecordingSession.status,
                RecordingSession.next_retry_at,
                RecordingSession.progress_updated_at,
                RecordingSession.ended_at,
                RecordingSession.created_at,
                RecordingSession.retry_count,
                RecordingSession.target_id,
            )
            .join(Target, Target.id == RecordingSession.target_id)
            .join(Platform, Platform.id == Target.platform_id)
            .outerjoin(
                RecordingFile,
                and_(
                    RecordingFile.session_id == RecordingSession.id,
                    or_(
                        RecordingFile.storage_key.like("%/index.m3u8"),
                        RecordingFile.format == "mp4",
                    ),
                ),
            )
            .where(
                RecordingFile.id.is_(None),
                or_(
                    and_(
                        RecordingSession.status == "finalizing",
                        # Lease da nha (NULL) hoac chet (stale); lease tuoi
                        # khong bao gio bi quet.
                        or_(
                            RecordingSession.progress_updated_at.is_(None),
                            RecordingSession.progress_updated_at < stale_cutoff,
                        ),
                        # Den han retry, hoac chua co lich (crash truoc khi
                        # persist / row cu truoc migration 0036).
                        or_(
                            RecordingSession.next_retry_at.is_(None),
                            RecordingSession.next_retry_at <= now,
                        ),
                    ),
                    and_(
                        RecordingSession.status.in_(["claimed", "recording"]),
                        or_(
                            RecordingSession.heartbeat_at.is_(None),
                            RecordingSession.heartbeat_at < orphan_cutoff,
                        ),
                    ),
                    # Over-ceiling finalizing rows must reach the give_up
                    # decision even when next_retry_at is in the future or
                    # progress is fresh (decision still skips fresh leases).
                    and_(
                        RecordingSession.status == "finalizing",
                        func.coalesce(
                            RecordingSession.ended_at, RecordingSession.created_at
                        )
                        < now - timedelta(hours=max_hours),
                    ),
                ),
            )
            .order_by(
                # Due finalizing retries first so skip-only candidates
                # (claimed/recording without scratch) cannot starve the
                # batch; then oldest schedule first.
                case(
                    (
                        and_(
                            RecordingSession.status == "finalizing",
                            RecordingSession.next_retry_at.is_not(None),
                            RecordingSession.next_retry_at <= now,
                        ),
                        0,
                    ),
                    (RecordingSession.status == "finalizing", 1),
                    else_=2,
                ).asc(),
                func.coalesce(
                    RecordingSession.next_retry_at,
                    RecordingSession.progress_updated_at,
                    RecordingSession.created_at,
                ).asc(),
            )
            .limit(_SWEEP_BATCH_LIMIT)
        )
        res_ses = await session.execute(stmt_ses)
        candidate_sessions = [tuple(row) for row in res_ses.all()]

    if not candidate_sessions:
        return 0

    storage = None  # lazy: chi tao khi can kiem tra upload completeness
    enqueued_count = 0
    for (
        sid,
        platform_code,
        username,
        status,
        next_retry_at,
        progress_updated_at,
        ended_at,
        created_at,
        retry_count,
        target_id,
    ) in candidate_sessions:
        if status == "finalizing":
            decision = finalize_sweep_decision(
                status=status,
                next_retry_at=next_retry_at,
                progress_updated_at=progress_updated_at,
                reference_at=ended_at or created_at,
                now=now,
                stale_seconds=stale_seconds,
                max_finalizing_hours=max_hours,
            )
            if decision == "skip":
                continue
            if decision == "give_up":
                # Qua tran finalizing: danh failed (fencing theo retry_count
                # snapshot) de nha target; footage tren storage/scratch van
                # con cho cuu thu cong.
                applied = await fail_session(
                    sid,
                    f"finalize exceeded {max_hours:.0f}h finalizing window;"
                    " target released for new sessions",
                    attempt=int(retry_count or 0),
                )
                log.error(
                    "reconcile.finalize_give_up",
                    session_id=str(sid),
                    applied=applied,
                    retry_count=retry_count,
                )
                if applied:
                    try:
                        await dispatch_event(
                            EventType.RECORDING_FAILED.value,
                            target_id,
                            {
                                "session_id": str(sid),
                                "error": "finalize finalizing window exceeded",
                            },
                        )
                    except Exception as exc:  # noqa: BLE001
                        log.warning(
                            "reconcile.give_up_notify_failed",
                            session_id=str(sid),
                            err=str(exc),
                        )
                continue

        base = f"{platform_code}/{username}/{sid}"
        has_scratch = await asyncio.to_thread(
            _has_local_recoverable_footage, settings.recorder_local_scratch_dir, sid
        )
        # Edge-worker sessions have no local scratch on Master; let
        # recover_orphans() + salvage_edge_session() handle them instead
        # of failing them here with "no segments to finalize".
        if status in ("claimed", "recording") and not has_scratch:
            continue
        # finalizing: requeue when archive upload finished OR recoverable
        # local scratch remains (storage_upload_complete tra True cho
        # local/S3, chi Telegram moi co the chua hoan tat).
        if status == "finalizing" and not has_scratch:
            if storage is None:
                storage = get_storage(settings)
            if not await storage_upload_complete(storage, base):
                continue

        pushed = await finalize_queue.put_unique("finalize", str(sid))
        if pushed:
            enqueued_count += 1
            log.info(
                "reconcile.requeued_finalize",
                session_id=str(sid),
                status=status,
                backend=settings.storage_backend,
            )
        elif finalize_queue.is_held("finalize", str(sid)):
            # Da co ban sao queued/running: dung y do dedup, khong can lam gi.
            log.debug("reconcile.requeue_already_queued", session_id=str(sid))
        else:
            # Queue day: next_retry_at van den han trong DB, luot sweep sau
            # (~30s) se thu lai -- day la duong cuu queue-full.
            log.warning(
                "reconcile.requeue_queue_full_will_retry",
                session_id=str(sid),
                next_retry_at=next_retry_at.isoformat() if next_retry_at else None,
            )

    if enqueued_count > 0:
        log.info("reconcile.requeued_finalize_summary", count=enqueued_count)
    return enqueued_count


async def _telegram_object_repair_once(settings) -> None:
    """Tu chua lanh cac TelegramObject upload hong (chi backend telegram)."""
    storage = get_storage(settings)
    async with session_scope() as session:
        stmt = select(TelegramObject).where(
            TelegramObject.state.in_(["pending", "uploading", "failed"]),
            TelegramObject.attempts < 10,
            or_(
                TelegramObject.last_error.is_(None),
                TelegramObject.last_error != "Scratch file lost",
            ),
        )
        res = await session.execute(stmt)
        failed_objects = res.scalars().all()

    for obj in failed_objects:
        # 2 scheme key: master "<platform>/<user>/<sid>/<file>"
        # và edge "<sid>/<file>". Parse từ cuối để đúng cả 2.
        key_parts = obj.storage_key.split("/")
        if len(key_parts) < 2:
            continue
        session_id = key_parts[-2]
        filename = key_parts[-1]
        try:
            uuid.UUID(session_id)
        except ValueError:
            continue
        scratch_dir = os.path.join(settings.recorder_local_scratch_dir, session_id)
        scratch_path = os.path.join(scratch_dir, filename)

        if await asyncio.to_thread(os.path.isfile, scratch_path):
            log.info("telegram.reconcile.retry_upload", key=obj.storage_key, path=scratch_path)
            try:
                # Resolve per-user credentials y het cac upload path khac
                # (nodes.py claim, finalize.py): neu khong, segment that bai
                # cua user co channel rieng se bi day len channel mac dinh
                # he thong, ban ghi bi chia chat 2 noi va playback 404.
                from packages.db.storage_routing import get_session_storage_credentials

                async with session_scope() as cred_session:
                    chat_id, bot_token = await get_session_storage_credentials(
                        cred_session, uuid.UUID(session_id)
                    )
                await storage.upload_file(
                    scratch_path,
                    obj.storage_key,
                    obj.content_type,
                    chat_id=chat_id,
                    bot_token=bot_token,
                )
            except Exception as e:
                log.error("telegram.reconcile.upload_failed", key=obj.storage_key, error=str(e))
                # Generic fallback for storage implementations/errors that
                # do not update TelegramObject accounting themselves.
                # Skip if upload_file already bumped attempts (avoids double count).
                try:
                    # Read-then-write ngan: BEGIN IMMEDIATE tranh BUSY_SNAPSHOT.
                    async with write_session_scope() as err_session:
                        db_obj = (
                            await err_session.execute(
                                select(TelegramObject).where(TelegramObject.id == obj.id)
                            )
                        ).scalar_one_or_none()
                        if db_obj is not None and (db_obj.attempts or 0) == (obj.attempts or 0):
                            db_obj.state = "failed"
                            db_obj.attempts = (db_obj.attempts or 0) + 1
                            db_obj.last_error = _mask_string(str(e))[:500]
                            err_session.add(db_obj)
                except Exception as rec_exc:  # noqa: BLE001
                    log.warning(
                        "telegram.reconcile.record_failure_failed",
                        key=obj.storage_key,
                        error=str(rec_exc),
                    )
        else:
            log.warning("telegram.reconcile.scratch_lost", key=obj.storage_key)
            async with write_session_scope() as session:
                stmt_update = select(TelegramObject).where(TelegramObject.id == obj.id)
                res_update = await session.execute(stmt_update)
                db_obj = res_update.scalar_one_or_none()
                if db_obj:
                    db_obj.state = "failed"
                    db_obj.last_error = "Scratch file lost"
                    session.add(db_obj)


async def telegram_reconcile_loop() -> None:
    """Sweeper finalize (moi backend) + sua upload Telegram (chi telegram).

    Khong park khi backend khac Telegram nua: retry finalize durable can
    sweeper o moi backend. Vong lap khong bao gio return sach (supervisor
    restart ngay -> spin CPU); loi tung luot duoc log va lap tiep.
    """
    settings = get_settings()
    sweep_interval = max(
        1.0,
        float(
            getattr(
                settings,
                "finalize_retry_sweep_interval_seconds",
                DEFAULT_SWEEP_INTERVAL_SECONDS,
            )
        ),
    )
    repair_interval = max(
        sweep_interval,
        float(
            getattr(
                settings,
                "telegram_reconcile_interval_seconds",
                DEFAULT_TELEGRAM_REPAIR_INTERVAL_SECONDS,
            )
        ),
    )
    is_telegram = settings.storage_backend == "telegram"
    log.info(
        "reconcile.loop_start",
        backend=settings.storage_backend,
        sweep_interval_seconds=sweep_interval,
        telegram_repair=is_telegram,
    )
    last_repair_at: float | None = None
    while True:
        try:
            await sweep_finalize_retries_once(settings)
        except Exception as exc:  # noqa: BLE001
            log.error("reconcile.finalize_sweep_error", err=str(exc))
        if is_telegram and (
            last_repair_at is None or time.monotonic() - last_repair_at >= repair_interval
        ):
            last_repair_at = time.monotonic()
            try:
                await _telegram_object_repair_once(settings)
            except Exception as exc:  # noqa: BLE001
                log.error("telegram.reconcile.error", err=str(exc))
        await asyncio.sleep(sweep_interval)

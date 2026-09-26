"""Telegram reconcile loop: tu chua lanh upload hong + requeue finalize lo.

Tach khoi jobs.py: day la vong lap doc lap chay 15 phut/l MOT, khong lien quan
den queue consumer (postprocess_loop) ngoai viec dua lai job.
"""
from __future__ import annotations

import asyncio
import os
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import and_, or_, select

from apps.postprocess_worker.finalize import storage_upload_complete
from apps.worker.queue import finalize_queue
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingFile, RecordingSession, Target, TelegramObject
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("postprocess")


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
                        Target.external_username,
                        RecordingSession.status,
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
                candidate_sessions = [(row[0], row[1], row[2], row[3]) for row in res_ses.all()]

            requeue_ids = []
            storage = get_storage(settings)
            for sid, platform_code, username, status in candidate_sessions:
                base = f"{platform_code}/{username}/{sid}"
                # finalizing: chỉ requeue khi archive đã đủ (tránh finalize
                # thiếu segment). claimed/recording stale (recorder crash khi
                # footage còn nằm trên scratch, chưa up object nào):
                # luôn requeue, finalize_session tự fail "no segments" nếu rỗng.
                # status lấy chung từ query ngoài — không mở thêm session/connection
                # cho mỗi candidate (N+1 query cũ).
                if status == "finalizing":
                    if not await storage_upload_complete(storage, base):
                        continue
                requeue_ids.append(sid)

            if requeue_ids:
                enqueued_count = 0
                for sid in requeue_ids:
                    pushed = await finalize_queue.put_unique("finalize", str(sid))
                    if pushed:
                        enqueued_count += 1
                        log.info("reconcile.requeued_finalize", session_id=str(sid))
                if enqueued_count > 0:
                    log.info("reconcile.requeued_finalize_summary", count=enqueued_count)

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

                if os.path.isfile(scratch_path):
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

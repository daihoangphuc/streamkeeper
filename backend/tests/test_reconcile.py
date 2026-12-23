"""Regression tests for Telegram reconciliation loop."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from sqlalchemy import delete

from apps.postprocess_worker import reconcile
from apps.postprocess_worker.reconcile import telegram_reconcile_loop
from apps.worker.queue import finalize_queue
from packages.core.settings import get_settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    while not finalize_queue.empty():
        try:
            finalize_queue.get_nowait()
            finalize_queue.task_done()
        except Exception:
            break
    finalize_queue._queued.clear()

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


@pytest.mark.asyncio
async def test_reconcile_requeues_finalize_when_upload_complete(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id
        session.add(
            TelegramObject(
                storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
                size_bytes=100,
                sha256="some_sha",
                content_type="application/x-mpegURL",
                state="uploaded",
                file_id="file_123",
                message_id=456,
                chat_id="-1001234567890",
            )
        )
        await session.commit()

    original_sleep = asyncio.sleep

    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_does_not_requeue_when_recording_file_exists(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id
        session.add(
            RecordingFile(
                session_id=rec_session.id,
                storage_key=f"recordings/{rec_session.id}/index.m3u8",
                format="hls",
                state="active",
            )
        )
        session.add(
            TelegramObject(
                storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
                size_bytes=100,
                sha256="some_sha",
                content_type="application/x-mpegURL",
                state="uploaded",
                file_id="file_123",
                message_id=456,
                chat_id="-1001234567890",
            )
        )
        await session.commit()

    original_sleep = asyncio.sleep

    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_skips_live_recording_session(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(
            target_id=target.id,
            status="recording",
            heartbeat_at=datetime.now(UTC) - timedelta(seconds=10),
        )
        session.add(rec_session)
        await session.flush()

        session_id = rec_session.id
        session.add(
            TelegramObject(
                storage_key=f"{platform.code}/{target.external_username}/{session_id}/index.m3u8",
                size_bytes=100,
                sha256="some_sha",
                content_type="application/x-mpegURL",
                state="uploaded",
                file_id="file_123",
                message_id=456,
                chat_id="-1001234567890",
            )
        )
        await session.commit()

    original_sleep = asyncio.sleep

    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_skips_session_with_no_objects(monkeypatch) -> None:
    await _setup_db()

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")

    async with session_scope() as session:
        platform = Platform(code=f"p_{uuid4().hex[:6]}", display_name="Platform", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        target = Target(platform_id=platform.id, external_username=f"chan_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()

        rec_session = RecordingSession(target_id=target.id, status="finalizing")
        session.add(rec_session)
        await session.commit()
        session_id = rec_session.id

    original_sleep = asyncio.sleep

    async def mock_sleep(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", mock_sleep)

    try:
        await telegram_reconcile_loop()
    except asyncio.CancelledError:
        pass

    assert ("finalize", str(session_id)) not in finalize_queue._queued


@pytest.mark.asyncio
async def test_reconcile_does_not_repeat_warning_for_permanently_lost_scratch(monkeypatch, tmp_path) -> None:
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "telegram_bot_token", "123456:ABC-DEF")
    monkeypatch.setattr(settings, "telegram_chat_id", "-1001234567890")
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    async with session_scope() as session:
        await session.execute(delete(TelegramObject))
        session.add(
            TelegramObject(
                id=uuid4(),
                storage_key=f"{uuid4()}/seg_00001.ts",
                size_bytes=188,
                content_type="video/mp2t",
                state="failed",
                attempts=0,
                last_error="Scratch file lost",
            )
        )

    warning_events: list[str] = []
    monkeypatch.setattr(reconcile.log, "warning", lambda event, **_kwargs: warning_events.append(event))

    original_sleep = asyncio.sleep

    async def cancel_after_one_pass(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", cancel_after_one_pass)
    with pytest.raises(asyncio.CancelledError):
        await reconcile.telegram_reconcile_loop()

    assert "telegram.reconcile.scratch_lost" not in warning_events


@pytest.mark.asyncio
async def test_reconcile_records_failure_for_storage_exception(monkeypatch, tmp_path) -> None:
    """A storage failure must bump attempts/last_error so the loop stops retrying forever."""
    await _setup_db()
    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", str(tmp_path))

    session_id = uuid4()
    scratch_dir = tmp_path / str(session_id)
    scratch_dir.mkdir(parents=True)
    (scratch_dir / "seg_00066.ts").write_bytes(b"x")

    async with session_scope() as session:
        await session.execute(delete(TelegramObject))
        obj = TelegramObject(
            id=uuid4(),
            storage_key=f"{session_id}/seg_00066.ts",
            size_bytes=36,
            content_type="video/mp2t",
            state="uploading",
            attempts=0,
            last_error=None,
        )
        session.add(obj)
        obj_id = obj.id

    class _FailingStorage:
        async def upload_file(self, *args, **kwargs):
            raise RuntimeError("cannot split segment below Telegram limit")

    monkeypatch.setattr(reconcile, "get_storage", lambda _settings: _FailingStorage())

    original_sleep = asyncio.sleep

    async def cancel_after_one_pass(delay):
        if delay == 15 * 60:
            raise asyncio.CancelledError()
        await original_sleep(delay)

    monkeypatch.setattr("asyncio.sleep", cancel_after_one_pass)
    with pytest.raises(asyncio.CancelledError):
        await reconcile.telegram_reconcile_loop()

    async with session_scope() as session:
        row = await session.get(TelegramObject, obj_id)
        assert row is not None
        assert row.state == "failed"
        assert row.attempts == 1
        assert "cannot split segment" in (row.last_error or "")

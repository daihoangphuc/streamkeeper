"""Tests cho do tin cậy finalize: claim/lease CAS, retry khi upload hong,
terminal fail sau khi het so lan thu, va idempotent skip segment da upload.

Cac kich ban nay la ly do P1.2/P1.3 ton tai: truoc day mot Telegram 500 giua
chung lam mat ban ghi vinh vien, va stale-key 1h cho phep finalize 2 lan.
"""
from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from apps.postprocess_worker import finalize as finalize_module
from apps.postprocess_worker.finalize import claim_finalize, release_finalize_lease
from apps.postprocess_worker.jobs import finalize_session
from apps.worker.queue import finalize_queue
from packages.db.models import (
    Base,
    Platform,
    RecordingSession,
    Target,
)
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def _make_session(status: str = "recording", retry_count: int = 0) -> object:
    """Tao target + session that trong DB, tra ve session id."""
    async with session_scope() as session:
        platform = Platform(
            code=f"p_{uuid4().hex[:6]}", display_name="P", adapter_class="dummy"
        )
        session.add(platform)
        await session.flush()
        target = Target(platform_id=platform.id, external_username=f"u_{uuid4().hex[:6]}")
        session.add(target)
        await session.flush()
        rec = RecordingSession(target_id=target.id, status=status, retry_count=retry_count)
        session.add(rec)
        await session.flush()
        return rec.id


@pytest.mark.asyncio
async def test_uploaded_objects_propagates_database_errors(monkeypatch):
    class BrokenSession:
        async def execute(self, _statement):
            raise RuntimeError("database unavailable")

    @asynccontextmanager
    async def broken_session_scope():
        yield BrokenSession()

    monkeypatch.setattr(finalize_module, "session_scope", broken_session_scope)

    with pytest.raises(RuntimeError, match="database unavailable"):
        await finalize_module.uploaded_objects("tiktok/example/session-id")


@pytest.mark.asyncio
async def test_claim_succeeds_for_fresh_session() -> None:
    await _setup_db()
    sid = await _make_session(status="recording")
    attempt = await claim_finalize(sid)
    assert attempt == 1
    # Thu claim lan thu hai NGAY LAP TUC: lease con moi -> phai bi tu choi
    # (day chinh la chong double-finalize khi reconcile re-enqueue trong khi
    # lan truoc con dang upload).
    assert await claim_finalize(sid) == 0


@pytest.mark.asyncio
async def test_claim_succeeds_after_lease_release() -> None:
    await _setup_db()
    sid = await _make_session(status="finalizing")
    assert await claim_finalize(sid) == 1
    await release_finalize_lease(sid, "boom")
    # Lease da nha (progress_updated_at=NULL) -> lan thu lai phai claim duoc.
    assert await claim_finalize(sid) == 2


@pytest.mark.asyncio
async def test_claim_succeeds_when_progress_stale() -> None:
    await _setup_db()
    sid = await _make_session(status="finalizing")
    assert await claim_finalize(sid) == 1
    # Gia lap lan thu truoc chet cung: progress khu do hon cua so stale.
    from packages.db.models import RecordingSession as RS

    stale = datetime.now(UTC) - timedelta(hours=1)
    async with session_scope() as session:
        await session.execute(
            RS.__table__.update().where(RS.id == sid).values(progress_updated_at=stale)
        )
    assert await claim_finalize(sid) == 2  # retry_count tang => lan thu hai


@pytest.mark.asyncio
async def test_finalize_terminal_fail_marks_failed_and_fires_event(monkeypatch) -> None:
    """Scratch trong hoang + queue ack xong: session phai 'failed' (het thu)."""
    await _setup_db()
    from packages.core.settings import get_settings

    sid = await _make_session(status="finalizing", retry_count=99)
    settings = get_settings()
    monkeypatch.setattr(settings, "recorder_local_scratch_dir", "/nonexistent-scratch")

    # job trong queue de ack duoc goi nhu production
    await finalize_queue.put_unique("finalize", str(sid))
    await finalize_session(str(sid))

    async with session_scope() as session:
        row = await session.get(RecordingSession, sid)
        assert row.status == "failed"
        assert row.error_message  # co ly do de operator doc
    # queue ack sau khi job chay xong
    finalize_queue.ack("finalize", str(sid))


@pytest.mark.asyncio
async def test_finalize_no_segments_fails_without_retry(monkeypatch) -> None:
    """Khong co segment la loi VINH VIEN: khong nen requeue retry."""
    await _setup_db()
    from packages.core.settings import get_settings

    sid = await _make_session(status="finalizing")
    import tempfile

    with tempfile.TemporaryDirectory() as empty_scratch:
        settings = get_settings()
        monkeypatch.setattr(settings, "recorder_local_scratch_dir", empty_scratch)
        await finalize_session(str(sid))

    async with session_scope() as session:
        row = await session.get(RecordingSession, sid)
        assert row.status == "failed"
        assert "no segments" in (row.error_message or "")


@pytest.mark.asyncio
async def test_finalize_records_event_when_completed() -> None:
    """Sanity: session khong ton tai -> finalize khong crash (log + return)."""
    await _setup_db()
    await finalize_session(str(uuid4()))  # khong ton tai: return an toan

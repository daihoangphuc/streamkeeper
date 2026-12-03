"""End-to-end tests for shared single-ingest multi-tenant per-user recording windows:
1. Mid-stream join + Pause immediately creates a per-user sliced clip without stopping Admin.
2. Strict Admin vs Member separation on /recordings and /targets (default scope=mine vs scope=all).
3. Cryptographic HMAC segment-range enforcement (&r=start-end).
4. Resume opens a second independent clip on the same live session.
5. Reference-safe segment GC: deleting User A's clip never deletes Admin's segments.
6. BYOS custom Telegram storage never hijacks a shared multi-user session.
7. SQLite legacy UNIQUE(session_id) rebuild preserves existing rows & FKs.
"""
from __future__ import annotations

import sqlite3
from datetime import timedelta
from unittest.mock import MagicMock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from fastapi import Response
from sqlalchemy import select

from apps.api.routers.recordings import delete_recording, list_recordings, playback_recording
from apps.api.routers.targets import create_target, list_targets, update_target
from apps.api.schemas import TargetCreate, TargetUpdate
from apps.poller.main import _open_session
from apps.postprocess_worker.deletion import delete_recording_objects
from apps.postprocess_worker.window_finalize import (
    finalize_session_recordings_for_windows,
    finalize_user_window,
)
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserRecordingWindow,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope
from packages.db.storage_routing import get_session_storage_credentials
from packages.storage.telegram import TelegramStorage


class DummyRequest:
    def __init__(self) -> None:
        self.state = MagicMock()
        self.state.lang = "en"


@pytest.fixture(autouse=True)
async def setup_db():
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


async def _seed_segment(
    session_id,
    idx: int,
    *,
    prefix: str | None = None,
    size_bytes: int = 188 * 10,
    created_at=None,
) -> str:
    base = prefix or str(session_id)
    key = f"{base}/seg_{idx:05d}.ts"
    async with session_scope() as db:
        db.add(
            TelegramObject(
                storage_key=key,
                file_id=f"fid_{session_id.hex[:8]}_{idx}",
                message_id=1000 + idx,
                chat_id="-100999",
                size_bytes=size_bytes,
                content_type="video/mp2t",
                state="uploaded",
                created_at=created_at or utc_now(),
            )
        )
    return key


@pytest.mark.asyncio
async def test_shared_live_midstream_join_pause_resume_isolation_and_refsafe_delete(
    tmp_path, monkeypatch
):
    """Full lifecycle: Admin watches from 00:00, Studio User adds mid-stream, pauses -> gets own clip."""
    settings = get_settings()
    admin_email = f"admin_{uuid4().hex[:6]}@ex.com"
    member_email = f"studio_{uuid4().hex[:6]}@ex.com"
    monkeypatch.setattr(settings, "admin_emails", admin_email)

    storage = TelegramStorage(
        Settings(
            telegram_bot_token="111:BOT1",
            telegram_chat_id="-100999",
            telegram_api_base="https://api.telegram.org",
            telegram_cache_dir=str(tmp_path),
            secret_key="test-secret-key-for-shared-recording-windows",
        )
    )
    await storage.ensure_bucket()

    uploaded_manifests: dict[str, str] = {}
    deleted_msg_ids: list[int] = []

    async def fake_upload_file(path: str, key: str, content_type: str, **_kwargs):
        with open(path, "rb") as fh:
            raw = fh.read()
        if key.endswith(".m3u8"):
            uploaded_manifests[key] = raw.decode("utf-8")
        async with session_scope() as db:
            db.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid_up_{uuid4().hex[:8]}",
                    message_id=9000 + len(uploaded_manifests),
                    chat_id="-100999",
                    size_bytes=len(raw),
                    content_type=content_type,
                    state="uploaded",
                )
            )
        from packages.storage.base import UploadResult

        return UploadResult(key=key, size_bytes=len(raw))

    async def fake_delete_messages(_chat_id, msg_ids: list[int]):
        deleted_msg_ids.extend(msg_ids)
        return {mid: (True, None) for mid in msg_ids}

    storage.upload_file = fake_upload_file  # type: ignore[method-assign]
    storage.client.delete_messages = fake_delete_messages  # type: ignore[method-assign]

    monkeypatch.setattr("apps.postprocess_worker.window_finalize.get_storage", lambda *_a, **_k: storage)
    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda *_a, **_k: storage)
    monkeypatch.setattr("apps.api.routers.recordings.get_storage", lambda *_a, **_k: storage)

    async with session_scope() as db:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        admin = User(email=admin_email, role="owner", plan_tier="unlimited", api_key_hash=uuid4().hex)
        member = User(email=member_email, role="member", plan_tier="studio", api_key_hash=uuid4().hex)
        db.add_all([plat, admin, member])
        await db.flush()
        plat_code = plat.code
        admin_id = admin.id
        member_id = member.id

    req = DummyRequest()
    channel = f"huong_linh_{uuid4().hex[:5]}"

    # 1. Admin adds target & live session opens (seg 0..5 uploaded before member joins)
    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        t_out = await create_target(TargetCreate(platform=plat_code, username=channel), req, db, adm)
        target_id = t_out.id
        tgt = await db.get(Target, target_id)
        tgt.is_live = True

    assert await _open_session(target_id, room_id="room-1", title="Live Test") is True

    async with session_scope() as db:
        rec_sess = (
            await db.execute(select(RecordingSession).where(RecordingSession.target_id == target_id))
        ).scalar_one()
        rec_sess.status = "recording"
        rec_sess.started_at = utc_now() - timedelta(minutes=10)
        session_id = rec_sess.id

    t0 = utc_now() - timedelta(minutes=10)
    for i in range(6):
        await _seed_segment(session_id, i, created_at=t0 + timedelta(seconds=i * 10))

    # 2. Studio member adds the ALREADY-LIVE target -> target.is_live must stay True!
    async with session_scope() as db:
        mem = await db.get(User, member_id)
        res_m = await create_target(TargetCreate(platform=plat_code, username=channel), req, db, mem)
        assert res_m.id == target_id
        tgt = await db.get(Target, target_id)
        assert tgt.is_live is True

    # Verify member's window starts at seg 6 (NOT seg 0!)
    async with session_scope() as db:
        mem_win = (
            await db.execute(
                select(UserRecordingWindow).where(
                    UserRecordingWindow.session_id == session_id,
                    UserRecordingWindow.user_id == member_id,
                )
            )
        ).scalar_one()
        assert mem_win.start_seg_idx == 6
        assert mem_win.status == "recording"
        mem_win_id = mem_win.id

    # 3. Segments 6..11 upload while both Admin and Member are active
    for i in range(6, 12):
        await _seed_segment(session_id, i, created_at=utc_now())

    # 4. Member clicks PAUSE -> Admin's live recording stays untouched, Member gets finalizing window
    async with session_scope() as db:
        mem = await db.get(User, member_id)
        await update_target(target_id, TargetUpdate(enabled=False), req, db, mem)

    async with session_scope() as db:
        rs = await db.get(RecordingSession, session_id)
        assert rs.status == "recording"
        assert rs.stop_requested is False
        mw = await db.get(UserRecordingWindow, mem_win_id)
        assert mw.status == "finalizing"

    # Worker finalizes member's clip immediately (zero FFmpeg, zero Admin interruption)
    clip1 = await finalize_user_window(mem_win_id, force_now=True)
    assert clip1 is not None
    assert clip1.owner_user_id == member_id
    assert clip1.start_seg_idx == 6
    assert clip1.end_seg_idx == 11
    assert clip1.segment_count == 6
    manifest1 = uploaded_manifests[clip1.storage_key]
    assert "seg_00006.ts" in manifest1
    assert "seg_00011.ts" in manifest1
    assert "seg_00005.ts" not in manifest1

    # 5. Strict separation: Member sees clip1; Admin's default list does NOT see Member's clip!
    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        mem = await db.get(User, member_id)
        mem_recs = await list_recordings(req, Response(), session=db, user=mem)
        adm_mine = await list_recordings(req, Response(), session=db, user=adm)
        adm_all = await list_recordings(req, Response(), scope="all", session=db, user=adm)
        assert [r.id for r in mem_recs] == [clip1.id]
        assert clip1.id not in [r.id for r in adm_mine]
        assert clip1.id in [r.id for r in adm_all]

        # Playback URL for clip1 carries HMAC-bound &r=6-11
        pb = await playback_recording(clip1.id, req, session=db, user=mem)
        parsed = urlsplit(pb["url"])
        qs = parse_qs(parsed.query)
        assert qs.get("r") == ["6-11"]
        exp_q, sig_q, r_q = qs["exp"][0], qs["sig"][0], qs["r"][0]
        assert storage.verify_prefix(f"{session_id}/seg_00006.ts", exp_q, sig_q, seg_range=r_q) is True
        assert storage.verify_prefix(f"{session_id}/seg_00011.ts", exp_q, sig_q, seg_range=r_q) is True
        assert storage.verify_prefix(f"{session_id}/seg_00005.ts", exp_q, sig_q, seg_range=r_q) is False
        assert storage.verify_prefix(f"{session_id}/seg_00012.ts", exp_q, sig_q, seg_range=r_q) is False

    # 6. Segments 12..14 upload while Member is paused, then Member RESUMES -> seg 15..17 upload
    for i in range(12, 15):
        await _seed_segment(session_id, i, created_at=utc_now())

    async with session_scope() as db:
        mem = await db.get(User, member_id)
        await update_target(target_id, TargetUpdate(enabled=True), req, db, mem)

    for i in range(15, 18):
        await _seed_segment(session_id, i, created_at=utc_now())

    # 7. Physical live session finally ends -> Admin gets [0..17], Member gets 2nd clip [15..17] (NOT [0..17]!)
    async with session_scope() as db:
        rs = await db.get(RecordingSession, session_id)
        rs.status = "finished"
        rs.ended_at = utc_now()
        db.add(
            TelegramObject(
                storage_key=f"{session_id}/index.m3u8",
                file_id="fid_master_m3u8",
                message_id=8888,
                chat_id="-100999",
                size_bytes=512,
                content_type="application/x-mpegURL",
                state="uploaded",
            )
        )

    created = await finalize_session_recordings_for_windows(
        session_id,
        target_id=target_id,
        master_storage_key=f"{session_id}/index.m3u8",
        master_file_size=18 * 1880,
        master_duration=180,
        master_format="hls",
        master_segment_count=18,
    )
    assert len(created) == 2

    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        mem = await db.get(User, member_id)
        adm_recs = await list_recordings(req, Response(), session=db, user=adm)
        mem_recs = await list_recordings(req, Response(), session=db, user=mem)
        assert len(adm_recs) == 1
        admin_rec_id = adm_recs[0].id
        admin_rf = await db.get(RecordingFile, admin_rec_id)
        assert admin_rf is not None and admin_rf.segment_count == 18

        # Member has EXACTLY their 2 independent clips: [6..11] and [15..17]
        assert len(mem_recs) == 2
        mem_rfs = [await db.get(RecordingFile, r.id) for r in mem_recs]
        mem_seg_counts = sorted(rf.segment_count for rf in mem_rfs if rf is not None)
        assert mem_seg_counts == [3, 6]
        assert admin_rec_id not in [r.id for r in mem_recs]
        clip2_id = next(r.id for r in mem_recs if r.id != clip1.id)

    # 8. Reference-safe GC: Member deletes clip1 [6..11] -> ONLY clip1 manifest deleted, Admin's seg 6..11 INTACT!
    async with session_scope() as db:
        mem = await db.get(User, member_id)
        await delete_recording(clip1.id, req, db, mem)
    await delete_recording_objects(clip1.id)

    async with session_scope() as db:
        c1_row = await db.get(RecordingFile, clip1.id)
        assert c1_row.state == "deleted"
        clip1_obj = (
            await db.execute(select(TelegramObject).where(TelegramObject.storage_key == clip1.storage_key))
        ).scalar_one()
        assert clip1_obj.state == "deleted"

        # Every single segment seg_00000..seg_00017 MUST still be uploaded for Admin!
        alive_segs = (
            await db.execute(
                select(TelegramObject).where(
                    TelegramObject.storage_key.like(f"{session_id}/seg_%"),
                    TelegramObject.state == "uploaded",
                )
            )
        ).scalars().all()
        assert len(alive_segs) == 18

    # 9. Member deletes clip2 [15..17], then Admin deletes full [0..17] -> ALL segments now purged cleanly!
    async with session_scope() as db:
        mem = await db.get(User, member_id)
        await delete_recording(clip2_id, req, db, mem)
    await delete_recording_objects(clip2_id)

    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        await delete_recording(admin_rec_id, req, db, adm)
    await delete_recording_objects(admin_rec_id)

    async with session_scope() as db:
        remaining_segs = (
            await db.execute(
                select(TelegramObject).where(
                    TelegramObject.storage_key.like(f"{session_id}/seg_%"),
                    TelegramObject.state != "deleted",
                )
            )
        ).scalars().all()
        assert remaining_segs == []

    await storage.client.close()


@pytest.mark.asyncio
async def test_admin_and_member_targets_separated_and_byos_cannot_hijack_shared_session():
    """Member-only targets stay out of Admin's default /targets list; BYOS never hijacks shared target."""
    async with session_scope() as db:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        admin = User(email=f"adm_{uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=uuid4().hex)
        member = User(
            email=f"mem_{uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier="studio",
            telegram_chat_id="-100memberchat",
            api_key_hash=uuid4().hex,
        )
        db.add_all([plat, admin, member])
        await db.flush()
        plat_code = plat.code
        admin_id = admin.id
        member_id = member.id

    req = DummyRequest()
    solo_channel = f"solo_{uuid4().hex[:5]}"
    shared_channel = f"shared_{uuid4().hex[:5]}"

    async with session_scope() as db:
        mem = await db.get(User, member_id)
        t_solo = await create_target(TargetCreate(platform=plat_code, username=solo_channel), req, db, mem)
        t_shared = await create_target(TargetCreate(platform=plat_code, username=shared_channel), req, db, mem)

    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        await create_target(TargetCreate(platform=plat_code, username=shared_channel), req, db, adm)

    # Admin's default list_targets (scope="mine") sees ONLY shared_channel (Admin's target), NOT member's solo_channel!
    async with session_scope() as db:
        adm = await db.get(User, admin_id)
        adm_mine = await list_targets(req, db, adm)
        adm_all = await list_targets(req, db, adm, scope="all")
        mine_ids = {t.id for t in adm_mine}
        all_ids = {t.id for t in adm_all}
        assert t_shared.id in mine_ids
        assert t_solo.id not in mine_ids
        assert t_solo.id in all_ids

    # BYOS routing check: solo member target routes to member's chat, shared target falls back to system pool!
    async with session_scope() as db:
        s_solo = RecordingSession(target_id=t_solo.id, status="recording")
        s_shared = RecordingSession(target_id=t_shared.id, status="recording")
        db.add_all([s_solo, s_shared])
        await db.flush()

        solo_chat, _ = await get_session_storage_credentials(db, s_solo.id)
        shared_chat, _ = await get_session_storage_credentials(db, s_shared.id)
        assert solo_chat == "-100memberchat"
        assert shared_chat is None


def test_sqlite_rebuild_drops_unique_session_id_and_preserves_user_recordings(tmp_path):
    """Legacy SQLite DB with UNIQUE(session_id) rebuilds cleanly with zero FK cascade data loss."""
    db_file = tmp_path / "legacy.db"
    conn = sqlite3.connect(db_file)
    conn.execute("PRAGMA foreign_keys=ON")
    conn.executescript(
        """
        CREATE TABLE users (id CHAR(32) PRIMARY KEY);
        CREATE TABLE recording_sessions (id CHAR(32) PRIMARY KEY);
        CREATE TABLE recording_files (
            id CHAR(32) PRIMARY KEY,
            session_id CHAR(32) NOT NULL REFERENCES recording_sessions(id),
            storage_key TEXT NOT NULL,
            format TEXT NOT NULL DEFAULT 'hls',
            segment_count INTEGER NOT NULL DEFAULT 0,
            state TEXT NOT NULL DEFAULT 'active',
            delete_progress_done INTEGER NOT NULL DEFAULT 0,
            delete_progress_total INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT uq_recording_files_session_id UNIQUE (session_id)
        );
        CREATE TABLE user_recordings (
            user_id CHAR(32) NOT NULL REFERENCES users(id),
            recording_file_id CHAR(32) NOT NULL REFERENCES recording_files(id) ON DELETE CASCADE,
            PRIMARY KEY (user_id, recording_file_id)
        );
        INSERT INTO users VALUES ('u1'), ('u2');
        INSERT INTO recording_sessions VALUES ('s1');
        INSERT INTO recording_files (id, session_id, storage_key) VALUES ('rf1', 's1', 's1/index.m3u8');
        INSERT INTO user_recordings VALUES ('u1', 'rf1');
        """
    )
    conn.commit()
    conn.close()

    # Run the exact rebuild pattern via SQLAlchemy sync engine on this temp file.
    import sqlalchemy

    sync_engine = sqlalchemy.create_engine(f"sqlite:///{db_file}")
    with sync_engine.connect().execution_options(isolation_level="AUTOCOMMIT") as sc:
        row = sc.execute(
            sqlalchemy.text("SELECT sql FROM sqlite_master WHERE type='table' AND name='recording_files'")
        ).first()
        assert row and "uq_recording_files_session_id" in row[0].lower()

        inspector = sqlalchemy.inspect(sc)
        existing_cols = [c["name"] for c in inspector.get_columns("recording_files")]
        sc.exec_driver_sql("PRAGMA foreign_keys=OFF")
        sc.exec_driver_sql("BEGIN IMMEDIATE")
        sc.exec_driver_sql(
            """
            CREATE TABLE recording_files__v2 (
                id CHAR(32) NOT NULL PRIMARY KEY,
                session_id CHAR(32) NOT NULL REFERENCES recording_sessions(id),
                owner_user_id CHAR(32) REFERENCES users(id),
                storage_key TEXT NOT NULL,
                format TEXT NOT NULL DEFAULT 'hls',
                segment_count INTEGER NOT NULL DEFAULT 0,
                start_seg_idx INTEGER,
                end_seg_idx INTEGER,
                state TEXT NOT NULL DEFAULT 'active',
                delete_progress_done INTEGER NOT NULL DEFAULT 0,
                delete_progress_total INTEGER NOT NULL DEFAULT 0
            )
            """
        )
        cols = ", ".join(existing_cols)
        sc.exec_driver_sql(f"INSERT INTO recording_files__v2 ({cols}) SELECT {cols} FROM recording_files")
        sc.exec_driver_sql("DROP TABLE recording_files")
        sc.exec_driver_sql("ALTER TABLE recording_files__v2 RENAME TO recording_files")
        sc.exec_driver_sql("COMMIT")
        sc.exec_driver_sql("PRAGMA foreign_keys=ON")

        # 1. Existing user_recordings row MUST survive intact (no ON DELETE CASCADE wipe!)
        ur_rows = sc.execute(sqlalchemy.text("SELECT user_id, recording_file_id FROM user_recordings")).all()
        assert ur_rows == [("u1", "rf1")]
        assert sc.execute(sqlalchemy.text("PRAGMA foreign_key_check")).all() == []

        # 2. Second RecordingFile for the SAME session_id 's1' now inserts cleanly!
        sc.execute(
            sqlalchemy.text(
                "INSERT INTO recording_files (id, session_id, owner_user_id, storage_key, start_seg_idx, end_seg_idx) "
                "VALUES ('rf2', 's1', 'u2', 's1/clip_u2.m3u8', 6, 11)"
            )
        )
        rf_count = sc.execute(sqlalchemy.text("SELECT COUNT(*) FROM recording_files WHERE session_id='s1'")).scalar()
        assert rf_count == 2
    sync_engine.dispose()

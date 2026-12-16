"""Regression & performance tests for the 4-layer bulk/coalesced deletion architecture.

Covers:
1. SQLite covering index `ix_telegram_objects_file_id_state` (EXPLAIN QUERY PLAN uses SEARCH, never SCAN).
2. TelegramClient.delete_messages: HTTP/1.1 default, 0 single-call fallback on benign 400 / 429,
   multi-bot batch failover, and O(log N) binary split on unexpected 400.
3. TelegramStorage.delete_object_rows_by_ids: cross-recording coalescing, multi-(chat, bot)
   parallelism, dedup refcount safety, and chunking > 500 file_ids.
4. R2OffloadClient.delete_objects_batch: S3 Multi-Object Delete (`POST /{bucket}?delete=`) XML + Content-MD5.
5. delete_recordings_batch: coalesces multi-recording shared-session and cross-target batches into
   ONE storage pass while protecting active siblings, open windows, and live sessions.
6. POST /api/v1/recordings/bulk-delete, POST /api/v1/targets/bulk-delete, and DELETE /api/v1/users/{id}.
"""
from __future__ import annotations

import base64
import hashlib
from unittest.mock import AsyncMock, MagicMock
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select, text

from apps.api.routers.recordings import bulk_delete_recordings
from apps.api.routers.targets import bulk_delete_targets
from apps.api.routers.users import delete_user
from apps.api.schemas import RecordingBulkDeleteIn, TargetBulkDeleteIn
from apps.postprocess_worker.deletion import delete_recordings_batch
from packages.core.settings import Settings
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import engine, ensure_schema_compatibility, session_scope
from packages.storage.r2_offload import R2OffloadClient
from packages.storage.telegram import TelegramStorage
from packages.storage.telegram_client import TelegramClient


class _DummyRequest:
    def __init__(self) -> None:
        self.state = MagicMock()
        self.state.lang = "en"


async def _ensure_tables() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()


@pytest.mark.asyncio
async def test_telegram_objects_file_id_state_index_used_by_sqlite_planner() -> None:
    await _ensure_tables()
    async with session_scope() as session:
        eqp = (
            await session.execute(
                text(
                    "EXPLAIN QUERY PLAN "
                    "SELECT file_id, COUNT(id) FROM telegram_objects "
                    "WHERE file_id IN ('f1', 'f2') AND state != 'deleted' "
                    "GROUP BY file_id"
                )
            )
        ).all()
    plan_text = " ".join(str(r[-1]) for r in eqp).upper()
    assert "IX_TELEGRAM_OBJECTS_FILE_ID_STATE" in plan_text
    assert "SCAN TELEGRAM_OBJECTS" not in plan_text


@pytest.mark.asyncio
async def test_telegram_client_delete_messages_avoids_100x_fallback_on_429_and_failovers_bots() -> None:
    settings = Settings(
        telegram_bot_token="111111:PRIMARY",
        telegram_bot_tokens="111111:PRIMARY,222222:SECOND",
        telegram_chat_id="-100111",
        telegram_api_base="https://api.telegram.org",
    )
    client = TelegramClient(settings)
    assert client._client._transport is not None
    assert settings.telegram_http2_enabled is False

    # Case 1: 429 rate-limit must NOT amplify into 100x singular deleteMessage calls.
    calls: list[str] = []

    async def _mock_429(method, url_path, **kwargs):
        calls.append(url_path)
        req = httpx.Request("POST", f"https://api.telegram.org{url_path}")
        resp = httpx.Response(429, json={"ok": False, "description": "Too Many Requests"}, request=req)
        raise httpx.HTTPStatusError("429", request=req, response=resp)

    client._request_with_retry = _mock_429
    res_429 = await client.delete_messages("-100111", [10, 11, 12])
    assert len(calls) == 1
    assert all("deleteMessages" in c for c in calls)
    assert all(ok is False for ok, _ in res_429.values())

    # Case 2: Multi-bot failover succeeds in 1 extra batch RPC (0 singular calls).
    calls.clear()

    async def _mock_failover(method, url_path, **kwargs):
        calls.append(url_path)
        req = httpx.Request("POST", f"https://api.telegram.org{url_path}")
        if "111111:PRIMARY" in url_path:
            resp = httpx.Response(
                400,
                json={"ok": False, "description": "Bad Request: message can't be deleted for everyone"},
                request=req,
            )
            raise httpx.HTTPStatusError("400", request=req, response=resp)
        return httpx.Response(200, json={"ok": True, "result": True}, request=req)

    client._request_with_retry = _mock_failover
    res_ok = await client.delete_messages("-100111", [20, 21, 22])
    assert len(calls) == 2
    assert all("deleteMessages" in c for c in calls)
    assert all(ok is True for ok, _ in res_ok.values())

    # Case 3: Unexpected non-benign 400 on 1 bad message binary-splits in O(log N).
    calls.clear()

    async def _mock_split(method, url_path, **kwargs):
        calls.append(url_path)
        msg_ids = kwargs["json"]["message_ids"]
        req = httpx.Request("POST", f"https://api.telegram.org{url_path}")
        if 33 in msg_ids:
            resp = httpx.Response(
                400,
                json={"ok": False, "description": "Bad Request: unexpected validation failure"},
                request=req,
            )
            raise httpx.HTTPStatusError("400", request=req, response=resp)
        return httpx.Response(200, json={"ok": True, "result": True}, request=req)

    client._request_with_retry = _mock_split
    res_split = await client.delete_messages("-100111", [30, 31, 32, 33, 34, 35, 36, 37])
    assert res_split[33][0] is False
    for good_id in (30, 31, 32, 34, 35, 36, 37):
        assert res_split[good_id] == (True, None)
    assert all("deleteMessages" in c for c in calls)
    await client.close()


@pytest.mark.asyncio
async def test_telegram_storage_coalesces_across_bots_chats_and_chunks_over_500() -> None:
    await _ensure_tables()
    settings = Settings(
        telegram_bot_token="111:TOK1",
        telegram_bot_tokens="111:TOK1,222:TOK2",
        telegram_chat_id="-1001",
        telegram_api_base="https://api.telegram.org",
        delete_telegram_concurrency=4,
    )
    storage = TelegramStorage(settings)
    prefix = f"coalesce_{uuid4().hex[:8]}"

    # Insert 520 objects split across 2 bots x 2 chats + 1 shared file_id kept elsewhere.
    obj_ids = []
    async with session_scope() as session:
        kept = TelegramObject(
            storage_key=f"{prefix}_kept/seg_shared.ts",
            file_id=f"shared_fid_{prefix}",
            chat_id="-1001",
            message_id=999999,
            bot_id="111",
            size_bytes=10,
            sha256="s",
            content_type="video/mp2t",
            state="uploaded",
        )
        session.add(kept)

        inserted_objs = []
        for i in range(520):
            chat_id = "-1001" if i % 2 == 0 else "-1002"
            bot_id = "111" if (i // 2) % 2 == 0 else "222"
            is_shared = i == 0
            obj = TelegramObject(
                storage_key=f"{prefix}/seg_{i:04d}.ts",
                file_id=f"shared_fid_{prefix}" if is_shared else f"fid_{prefix}_{i}",
                chat_id=chat_id,
                message_id=999999 if is_shared else (10000 + i),
                bot_id=bot_id,
                size_bytes=10,
                sha256=f"sha_{i}",
                content_type="video/mp2t",
                state="uploaded",
            )
            session.add(obj)
            inserted_objs.append(obj)
        await session.flush()
        obj_ids = [o.id for o in inserted_objs]
        await session.commit()

    recorded_calls: list[tuple[str, str | None, list[int]]] = []

    async def _fake_delete_messages(chat_id, msg_ids, *, bot_token=None):
        recorded_calls.append((str(chat_id), bot_token, list(msg_ids)))
        return {m: (True, None) for m in msg_ids}

    storage.client.delete_messages = AsyncMock(side_effect=_fake_delete_messages)
    await storage.delete_object_rows_by_ids(obj_ids)

    # Shared message 999999 MUST NOT be sent to Telegram; all other 519 MUST be deleted
    # with their exact owning bot tokens across both chats.
    deleted_msgs = [m for _, _, chunk in recorded_calls for m in chunk]
    assert 999999 not in deleted_msgs
    assert len(deleted_msgs) == 519
    tokens_used = {tok for _, tok, _ in recorded_calls}
    assert tokens_used == {"111:TOK1", "222:TOK2"}
    chats_used = {cid for cid, _, _ in recorded_calls}
    assert chats_used == {"-1001", "-1002"}

    async with session_scope() as session:
        remaining_uploaded = (
            await session.execute(
                select(TelegramObject).where(
                    TelegramObject.storage_key.like(f"{prefix}/%"),
                    TelegramObject.state != "deleted",
                )
            )
        ).scalars().all()
        assert remaining_uploaded == []
    await storage.client.close()


@pytest.mark.asyncio
async def test_r2_delete_objects_batch_sends_single_s3_multi_delete() -> None:
    captured: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        captured.append(request)
        return httpx.Response(200, text="<DeleteResult></DeleteResult>")

    transport = httpx.MockTransport(_handler)
    client = R2OffloadClient(
        endpoint_url="https://acct123456.r2.cloudflarestorage.com",
        bucket="streamkeeper-media",
        access_key_id="AKIA_TEST",
        secret_access_key="SECRET_TEST",
        transport=transport,
    )
    keys = [f"tiktok/user/sess_{i}/thumb.webp" for i in range(15)]
    deleted = await client.delete_objects_batch(keys)
    assert deleted == 15
    assert len(captured) == 1
    req = captured[0]
    assert req.method == "POST"
    assert req.url.path == "/streamkeeper-media"
    assert req.url.query == b"delete="
    expected_md5 = base64.b64encode(hashlib.md5(req.content, usedforsecurity=False).digest()).decode("ascii")
    assert req.headers["content-md5"] == expected_md5
    assert "content-md5" in req.headers["authorization"]
    assert b"<Quiet>true</Quiet>" in req.content
    assert b"tiktok/user/sess_14/thumb.webp" in req.content


@pytest.mark.asyncio
async def test_delete_recordings_batch_coalesces_multi_recording_and_protects_active_siblings(
    monkeypatch,
) -> None:
    await _ensure_tables()
    tag = uuid4().hex[:8]
    async with session_scope() as session:
        platform = Platform(code=f"p_{tag}", display_name="P", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        t1 = Target(platform_id=platform.id, external_username=f"u1_{tag}")
        t2 = Target(platform_id=platform.id, external_username=f"u2_{tag}")
        session.add_all([t1, t2])
        await session.flush()

        # Session 1: 2 clips BOTH being deleted -> whole prefix should be cleaned in 1 pass.
        s1 = RecordingSession(target_id=t1.id, status="completed")
        # Session 2: 2 clips, ONLY clip A deleted, clip B stays active -> protect clip B's segments + init.
        s2 = RecordingSession(target_id=t2.id, status="completed")
        session.add_all([s1, s2])
        await session.flush()

        p1 = f"recordings/batch_full_{tag}"
        p2 = f"recordings/batch_shared_{tag}"
        r1a = RecordingFile(
            session_id=s1.id, storage_key=f"{p1}/clip_a.m3u8", thumbnail_key=f"{p1}/thumb.webp",
            format="hls", state="deleting", start_seg_idx=0, end_seg_idx=1,
        )
        r1b = RecordingFile(
            session_id=s1.id, storage_key=f"{p1}/clip_b.m3u8",
            format="hls", state="deleting", start_seg_idx=2, end_seg_idx=3,
        )
        r2a = RecordingFile(
            session_id=s2.id, storage_key=f"{p2}/clip_a.m3u8",
            format="hls", state="deleting", start_seg_idx=0, end_seg_idx=1,
        )
        r2b_keep = RecordingFile(
            session_id=s2.id, storage_key=f"{p2}/clip_b.m3u8",
            format="hls", state="active", start_seg_idx=2, end_seg_idx=3,
        )
        session.add_all([r1a, r1b, r2a, r2b_keep])
        await session.flush()

        objs = [
            TelegramObject(storage_key=f"{p1}/init.mp4", file_id=f"f_{tag}_1i", chat_id="-1001", message_id=100, content_type="video/mp4", state="uploaded"),
            TelegramObject(storage_key=f"{p1}/clip_a.m3u8", file_id=f"f_{tag}_1a", chat_id="-1001", message_id=101, content_type="application/x-mpegURL", state="uploaded"),
            TelegramObject(storage_key=f"{p1}/clip_b.m3u8", file_id=f"f_{tag}_1b", chat_id="-1001", message_id=102, content_type="application/x-mpegURL", state="uploaded"),
            TelegramObject(storage_key=f"{p1}/seg_00000.ts", file_id=f"f_{tag}_1s0", chat_id="-1001", message_id=103, content_type="video/mp2t", state="uploaded"),
            TelegramObject(storage_key=f"{p1}/seg_00002.ts", file_id=f"f_{tag}_1s2", chat_id="-1001", message_id=104, content_type="video/mp2t", state="uploaded"),
            TelegramObject(storage_key=f"{p2}/init.mp4", file_id=f"f_{tag}_2i", chat_id="-1001", message_id=200, content_type="video/mp4", state="uploaded"),
            TelegramObject(storage_key=f"{p2}/clip_a.m3u8", file_id=f"f_{tag}_2a", chat_id="-1001", message_id=201, content_type="application/x-mpegURL", state="uploaded"),
            TelegramObject(storage_key=f"{p2}/seg_00000.ts", file_id=f"f_{tag}_2s0", chat_id="-1001", message_id=202, content_type="video/mp2t", state="uploaded"),
            TelegramObject(storage_key=f"{p2}/seg_00002.ts", file_id=f"f_{tag}_2s2", chat_id="-1001", message_id=203, content_type="video/mp2t", state="uploaded"),
        ]
        session.add_all(objs)
        await session.commit()
        ids_to_delete = [r1a.id, r1b.id, r2a.id]
        keep_id = r2b_keep.id

    coalesced_calls: list[list] = []

    class _CoalescedStorage:
        async def delete_object_rows_by_ids(self, object_ids):
            coalesced_calls.append(list(object_ids))
            async with session_scope() as session:
                rows = (
                    await session.execute(select(TelegramObject).where(TelegramObject.id.in_(object_ids)))
                ).scalars().all()
                for row in rows:
                    row.state = "deleted"
                    session.add(row)

    r2_deleted_batches: list[tuple] = []

    async def _fake_r2(settings, *keys):
        r2_deleted_batches.append(keys)
        return len(keys)

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda settings=None: _CoalescedStorage())
    monkeypatch.setattr("apps.postprocess_worker.deletion.delete_r2_objects_best_effort", _fake_r2)

    processed = await delete_recordings_batch(ids_to_delete)
    assert processed == 3
    # ONE single coalesced storage call for all 3 recordings across both targets!
    assert len(coalesced_calls) == 1
    assert len(r2_deleted_batches) == 1
    assert f"{p1}/thumb.webp" in r2_deleted_batches[0]

    async with session_scope() as session:
        # All 3 deleted recordings marked deleted; active sibling untouched.
        for rid in ids_to_delete:
            rf = await session.get(RecordingFile, rid)
            assert rf.state == "deleted"
        assert (await session.get(RecordingFile, keep_id)).state == "active"

        # Session 1: ALL 5 objects (including init.mp4) deleted.
        s1_rem = (
            await session.execute(
                select(TelegramObject.storage_key).where(
                    TelegramObject.storage_key.like(f"{p1}/%"),
                    TelegramObject.state != "deleted",
                )
            )
        ).scalars().all()
        assert s1_rem == []

        # Session 2: clip_a + seg_00000 deleted, while init.mp4 + seg_00002 remain protected!
        s2_rem = set(
            (
                await session.execute(
                    select(TelegramObject.storage_key).where(
                        TelegramObject.storage_key.like(f"{p2}/%"),
                        TelegramObject.state != "deleted",
                    )
                )
            ).scalars().all()
        )
        assert s2_rem == {f"{p2}/init.mp4", f"{p2}/seg_00002.ts"}


@pytest.mark.asyncio
async def test_bulk_delete_recordings_targets_and_user_delete_cleanup(monkeypatch) -> None:
    await _ensure_tables()
    wake_count = 0

    def _spy_wake() -> None:
        nonlocal wake_count
        wake_count += 1

    monkeypatch.setattr("apps.api.routers.recordings.signal_delete_worker", _spy_wake)
    monkeypatch.setattr("apps.api.routers.targets.signal_delete_worker", _spy_wake)
    monkeypatch.setattr("apps.api.routers.users.signal_delete_worker", _spy_wake)

    tag = uuid4().hex[:8]
    async with session_scope() as session:
        platform = Platform(code=f"p_{tag}", display_name="P", adapter_class="dummy")
        session.add(platform)
        await session.flush()

        admin = User(email=f"admin_{tag}@ex.com", api_key_hash=f"adm_{tag}", role="admin")
        u1 = User(email=f"u1_{tag}@ex.com", api_key_hash=f"u1_{tag}", role="user")
        u2 = User(email=f"u2_{tag}@ex.com", api_key_hash=f"u2_{tag}", role="user")
        session.add_all([admin, u1, u2])
        await session.flush()

        # Targets for bulk recordings + bulk targets + user delete tests
        t_rec_a = Target(platform_id=platform.id, external_username=f"ta_{tag}")
        t_rec_b = Target(platform_id=platform.id, external_username=f"tb_{tag}")
        t_bulk_1 = Target(platform_id=platform.id, external_username=f"tb1_{tag}")
        t_bulk_2 = Target(platform_id=platform.id, external_username=f"tb2_{tag}")
        t_user_only = Target(platform_id=platform.id, external_username=f"tu_{tag}")
        t_user_shared = Target(platform_id=platform.id, external_username=f"ts_{tag}")
        session.add_all([t_rec_a, t_rec_b, t_bulk_1, t_bulk_2, t_user_only, t_user_shared])
        await session.flush()

        for tgt in (t_rec_a, t_rec_b, t_bulk_1, t_bulk_2, t_user_only, t_user_shared):
            session.add(UserTarget(user_id=u1.id, target_id=tgt.id))
        session.add(UserTarget(user_id=u2.id, target_id=t_rec_b.id))
        session.add(UserTarget(user_id=u2.id, target_id=t_user_shared.id))
        await session.flush()

        s_ra = RecordingSession(target_id=t_rec_a.id, status="completed")
        s_rb = RecordingSession(target_id=t_rec_b.id, status="completed")
        s_b1 = RecordingSession(target_id=t_bulk_1.id, status="recording")
        s_uo = RecordingSession(target_id=t_user_only.id, status="recording")
        s_us = RecordingSession(target_id=t_user_shared.id, status="completed")
        session.add_all([s_ra, s_rb, s_b1, s_uo, s_us])
        await session.flush()

        # r_sole: only u1 holds -> bulk-delete marks deleting
        # r_shared: u1 & u2 hold -> bulk-delete unlinks u1, stays active
        r_sole = RecordingFile(session_id=s_ra.id, storage_key=f"rec/{tag}/sole/index.m3u8", format="hls", state="active")
        r_shared = RecordingFile(session_id=s_rb.id, storage_key=f"rec/{tag}/shared/index.m3u8", format="hls", state="active")
        r_b1 = RecordingFile(session_id=s_b1.id, storage_key=f"rec/{tag}/b1/index.m3u8", format="hls", state="active")
        r_uo = RecordingFile(session_id=s_uo.id, storage_key=f"rec/{tag}/uo/index.m3u8", format="hls", state="active")
        r_us_personal = RecordingFile(
            session_id=s_us.id, owner_user_id=u1.id,
            storage_key=f"rec/{tag}/us_u1/index.m3u8", format="hls", state="active",
        )
        r_us_u2 = RecordingFile(
            session_id=s_us.id, owner_user_id=u2.id,
            storage_key=f"rec/{tag}/us_u2/index.m3u8", format="hls", state="active",
        )
        session.add_all([r_sole, r_shared, r_b1, r_uo, r_us_personal, r_us_u2])
        await session.flush()

        session.add_all([
            UserRecording(user_id=u1.id, recording_file_id=r_sole.id),
            UserRecording(user_id=u1.id, recording_file_id=r_shared.id),
            UserRecording(user_id=u2.id, recording_file_id=r_shared.id),
            UserRecording(user_id=u1.id, recording_file_id=r_b1.id),
            UserRecording(user_id=u1.id, recording_file_id=r_uo.id),
            UserRecording(user_id=u1.id, recording_file_id=r_us_personal.id),
            UserRecording(user_id=u2.id, recording_file_id=r_us_u2.id),
        ])
        await session.commit()
        ids = {
            "admin": admin.id, "u1": u1.id, "u2": u2.id,
            "r_sole": r_sole.id, "r_shared": r_shared.id,
            "t_bulk_1": t_bulk_1.id, "t_bulk_2": t_bulk_2.id,
            "s_b1": s_b1.id, "r_b1": r_b1.id,
            "t_user_only": t_user_only.id, "s_uo": s_uo.id, "r_uo": r_uo.id,
            "r_us_personal": r_us_personal.id, "r_us_u2": r_us_u2.id,
        }

    # 1. POST /api/v1/recordings/bulk-delete (multi-target + shared + missing ID)
    async with session_scope() as session:
        user1 = await session.get(User, ids["u1"])
        res_rec = await bulk_delete_recordings(
            RecordingBulkDeleteIn(recording_ids=[ids["r_sole"], ids["r_shared"], uuid4()]),
            session=session,
            user=user1,
        )
    assert res_rec.accepted_count == 2
    assert res_rec.queued_delete_count == 1
    assert res_rec.unlinked_count == 1
    assert res_rec.not_found_count == 1
    assert wake_count == 1

    async with session_scope() as session:
        assert (await session.get(RecordingFile, ids["r_sole"])).state == "deleting"
        assert (await session.get(RecordingFile, ids["r_shared"])).state == "active"

    # 2. POST /api/v1/targets/bulk-delete (stops recording session + archives/purges + marks deleting)
    async with session_scope() as session:
        user1 = await session.get(User, ids["u1"])
        res_tgt = await bulk_delete_targets(
            TargetBulkDeleteIn(target_ids=[ids["t_bulk_1"], ids["t_bulk_2"], uuid4()]),
            request=_DummyRequest(),
            session=session,
            user=user1,
        )
    assert res_tgt.deleted_count == 2
    assert res_tgt.archived_count == 1
    assert res_tgt.purged_count == 1
    assert res_tgt.not_found_count == 1
    assert str(ids["s_b1"]) in res_tgt.stopped_sessions
    assert str(ids["r_b1"]) in res_tgt.deleting_recordings
    assert wake_count == 2

    async with session_scope() as session:
        assert (await session.get(RecordingSession, ids["s_b1"])).stop_requested is True
        assert (await session.get(RecordingFile, ids["r_b1"])).state == "deleting"
        assert (await session.get(Target, ids["t_bulk_2"])) is None

    # 3. DELETE /api/v1/users/{id}: stops orphan session, marks orphan recordings AND shared-target
    #    personal clips as `deleting` IMMEDIATELY (zero 600s wait, zero leak), preserving u2's clip!
    async with session_scope() as session:
        adm = await session.get(User, ids["admin"])
        res_usr = await delete_user(str(ids["u1"]), db=session, current_user=adm)
    assert res_usr["ok"] is True
    assert res_usr["stopped_sessions"] >= 1
    assert res_usr["deleting_recordings"] >= 2
    assert wake_count == 3

    async with session_scope() as session:
        assert (await session.get(RecordingSession, ids["s_uo"])).stop_requested is True
        assert (await session.get(RecordingFile, ids["r_uo"])).state == "deleting"
        assert (await session.get(RecordingFile, ids["r_us_personal"])).state == "deleting"
        assert (await session.get(RecordingFile, ids["r_us_u2"])).state == "active"


@pytest.mark.asyncio
async def test_telegram_storage_runs_single_chat_chunks_in_parallel() -> None:
    import asyncio

    await _ensure_tables()
    settings = Settings(
        telegram_bot_token="111:TOK1",
        telegram_chat_id="6756065693",
        telegram_api_base="https://api.telegram.org",
        delete_telegram_concurrency=4,
    )
    storage = TelegramStorage(settings)
    prefix = f"single_chat_par_{uuid4().hex[:8]}"

    async with session_scope() as session:
        objs = [
            TelegramObject(
                storage_key=f"{prefix}/seg_{i:04d}.ts",
                file_id=f"sc_fid_{prefix}_{i}",
                chat_id="6756065693",
                message_id=50000 + i,
                bot_id=None,
                size_bytes=10,
                sha256=f"sc_sha_{i}",
                content_type="video/mp2t",
                state="uploaded",
            )
            for i in range(400)
        ]
        session.add_all(objs)
        await session.flush()
        obj_ids = [o.id for o in objs]
        await session.commit()

    in_flight = 0
    max_in_flight = 0

    async def _slow_delete_messages(chat_id, msg_ids):
        nonlocal in_flight, max_in_flight
        in_flight += 1
        max_in_flight = max(max_in_flight, in_flight)
        await asyncio.sleep(0.03)
        in_flight -= 1
        return {m: (True, None) for m in msg_ids}

    storage.client.delete_messages = AsyncMock(side_effect=_slow_delete_messages)
    await storage.delete_object_rows_by_ids(obj_ids)
    await storage.client.close()

    assert max_in_flight >= 2


@pytest.mark.asyncio
async def test_google_oidc_verify_honors_30s_clock_skew_leeway(monkeypatch) -> None:
    import json
    import time

    import jwt
    from cryptography.hazmat.primitives.asymmetric import rsa
    from fastapi import HTTPException

    import apps.api.oidc as oidc_mod

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk_dict = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk_dict["kid"] = "test-leeway-kid"

    monkeypatch.setattr(oidc_mod, "_TEST_JWKS_OVERRIDE", {"keys": [jwk_dict]})
    monkeypatch.setattr(
        oidc_mod,
        "get_settings",
        lambda: Settings(google_client_id="client-leeway.apps.googleusercontent.com"),
    )

    now = int(time.time())
    # Expired by 10s -> accepted within 30s clock-skew leeway.
    slightly_expired = jwt.encode(
        {
            "iss": "https://accounts.google.com",
            "aud": "client-leeway.apps.googleusercontent.com",
            "sub": "1234567890",
            "email": "leeway@example.com",
            "email_verified": True,
            "iat": now - 3610,
            "exp": now - 10,
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "test-leeway-kid"},
    )
    payload = await oidc_mod.verify_google_id_token(slightly_expired)
    assert payload["sub"] == "google|1234567890"

    # Expired by 120s -> strictly rejected with 401.
    truly_expired = jwt.encode(
        {
            "iss": "https://accounts.google.com",
            "aud": "client-leeway.apps.googleusercontent.com",
            "sub": "1234567890",
            "email": "leeway@example.com",
            "email_verified": True,
            "iat": now - 3720,
            "exp": now - 120,
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "test-leeway-kid"},
    )
    with pytest.raises(HTTPException) as exc_info:
        await oidc_mod.verify_google_id_token(truly_expired)
    assert exc_info.value.status_code == 401

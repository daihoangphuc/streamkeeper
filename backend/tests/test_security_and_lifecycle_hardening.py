"""Comprehensive regression tests for security, multi-tenant isolation, billing, and lifecycle hardening."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import socket
import time
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import httpcore
import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.routers import billing as billing_router
from apps.api.routers import discovery as discovery_router
from apps.api.sse_broadcaster import SharedPollSnapshot, SSEBroadcaster, slice_snapshot_for_user
from packages.core.hls import filter_hls_manifest_by_range
from packages.core.net import create_ssrf_safe_transport
from packages.core.plans import PLAN_STUDIO
from packages.core.security import encrypt_db_secret
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Base,
    EdgeNodeToken,
    PaymentOrder,
    Platform,
    ProcessedWebhookEvent,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    User,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
    Webhook,
    WorkerNode,
)
from packages.db.recording_windows import close_user_window_for_target
from packages.db.session import engine, ensure_schema_compatibility, session_scope
from packages.db.storage_routing import (
    get_session_storage_credentials,
    pin_session_storage_routing,
    resolve_initial_session_storage_credentials,
)
from packages.storage.signing import SignedUrlMixin


async def _ensure_schema() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await ensure_schema_compatibility()
    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == "tiktok"))
        ).scalar_one_or_none()
        if plat is None:
            session.add(
                Platform(
                    code="tiktok",
                    display_name="TikTok",
                    adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter",
                    is_enabled=True,
                )
            )


class _DummySigner(SignedUrlMixin):
    def __init__(self, secret: str = "hardening-test-secret-32chars") -> None:
        self._secret = secret.encode("utf-8")
        self._expiry = 3600


def _sign_polar_std(raw_body: bytes, secret: str, *, webhook_id: str) -> dict[str, str]:
    ts = str(int(time.time()))
    key_bytes = (
        base64.b64decode(secret[len("whsec_") :])
        if secret.startswith("whsec_")
        else secret.encode("utf-8")
    )
    signed_content = f"{webhook_id}.{ts}.".encode() + raw_body
    digest = hmac.new(key_bytes, signed_content, hashlib.sha256).digest()
    sig = "v1," + base64.b64encode(digest).decode("ascii")
    return {
        "webhook-id": webhook_id,
        "webhook-timestamp": ts,
        "webhook-signature": sig,
        "content-type": "application/json",
    }


@pytest.mark.asyncio
async def test_prefix_signing_blocks_slash_dl_part_and_sibling_manifest_hijack() -> None:
    signer = _DummySigner()
    clip_key = "tiktok/u/s1/clip_1234abcd.m3u8"
    signed_url = await signer.presign_prefix(clip_key, seg_range=(6, 11))
    assert "&r=6-11&m=clip_1234abcd.m3u8" in signed_url

    query = signed_url.split("?", 1)[1]
    params = dict(part.split("=", 1) for part in query.split("&"))
    exp = params["exp"]
    sig = params["sig"]
    seg_r = params["r"]
    m_name = params["m"]

    assert signer.verify_prefix(clip_key, exp, sig, seg_range=seg_r, manifest_name=m_name) is True
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/Seg_00008_PART2.TS",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is True
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/seg_00010_p3.ts",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is True
    )
    # Trailing slash, double slash, download flag, out-of-range, and sibling manifests fail
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/seg_00008.ts/",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is False
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1//seg_00008.ts",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is False
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/seg_00008.ts",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
            is_download=True,
        )
        is False
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/index.m3u8",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is False
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/clip_other.m3u8",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is False
    )
    assert (
        signer.verify_prefix(
            "tiktok/u/s1/seg_00012.ts",
            exp,
            sig,
            seg_range=seg_r,
            manifest_name=m_name,
        )
        is False
    )

    sample_manifest = (
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n"
        "#EXTINF:5.0,\nseg_00005.ts\n"
        "#EXTINF:6.0,\nseg_00006.ts\n"
        "#EXTINF:7.0,\nseg_00011_part1.ts\n"
        "#EXTINF:8.0,\nseg_00012.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    filtered = filter_hls_manifest_by_range(sample_manifest, (6, 11))
    assert "seg_00005.ts" not in filtered
    assert "seg_00006.ts" in filtered
    assert "seg_00011_part1.ts" in filtered
    assert "seg_00012.ts" not in filtered


@pytest.mark.asyncio
async def test_clip_storyboard_seek_hint_and_missing_clip_manifest_fail_closed(tmp_path) -> None:
    await _ensure_schema()
    from apps.api.routers._telegram_media import _synthesize_manifest_body

    user_key = generate_api_key()
    susp_key = generate_api_key()
    suffix = uuid4().hex[:6]

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        u = User(
            email=f"clip_sec_{suffix}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            api_key_hash=hash_api_key(user_key),
        )
        susp = User(
            email=f"clip_susp_{suffix}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            is_suspended=True,
            api_key_hash=hash_api_key(susp_key),
        )
        tgt = Target(platform_id=plat.id, external_username=f"clip_tgt_{suffix}", status="active")
        session.add_all([u, susp, tgt])
        await session.flush()
        session.add(UserTarget(user_id=u.id, target_id=tgt.id, status="active"))
        sess = RecordingSession(target_id=tgt.id, status="completed")
        session.add(sess)
        await session.flush()

        # Write a full session manifest on local media dir & verify storyboard filters to clip range
        prefix = f"tiktok/{tgt.external_username}/{sess.id}"
        clip_key = f"{prefix}/clip_deadbeef.m3u8"
        rf = RecordingFile(
            session_id=sess.id,
            owner_user_id=u.id,
            storage_key=clip_key,
            thumbnail_key=f"{prefix}/thumb.webp",
            storyboard_key=f"{prefix}/storyboard.jpg",
            file_size_bytes=2048,
            duration_seconds=20,
            format="hls",
            segment_count=2,
            start_seg_idx=6,
            end_seg_idx=7,
            state="active",
        )
        session.add(rf)
        await session.flush()
        session.add(UserRecording(user_id=u.id, recording_file_id=rf.id))

        # Seed TelegramObject segments 0..10 so _synthesize_manifest_body could leak if unchecked
        for idx in range(11):
            session.add(
                TelegramObject(
                    storage_key=f"{prefix}/seg_{idx:05d}.ts",
                    file_id=f"fid_{suffix}_{idx}",
                    message_id=200 + idx,
                    chat_id="-1001",
                    size_bytes=1024,
                    content_type="video/mp2t",
                    state="uploaded",
                )
            )
        await session.commit()
        rec_id = rf.id

    # Missing clip_*.m3u8 in _synthesize_manifest_body must raise 404 (never synthesize full session)
    dummy_store = MagicMock()
    dummy_settings = Settings(telegram_cache_dir=str(tmp_path))
    with pytest.raises(HTTPException) as exc_nf:
        await _synthesize_manifest_body(
            dummy_store,
            f"{prefix}/clip_missing12.m3u8",
            dummy_settings,
            str(tmp_path / "missing.m3u8"),
            persist_cache=False,
        )
    assert exc_nf.value.status_code == 404

    # Existing clip_*.m3u8 fallback respects RecordingFile [start_seg_idx..end_seg_idx]
    body = await _synthesize_manifest_body(
        dummy_store,
        clip_key,
        dummy_settings,
        str(tmp_path / "clip.m3u8"),
        persist_cache=False,
    )
    assert "seg_00006.ts" in body and "seg_00007.ts" in body
    assert "seg_00000.ts" not in body and "seg_00010.ts" not in body

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Out-of-range explicit segment in seek-hint is rejected
        r_oob = await client.post(
            f"/api/v1/recordings/{rec_id}/seek-hint?segment=2",
            headers={"Authorization": f"Bearer {user_key}"},
        )
        assert r_oob.status_code in (204, 403)
        if r_oob.status_code == 403:
            assert "range" in r_oob.json()["detail"].lower()

        # Suspended user denied on storyboard & thumbnail
        r_susp = await client.get(
            f"/api/v1/recordings/{rec_id}/storyboard.vtt",
            headers={"Authorization": f"Bearer {susp_key}"},
        )
        assert r_susp.status_code == 403


@pytest.mark.asyncio
async def test_pause_clip_forgery_byos_immutability_and_mkv_window_finalize(monkeypatch) -> None:
    await _ensure_schema()
    suffix = uuid4().hex[:6]

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        user_a = User(
            email=f"byos_a_{suffix}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            telegram_chat_id="-100111222",
            telegram_bot_token=encrypt_db_secret("999:BOT_ALPHA"),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        user_b = User(
            email=f"byos_b_{suffix}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        tgt = Target(platform_id=plat.id, external_username=f"byos_chan_{suffix}", status="active")
        session.add_all([user_a, user_b, tgt])
        await session.flush()

        # Solo BYOS watcher -> snapshot credentials onto RecordingSession
        ut_a = UserTarget(user_id=user_a.id, target_id=tgt.id, status="active")
        session.add(ut_a)
        await session.flush()
        sess = RecordingSession(target_id=tgt.id, status="recording")
        session.add(sess)
        await session.flush()

        chat_id, bot_tok = await pin_session_storage_routing(session, sess)
        assert chat_id == "-100111222"
        assert bot_tok == "999:BOT_ALPHA"
        assert sess.storage_mode == "byos"

        # Mid-stream: User A clears BYOS and User B joins as conflicting watcher
        user_a.telegram_chat_id = None
        user_a.telegram_bot_token = None
        session.add(UserTarget(user_id=user_b.id, target_id=tgt.id, status="active"))
        await session.commit()

        # Pinned RecordingSession must remain immutable mid-stream!
        c2, b2 = await get_session_storage_credentials(session, sess.id)
        assert c2 == "-100111222"
        assert b2 == "999:BOT_ALPHA"

        # Fresh session on shared conflicting target defaults cleanly to system storage
        c3, b3 = await resolve_initial_session_storage_credentials(session, tgt.id)
        assert (c3, b3) == (None, None)

        # Paused watcher without prior window MUST NOT mint a legacy clip when allow_legacy_synth=False
        ut_a.status = "paused"
        await session.flush()
        closed_windows = await close_user_window_for_target(
            session, user_a.id, tgt.id, stop_session_too=False, allow_legacy_synth=False
        )
        assert closed_windows == []

        # Non-HLS (MP4) multi-window session finalization creates ONE RecordingFile + TWO UserRecording rows
        sess.status = "completed"
        await session.flush()
        sess_mkv = RecordingSession(target_id=tgt.id, status="finalizing")
        session.add(sess_mkv)
        await session.flush()
        session.add_all(
            [
                UserRecordingWindow(
                    session_id=sess_mkv.id,
                    user_id=user_a.id,
                    target_id=tgt.id,
                    started_at=utc_now(),
                    start_seg_idx=0,
                    status="recording",
                ),
                UserRecordingWindow(
                    session_id=sess_mkv.id,
                    user_id=user_b.id,
                    target_id=tgt.id,
                    started_at=utc_now(),
                    start_seg_idx=0,
                    status="recording",
                ),
            ]
        )
        await session.commit()
        mkv_sid = sess_mkv.id
        tgt_id = tgt.id
        uid_a, uid_b = user_a.id, user_b.id

    from apps.postprocess_worker.window_finalize import (
        finalize_session_recordings_for_windows,
        sweep_finalizing_windows_once,
    )

    created = await finalize_session_recordings_for_windows(
        mkv_sid,
        target_id=tgt_id,
        master_storage_key=f"tiktok/byos/{mkv_sid}/final.mp4",
        master_file_size=4096,
        master_duration=30,
        master_format="mp4",
        master_segment_count=0,
        db_scope=session_scope,
    )
    assert len(created) == 1
    async with session_scope() as session:
        ur_users = set(
            (
                await session.execute(
                    select(UserRecording.user_id).where(
                        UserRecording.recording_file_id == created[0].id
                    )
                )
            )
            .scalars()
            .all()
        )
        assert ur_users == {uid_a, uid_b}

        # Stuck "recording" window on a failed session must be reaped to "empty" by sweep_finalizing_windows_once
        mkv_row = await session.get(RecordingSession, mkv_sid)
        if mkv_row is not None:
            mkv_row.status = "completed"
            await session.flush()
        failed_sess = RecordingSession(target_id=tgt_id, status="failed")
        session.add(failed_sess)
        await session.flush()
        stuck_win = UserRecordingWindow(
            session_id=failed_sess.id,
            user_id=uid_a,
            target_id=tgt_id,
            started_at=utc_now(),
            start_seg_idx=0,
            status="recording",
        )
        session.add(stuck_win)
        await session.commit()
        stuck_wid = stuck_win.id

    await sweep_finalizing_windows_once()
    async with session_scope() as session:
        reaped = await session.get(UserRecordingWindow, stuck_wid)
        assert reaped is not None and reaped.status == "empty"


@pytest.mark.asyncio
async def test_retention_zero_noop_and_cleanup_empty_tenant_safe(monkeypatch) -> None:
    await _ensure_schema()
    from apps.postprocess_worker.deletion import retention_cleanup
    from apps.worker.queue import finalize_queue

    monkeypatch.setattr(finalize_queue, "put_unique", AsyncMock(return_value=True))
    settings = get_settings()
    key_a = generate_api_key()
    key_b = generate_api_key()
    suffix = uuid4().hex[:6]

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        ua = User(email=f"clean_a_{suffix}@ex.com", role="member", api_key_hash=hash_api_key(key_a))
        ub = User(email=f"clean_b_{suffix}@ex.com", role="member", api_key_hash=hash_api_key(key_b))
        tgt = Target(platform_id=plat.id, external_username=f"clean_t_{suffix}", status="active")
        session.add_all([ua, ub, tgt])
        await session.flush()
        session.add_all(
            [
                UserTarget(user_id=ua.id, target_id=tgt.id, status="active"),
                UserTarget(user_id=ub.id, target_id=tgt.id, status="active"),
            ]
        )
        sess = RecordingSession(target_id=tgt.id, status="completed")
        session.add(sess)
        await session.flush()

        empty_shared = RecordingFile(
            session_id=sess.id,
            storage_key=f"tiktok/{tgt.external_username}/{sess.id}/clip_empty.m3u8",
            file_size_bytes=0,
            duration_seconds=0,
            state="active",
            created_at=utc_now() - timedelta(days=400),
        )
        valid_shared = RecordingFile(
            session_id=sess.id,
            owner_user_id=ub.id,
            storage_key=f"tiktok/{tgt.external_username}/{sess.id}/index.m3u8",
            file_size_bytes=8192,
            duration_seconds=60,
            state="active",
            created_at=utc_now() - timedelta(days=400),
        )
        session.add_all([empty_shared, valid_shared])
        await session.flush()
        session.add_all(
            [
                UserRecording(user_id=ua.id, recording_file_id=empty_shared.id),
                UserRecording(user_id=ub.id, recording_file_id=empty_shared.id),
                UserRecording(user_id=ub.id, recording_file_id=valid_shared.id),
            ]
        )
        await session.commit()
        empty_id, valid_id, sess_id = empty_shared.id, valid_shared.id, sess.id

    # RETENTION_DAYS=0 disables auto-purge instead of deleting everything immediately!
    monkeypatch.setattr(settings, "retention_days", 0)
    await retention_cleanup()
    async with session_scope() as session:
        assert (await session.get(RecordingFile, valid_id)).state == "active"

    # User A calls cleanup-empty: shared empty file still linked to User B -> NOT deleting, session stays completed!
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        res = await client.post(
            "/api/v1/recordings/cleanup-empty",
            headers={"Authorization": f"Bearer {key_a}"},
        )
        assert res.status_code == 200

    async with session_scope() as session:
        ef = await session.get(RecordingFile, empty_id)
        rs = await session.get(RecordingSession, sess_id)
        assert ef.state == "active"
        assert rs.status == "completed"


@pytest.mark.asyncio
async def test_admin_scope_mine_discovery_cache_and_sse_isolation(monkeypatch) -> None:
    await _ensure_schema()
    discovery_router.reset_cache()
    suffix = uuid4().hex[:6]
    admin_email = f"adm_scope_{suffix}@ex.com"
    settings = get_settings()
    monkeypatch.setattr(settings, "admin_emails", admin_email)
    adm_key = generate_api_key()
    mem_a_key = generate_api_key()
    mem_b_key = generate_api_key()

    async with session_scope() as session:
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        adm = User(email=admin_email, role="owner", api_key_hash=hash_api_key(adm_key))
        mem_a = User(email=f"ma_{suffix}@ex.com", role="member", api_key_hash=hash_api_key(mem_a_key))
        mem_b = User(email=f"mb_{suffix}@ex.com", role="member", api_key_hash=hash_api_key(mem_b_key))
        session.add_all([adm, mem_a, mem_b])
        await session.flush()

        mem_only_tgt = Target(
            platform_id=plat.id,
            external_username=f"secret_member_chan_{suffix}",
            status="active",
            is_live=True,
        )
        session.add(mem_only_tgt)
        await session.flush()
        session.add(UserTarget(user_id=mem_a.id, target_id=mem_only_tgt.id, status="active"))
        mem_sess = RecordingSession(target_id=mem_only_tgt.id, status="recording")
        session.add(mem_sess)
        await session.flush()
        await session.commit()
        adm_id, ma_id, mb_id = adm.id, mem_a.id, mem_b.id
        mem_tgt_id, mem_sess_id = mem_only_tgt.id, mem_sess.id

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Admin default scope="mine" must NOT leak Member's private live target or session
        ov_mine = await client.get("/api/v1/overview/snapshot", headers={"Authorization": f"Bearer {adm_key}"})
        assert ov_mine.status_code == 200
        sess_mine = await client.get(
            f"/api/v1/sessions/{mem_sess_id}",
            headers={"Authorization": f"Bearer {adm_key}"},
        )
        assert sess_mine.status_code == 404
        sess_all = await client.get(
            f"/api/v1/sessions/{mem_sess_id}?scope=all",
            headers={"Authorization": f"Bearer {adm_key}"},
        )
        assert sess_all.status_code == 200

        # Discovery cache isolates Member A's DB watchlist from Member B even for matching query
        fake_adapter = MagicMock()
        fake_adapter.search_profiles = AsyncMock(return_value=[])
        with patch("apps.api.routers.discovery.get_adapter", AsyncMock(return_value=fake_adapter)):
            r_a = await client.get(
                f"/api/v1/discovery/search?platform=tiktok&q=secret_member_chan_{suffix}",
                headers={"Authorization": f"Bearer {mem_a_key}"},
            )
            r_b = await client.get(
                f"/api/v1/discovery/search?platform=tiktok&q=secret_member_chan_{suffix}",
                headers={"Authorization": f"Bearer {mem_b_key}"},
            )
            assert any(i["username"] == mem_only_tgt.external_username for i in r_a.json()["results"])
            assert not any(i["username"] == mem_only_tgt.external_username for i in r_b.json()["results"])

            # LIKE wildcard escaping: q="%%%" must NOT dump unrelated DB targets
            r_wild = await client.get(
                "/api/v1/discovery/search?platform=tiktok&q=%%%",
                headers={"Authorization": f"Bearer {mem_a_key}"},
            )
            assert r_wild.json()["results"] == []

    # SharedPollSnapshot with scope="mine" keeps Admin isolated from Member's private sessions/deletes
    shared = SharedPollSnapshot(
        admin_user_ids={adm_id},
        privileged_user_ids={adm_id},
        found_user_ids={adm_id, ma_id, mb_id},
        suspended_user_ids=set(),
        user_targets={adm_id: set(), ma_id: {mem_tgt_id}, mb_id: set()},
        user_active_targets={adm_id: set(), ma_id: {mem_tgt_id}, mb_id: set()},
        all_sessions=[(mem_sess_id, "recording", mem_tgt_id, None, None, None, 0, 0, 0, 0, None)],
        live_targets={mem_tgt_id},
        deleting_files=[(uuid4(), 1, 2, "deleting", None, mem_tgt_id, ma_id)],
        deleting_watchers={},
    )
    adm_rows, adm_live, adm_del = slice_snapshot_for_user(shared, adm_id, scope="mine")
    assert adm_rows == [] and adm_live == set() and adm_del == []
    bc = SSEBroadcaster()
    assert await bc._process_user(adm_id, set(), shared=shared, scope="mine") == (False, [])


@pytest.mark.asyncio
async def test_billing_payos_spoof_vietqr_outgoing_polar_replay_and_cross_tenant_blocks(
    monkeypatch,
) -> None:
    await _ensure_schema()
    from packages.billing.providers import PayOSProvider, VietQRProvider

    settings = get_settings()
    secret_raw = "0123456789abcdef0123456789abcdef"
    whsec = "whsec_" + base64.b64encode(secret_raw.encode("ascii")).decode("ascii")
    monkeypatch.setattr(settings, "polar_webhook_secret", whsec)
    monkeypatch.setattr(settings, "billing_webhook_secret", "payos-secret-test")

    # 1. PayOS unsigned top-level fields CANNOT spoof signed `data`; failure code rejects
    data_obj = {
        "amount": 5000,
        "description": "Thanh toan order",
        "reference": "PAYOS-REAL-1",
    }
    canon = "&".join(f"{k}={data_obj[k]}" for k in sorted(data_obj.keys()))
    sig = hmac.new(b"payos-secret-test", canon.encode("utf-8"), hashlib.sha256).hexdigest()
    spoofed_body = json.dumps(
        {
            "code": "00",
            "success": True,
            "order_code": "SKZZZZ9999",
            "transferAmount": 9999999,
            "data": data_obj,
            "signature": sig,
        }
    ).encode("utf-8")
    payos = PayOSProvider()
    v_spoof = payos.verify_webhook({}, spoofed_body, settings)
    assert v_spoof.order_code is None
    assert v_spoof.paid_amount == 5000

    failed_body = json.dumps({"code": "09", "success": False, "data": data_obj, "signature": sig}).encode("utf-8")
    assert payos.verify_webhook({}, failed_body, settings).event_type == "payment_failed"

    # 2. VietQR/SePay outgoing transfer ignored
    vqr = VietQRProvider()
    out_res = vqr.verify_webhook(
        {"Authorization": "Apikey payos-secret-test"},
        b'{"content":"SKABCDEF12","transferAmount":299000,"transferType":"out","referenceCode":"TX1"}',
        settings,
    )
    assert out_res.event_type == "ignored_outgoing" and out_res.order_code is None

    # 3. Polar webhook-id replay dedup + cross-tenant email revoke block + $0 coupon order
    suffix = uuid4().hex[:6]
    async with session_scope() as session:
        victim = User(
            email=f"victim_{suffix}@ex.com",
            role="member",
            plan_tier=PLAN_STUDIO,
            plan_expires_at=utc_now() + timedelta(days=30),
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(victim)
        await session.flush()
        active_order = PaymentOrder(
            order_code=f"SK{uuid4().hex[:8].upper()}",
            user_id=victim.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=0,
            currency="USD",
            duration_days=30,
            status="paid",
            provider="polar",
            provider_tx_id=f"polar:ord_free_{suffix}",
            polar_subscription_id=f"sub_legit_{suffix}",
            expires_at=utc_now() + timedelta(days=1),
        )
        session.add(active_order)
        await session.commit()
        victim_id = victim.id
        order_code = active_order.order_code

    # Cross-tenant unlinked email-only subscription.revoked (wrong sub ID, no external_id) MUST NOT revoke victim
    revoke_spoof = json.dumps(
        {
            "type": "subscription.revoked",
            "data": {
                "id": f"sub_foreign_{suffix}",
                "status": "canceled",
                "customer": {"email": f"victim_{suffix}@ex.com"},
            },
        }
    ).encode("utf-8")
    def _make_req(body_bytes: bytes, hdrs: dict[str, str]):
        async def _stream():
            yield body_bytes

        return SimpleNamespace(
            headers=hdrs,
            stream=_stream,
            body=AsyncMock(return_value=body_bytes),
            state=SimpleNamespace(lang="en"),
        )

    wid1 = f"msg_{uuid4().hex[:10]}"
    hdrs1 = _sign_polar_std(revoke_spoof, whsec, webhook_id=wid1)
    async with session_scope() as session:
        res1 = await billing_router.billing_webhook(
            "polar",
            _make_req(revoke_spoof, hdrs1),
            db=session,
        )
        assert res1.status == "ignored"
        # Replaying exact same webhook-id is caught atomically by ProcessedWebhookEvent
        res2 = await billing_router.billing_webhook(
            "polar",
            _make_req(revoke_spoof, hdrs1),
            db=session,
        )
        assert res2.status == "duplicate_webhook"
        u_after = await session.get(User, victim_id)
        assert u_after.plan_tier == PLAN_STUDIO

    # Admin refund of $0 coupon order succeeds without calling gateway refund API
    monkeypatch.setattr(settings, "polar_access_token", "polar_test_token")
    async with session_scope() as session:
        adm = User(
            email=f"adm_bill_{suffix}@ex.com",
            role="owner",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(adm)
        await session.commit()
        adm_id = adm.id

    async with session_scope() as session:
        adm = await session.get(User, adm_id)
        out = await billing_router.refund_billing_order(
            order_code,
            billing_router.AdminRefundIn(
                issue_gateway_refund=True,
                cancel_subscription=False,
                suspend_user=False,
            ),
            admin=adm,
            db=session,
        )
        assert out.refunded is True
        po = (
            await session.execute(select(PaymentOrder).where(PaymentOrder.order_code == order_code))
        ).scalar_one()
        assert po.status == "refunded"

    # Clean up PaymentOrder & ProcessedWebhookEvent so downstream tests running delete(User) do not trip FK constraints.
    async with session_scope() as session:
        await session.execute(delete(PaymentOrder).where(PaymentOrder.order_code == order_code))
        await session.execute(
            delete(ProcessedWebhookEvent).where(ProcessedWebhookEvent.webhook_id == wid1)
        )


@pytest.mark.asyncio
async def test_nodes_ssrf_pinning_header_strip_and_notify_user_scoping(monkeypatch) -> None:
    await _ensure_schema()
    from apps.api.routers._nodes_stream import renditions_to_candidates
    from apps.postprocess_worker.notify import dispatch_event
    from packages.adapters.base import StreamRendition

    # 1. Cookie / Authorization stripped from stream headers before edge dispatch
    cands = renditions_to_candidates(
        [
            StreamRendition(
                quality="source",
                protocol="flv",
                url="https://pull-flv-a.tiktokcdn.com/stream.flv",
                headers={
                    "Cookie": "secret_session=abc",
                    "Authorization": "Bearer supersecret",
                    "Referer": "https://www.tiktok.com/",
                },
            )
        ]
    )
    assert "Cookie" not in cands[0]["headers"]
    assert "Authorization" not in cands[0]["headers"]
    assert cands[0]["headers"]["Referer"] == "https://www.tiktok.com/"

    # 2. SSRF transport blocks DNS rebinding resolution to loopback/private IP at connect time
    transport = create_ssrf_safe_transport(
        getaddrinfo_fn=lambda h, p, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))]
    )
    with pytest.raises(httpcore.ConnectError):
        await transport._pool._network_backend.connect_tcp("evil.rebind.example", 443)

    # 3. Node re-register preserves paused status
    suffix = uuid4().hex[:6]
    node_token = f"nodetok_{uuid4().hex}"
    node_name = f"edge-paused-{suffix}"
    async with session_scope() as session:
        n = WorkerNode(node_name=node_name, status="paused")
        session.add(n)
        await session.flush()
        session.add(
            EdgeNodeToken(
                node_id=n.id,
                token_hash=hashlib.sha256(node_token.encode("utf-8")).hexdigest(),
                scopes=["heartbeat", "jobs", "progress", "upload", "export"],
                expires_at=utc_now() + timedelta(days=30),
            )
        )
        await session.commit()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        reg = await client.post(
            "/api/v1/nodes/register",
            json={"node_name": node_name, "auth_token": node_token},
        )
        assert reg.status_code == 200
    async with session_scope() as session:
        n_db = (
            await session.execute(select(WorkerNode).where(WorkerNode.node_name == node_name))
        ).scalar_one()
        assert n_db.status == "paused"

    # 4. dispatch_event with user_ids delivers ONLY to specified tenant webhook
    async with session_scope() as session:
        ua = User(email=f"hooks_a_{suffix}@ex.com", api_key_hash=hash_api_key(generate_api_key()))
        ub = User(email=f"hooks_b_{suffix}@ex.com", api_key_hash=hash_api_key(generate_api_key()))
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        tgt = Target(platform_id=plat.id, external_username=f"hook_t_{suffix}", status="active")
        session.add_all([ua, ub, tgt])
        await session.flush()
        session.add_all(
            [
                UserTarget(user_id=ua.id, target_id=tgt.id, status="active"),
                UserTarget(user_id=ub.id, target_id=tgt.id, status="active"),
                Webhook(
                    user_id=ua.id,
                    target_id=tgt.id,
                    url="https://hooks-a.example.com/ok",
                    event_types=["recording.finished"],
                    secret=encrypt_db_secret("sec_a"),
                ),
                Webhook(
                    user_id=ub.id,
                    target_id=tgt.id,
                    url="https://hooks-b.example.com/nope",
                    event_types=["recording.finished"],
                    secret=encrypt_db_secret("sec_b"),
                ),
            ]
        )
        await session.commit()
        ua_id, tgt_id = ua.id, tgt.id

    sent_urls: list[str] = []

    class _MockAsyncClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, **k):
            sent_urls.append(url)
            return SimpleNamespace(status_code=200)

    monkeypatch.setattr("apps.postprocess_worker.notify.httpx.AsyncClient", _MockAsyncClient)
    monkeypatch.setattr(
        "apps.postprocess_worker.notify.socket.getaddrinfo",
        lambda h, p, *a, **k: [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 0))],
    )
    await dispatch_event("recording.finished", tgt_id, {"clip": "ok"}, user_ids=[ua_id])
    assert sent_urls == ["https://hooks-a.example.com/ok"]

    # Clean up Webhook rows (ForeignKey users.id without ON DELETE CASCADE) for downstream DB tests.
    async with session_scope() as session:
        await session.execute(delete(Webhook).where(Webhook.target_id == tgt_id))

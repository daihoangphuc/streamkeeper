"""Tests for 2 vCPU / 1 GiB scalability upgrades:
1. Telegram adaptive pacing wired in send_document + multi-chat sharding + early cache accounting.
2. Recorder batched heartbeat watcher + ffprobe concurrency semaphore.
3. TikTok offline fast-path skipping heavy HTML scrapes.
4. Smart Tiered Poller (Hot/Warm/Cold/Paused, skip active sessions, batch cap, bulk flush).
5. Target bulk creation API + unlimited quota (`<= 0`) + URL normalization.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from apps.api.routers.targets import _normalize_username, create_target, create_targets_bulk
from apps.api.schemas import TargetBulkCreate, TargetCreate
from apps.poller import main as poller
from apps.recorder_worker import main as recorder_main
from apps.recorder_worker import supervisor
from packages.adapters.base import LiveStatus, ResolvedTarget
from packages.adapters.tiktok.strategies import WebScraperStrategy
from packages.core.domain import QualityPref
from packages.core.settings import Settings, get_settings
from packages.db.models import Base, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope
from packages.storage import cache_accounting
from packages.storage.telegram import TelegramStorage
from packages.storage.telegram_client import TelegramClient


class _DummyRequest:
    def __init__(self):
        self.state = MagicMock()
        self.state.lang = "vi"


@pytest.mark.asyncio
async def test_adaptive_upload_pacing_wired_in_send_document(tmp_path):
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-100100",
        telegram_api_base="https://api.telegram.org",
        telegram_min_api_interval=0.0,
        telegram_min_upload_interval=0.2,
        telegram_max_retries=3,
        telegram_adaptive_rate_limit=True,
    )
    client = TelegramClient(settings)
    seg = tmp_path / "seg_00000.ts"
    seg.write_bytes(b"0123456789")

    resp_429 = MagicMock()
    resp_429.status_code = 429
    resp_429.json.return_value = {"parameters": {"retry_after": 1.5}}

    resp_ok = MagicMock()
    resp_ok.status_code = 200
    resp_ok.raise_for_status = MagicMock()
    resp_ok.json.return_value = {
        "ok": True,
        "result": {"message_id": 1, "document": {"file_id": "fid", "file_size": 10}},
    }

    calls = 0

    async def fake_post(*args, **kwargs):
        nonlocal calls
        calls += 1
        return resp_429 if calls == 1 else resp_ok

    client._client.post = AsyncMock(side_effect=fake_post)

    async def fast_sleep(_delay):
        return None

    with patch("asyncio.sleep", fast_sleep):
        await client.send_document(str(seg), seg.name)
        assert client._upload_interval > 0.2

        slowed = client._upload_interval
        for _ in range(10):
            await client.send_document(str(seg), seg.name)

    assert client._upload_interval < slowed
    await client.close()


@pytest.mark.asyncio
async def test_archive_chat_sharding_and_early_cache_accounting(tmp_path, monkeypatch):
    cache_dir = tmp_path / "tg-cache"
    cache_accounting.scan_baseline(str(cache_dir))

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001",
        telegram_archive_chat_ids="-1002,-1003",
        telegram_early_cache_segments=3,
        telegram_cache_dir=str(cache_dir),
        telegram_min_upload_interval=0.0,
        telegram_min_api_interval=0.0,
    )
    assert settings.archive_chat_ids_pool == ["-1001", "-1002", "-1003"]

    storage = TelegramStorage(settings)
    assert storage.client.choose_chat_id("tiktok/u/rec1/seg_00000.ts") == storage.client.choose_chat_id(
        "tiktok/u/rec1/seg_00008.ts"
    )

    test_db = tmp_path / "tg_shard.sqlite"
    test_engine = create_async_engine(f"sqlite+aiosqlite:///{test_db}")
    factory = async_sessionmaker(test_engine, expire_on_commit=False)
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def mock_scope():
        async with factory() as s:
            yield s
            await s.commit()

    monkeypatch.setattr("packages.storage.telegram.session_scope", mock_scope)
    sent_chats: list[str | None] = []

    async def fake_send_document(path, filename, content_type, chat_id=None, bot_token=None):
        sent_chats.append(chat_id)
        return {
            "file_id": f"f_{filename}",
            "message_id": 100,
            "chat_id": chat_id or "-1001",
            "file_size": 12,
        }

    storage.client.send_document = AsyncMock(side_effect=fake_send_document)

    seg2 = tmp_path / "seg_00002.ts"
    seg2.write_bytes(b"aaaaaaaaaaaa")
    seg3 = tmp_path / "seg_00003.ts"
    seg3.write_bytes(b"bbbbbbbbbbbb")

    await storage.upload_file(str(seg2), "tiktok/u/rec1/seg_00002.ts", "video/mp2t")
    await storage.upload_file(str(seg3), "tiktok/u/rec1/seg_00003.ts", "video/mp2t")

    assert len(sent_chats) == 2
    assert sent_chats[0] == sent_chats[1]
    assert sent_chats[0] in settings.archive_chat_ids_pool

    # seg_00002 is within first 3 -> cached and accounted; seg_00003 -> not early-cached
    assert (cache_dir / "tiktok/u/rec1/seg_00002.ts").exists()
    assert not (cache_dir / "tiktok/u/rec1/seg_00003.ts").exists()
    files_map, total_bytes, _, _ = cache_accounting.snapshot()
    assert str(cache_dir / "tiktok/u/rec1/seg_00002.ts") in files_map
    assert total_bytes >= 12

    await storage.client.close()
    await test_engine.dispose()


@pytest.mark.asyncio
async def test_recorder_batch_heartbeat_and_probe_semaphore(tmp_path, monkeypatch):
    test_engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'hb.sqlite'}")
    factory = async_sessionmaker(test_engine, expire_on_commit=False)
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    async with factory() as session:
        plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
        session.add(plat)
        await session.flush()
        tgt1 = Target(platform_id=plat.id, external_username="hb_user_1")
        tgt2 = Target(platform_id=plat.id, external_username="hb_user_2")
        session.add_all([tgt1, tgt2])
        await session.flush()
        old_hb = datetime(2020, 1, 1, tzinfo=UTC)
        s1 = RecordingSession(target_id=tgt1.id, status="recording", heartbeat_at=old_hb)
        s2 = RecordingSession(target_id=tgt2.id, status="recording", heartbeat_at=old_hb)
        session.add_all([s1, s2])
        await session.commit()
        id1, id2 = s1.id, s2.id

    @asynccontextmanager
    async def mock_scope():
        async with factory() as s:
            yield s
            await s.commit()

    monkeypatch.setattr("apps.recorder_worker.main.session_scope", mock_scope)
    running = {object(): id1, object(): id2}
    task = asyncio.create_task(recorder_main._heartbeat_watcher(running, 0.05))
    await asyncio.sleep(0.18)
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)

    async with factory() as session:
        r1 = await session.get(RecordingSession, id1)
        r2 = await session.get(RecordingSession, id2)
        assert r1.heartbeat_at.year >= 2026
        assert r2.heartbeat_at.year >= 2026

    # Probe semaphore bounds concurrency
    settings = get_settings()
    orig_conc = settings.recorder_probe_concurrency
    settings.recorder_probe_concurrency = 2
    active = 0
    max_active = 0

    class FakeProc:
        returncode = 0

        async def communicate(self):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            await asyncio.sleep(0.03)
            active -= 1
            return b"video\n", b""

    async def fake_exec(*args, **kwargs):
        return FakeProc()

    try:
        with patch("asyncio.create_subprocess_exec", side_effect=fake_exec):
            results = await asyncio.gather(
                *(supervisor.verify_stream_flowing(f"https://example.com/{i}.flv") for i in range(6))
            )
        assert all(results)
        assert max_active == 2
    finally:
        settings.recorder_probe_concurrency = orig_conc
        await test_engine.dispose()


@pytest.mark.asyncio
async def test_tiktok_offline_fast_path_skips_html():
    client = MagicMock()
    client.settings = MagicMock()
    client.settings.tiktok_cookie_session = ""
    client.settings.tiktok_proxy_pool_url = ""
    client.settings.tiktok_worker_resolver_url = ""
    client.resolve_via_worker = AsyncMock(return_value=None)
    client.get_json = AsyncMock(
        return_value={
            "data": {
                "user": {
                    "uniqueId": "offline_creator",
                    "id": "999111",
                    "nickname": "Offline Creator",
                    "avatarMedium": "https://img.example/off.jpg",
                    "roomId": "",
                }
            }
        }
    )
    client.get_text = AsyncMock(side_effect=AssertionError("HTML scrape must not run on authoritative offline"))

    strat = WebScraperStrategy(client)
    status = await strat.live_status(
        ResolvedTarget(platform_code="tiktok", external_username="offline_creator")
    )
    assert status.is_live is False
    assert status.display_name == "Offline Creator"
    assert status.avatar_url == "https://img.example/off.jpg"
    client.get_text.assert_not_called()


@pytest.mark.asyncio
async def test_poller_tiered_skip_active_and_bulk_flush(tmp_path, monkeypatch):
    test_engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'poller_tier.sqlite'}")
    factory = async_sessionmaker(test_engine, expire_on_commit=False)
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    now = datetime.now(UTC)

    class TierSettings:
        poller_max_concurrency = 5
        poller_default_interval_seconds = 60
        poller_circuit_breaker_threshold = 5
        poller_max_batch_per_tick = 2
        poller_skip_active_sessions = True
        poller_paused_interval_seconds = 300
        poller_tiered_enabled = True

    s = TierSettings()
    t_hot = Target(status="active", check_interval_seconds=60, last_checked_at=now - timedelta(seconds=70), last_live_at=now - timedelta(hours=2))
    t_warm = Target(status="active", check_interval_seconds=60, last_checked_at=now - timedelta(seconds=90), last_live_at=now - timedelta(days=3))
    t_cold = Target(status="active", check_interval_seconds=60, last_checked_at=now - timedelta(seconds=150), last_live_at=now - timedelta(days=14))
    t_paused = Target(status="paused", check_interval_seconds=60, last_checked_at=now - timedelta(seconds=120))

    assert poller._is_due(t_hot, now, 60, s) is True
    assert poller._is_due(t_warm, now, 60, s) is False  # warm=120s
    assert poller._is_due(t_cold, now, 60, s) is False  # cold=240s
    assert poller._is_due(t_paused, now, 60, s) is False  # paused=300s

    # Test poll_cycle skips active recording and caps batch at 2
    async with factory() as session:
        plat = Platform(code="tiktok", display_name="TikTok", adapter_class="dummy")
        user = User(email="tier@example.com", api_key_hash="k1")
        session.add_all([plat, user])
        await session.flush()

        from packages.db.models import UserTarget

        rec_target = Target(platform_id=plat.id, external_username="recording_now", status="active")
        d1 = Target(platform_id=plat.id, external_username="due_1", status="active")
        d2 = Target(platform_id=plat.id, external_username="due_2", status="active")
        d3 = Target(platform_id=plat.id, external_username="due_3", status="active")
        session.add_all([rec_target, d1, d2, d3])
        await session.flush()

        for t in (rec_target, d1, d2, d3):
            session.add(UserTarget(user_id=user.id, target_id=t.id))
        session.add(RecordingSession(target_id=rec_target.id, status="recording", heartbeat_at=now))
        await session.commit()
        due_names_checked: list[str] = []

    @asynccontextmanager
    async def mock_scope():
        async with factory() as sess:
            yield sess
            await sess.commit()

    monkeypatch.setattr("apps.poller.main.session_scope", mock_scope)

    class FakeAdapter:
        async def check_live(self, resolved):
            due_names_checked.append(resolved.external_username)
            return LiveStatus(is_live=False)

    class FakeRegistry:
        def get(self, _code):
            return FakeAdapter()

    await poller.poll_cycle(FakeRegistry(), s)
    assert "recording_now" not in due_names_checked
    assert len(due_names_checked) == 2

    # Verify bulk flush updated last_checked_at for the 2 checked targets
    async with factory() as session:
        checked = (
            await session.execute(select(Target).where(Target.last_checked_at.isnot(None)))
        ).scalars().all()
        assert len(checked) == 2

    await test_engine.dispose()


@pytest.mark.asyncio
async def test_targets_bulk_create_and_unlimited_quota():
    assert _normalize_username("@abc_user") == "abc_user"
    assert _normalize_username("https://www.tiktok.com/@stream.star/live?lang=vi") == "stream.star"

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = get_settings()
    orig_quota = settings.max_targets_per_user
    try:
        async with session_scope() as session:
            plat = Platform(code=f"tk_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
            # Explicit owner: only privileged roles follow
            # settings.max_targets_per_user (0 = unlimited); a default
            # "member" is capped by the free-plan limit regardless.
            user = User(email=f"bulk_{uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=uuid4().hex)
            session.add_all([plat, user])
            await session.flush()
            plat_code = plat.code
            uid = user.id

        req = _DummyRequest()
        settings.max_targets_per_user = 2

        # Exceeds quota 2 -> 400
        with pytest.raises(HTTPException) as exc_info:
            async with session_scope() as session:
                u = await session.get(User, uid)
                await create_targets_bulk(
                    TargetBulkCreate(
                        platform=plat_code,
                        usernames=["@one", "@two", "@three"],
                    ),
                    req,
                    session,
                    u,
                )
        assert exc_info.value.status_code == 400

        # 0 = unlimited quota
        settings.max_targets_per_user = 0
        async with session_scope() as session:
            u = await session.get(User, uid)
            res = await create_targets_bulk(
                TargetBulkCreate(
                    platform=plat_code,
                    usernames=[
                        f"@u1_{uuid4().hex[:4]}",
                        f"https://www.tiktok.com/@u2_{uuid4().hex[:4]}/live",
                        f"@u3_{uuid4().hex[:4]}",
                    ],
                    quality_pref=QualityPref.FHD,
                    check_interval_seconds=120,
                ),
                req,
                session,
                u,
            )
            assert res.created_count == 3
            assert res.existing_count == 0
            assert len(res.created) == 3

        async with session_scope() as session:
            u = await session.get(User, uid)
            single = await create_target(
                TargetCreate(platform=plat_code, username=f"@u4_{uuid4().hex[:4]}"),
                req,
                session,
                u,
            )
            assert single.username.startswith("u4_")
    finally:
        settings.max_targets_per_user = orig_quota

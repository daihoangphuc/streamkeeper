"""Post-patch regression tests for security hardening and performance optimizations."""
from __future__ import annotations

import os
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from sqlalchemy import select

from apps.api import auth0 as auth0_module
from apps.api.auth import generate_api_key, hash_api_key
from apps.api.main import app
from apps.api.middleware import NodeUploadLimitMiddleware, reset_rate_limit_state
from apps.api.routers import billing as billing_module
from apps.api.routers import system as system_module
from apps.api.routers.users import UserStorageUpdateIn
from apps.edge_worker.exporter import _should_attach_node_auth, run_export_job
from apps.edge_worker.recorder import _build_ffmpeg_record_cmd, run_recording_job
from apps.postprocess_worker import edge_salvage
from apps.recorder_worker.supervisor import _input_stream_args
from packages.adapters.tiktok.client import TikTokClient
from packages.core.plans import PLAN_PRICES_USD_CENTS
from packages.core.settings import Settings, get_settings
from packages.db.models import (
    Base,
    PaymentOrder,
    Platform,
    RecordingSession,
    Target,
    TelegramObject,
    User,
)
from packages.db.session import engine, session_scope, storage_key_prefix_filter
from packages.storage.local import LocalStorage
from packages.storage.telegram import TelegramStorage
from packages.telegram.userbot import verify_channel_access


async def _ensure_tables() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


def test_ffmpeg_protocol_whitelist_present_in_supervisor_and_edge_recorder() -> None:
    sup_args = _input_stream_args("hls")
    assert "-protocol_whitelist" in sup_args
    assert sup_args[sup_args.index("-protocol_whitelist") + 1] == "http,https,tcp,tls,crypto"

    sup_flv_args = _input_stream_args("flv")
    assert "-protocol_whitelist" in sup_flv_args
    assert sup_flv_args[sup_flv_args.index("-protocol_whitelist") + 1] == "http,https,tcp,tls,crypto"

    edge_cmd = _build_ffmpeg_record_cmd(
        "https://cdn.example.com/live/stream.m3u8",
        True,
        "/tmp/sdir",
        "/tmp/sdir/index.m3u8",
        0,
        "User-Agent: UA\r\n",
        "https://www.tiktok.com/",
    )
    assert "-protocol_whitelist" in edge_cmd
    wl_idx = edge_cmd.index("-protocol_whitelist")
    in_idx = edge_cmd.index("-i")
    assert wl_idx < in_idx
    assert edge_cmd[wl_idx + 1] == "http,https,tcp,tls,crypto"


@pytest.mark.asyncio
async def test_edge_worker_rejects_traversal_ids_and_scopes_node_auth() -> None:
    dummy_node = SimpleNamespace(
        master_url="https://master.example.com",
        token="secret-node-token",
        node_name="edge-test",
        _get_client=lambda: None,
    )
    with pytest.raises(ValueError, match="Invalid export job_id"):
        await run_export_job(dummy_node, {"job_id": "../../etc/passwd", "playlist_url": "/media/a.m3u8"})

    with pytest.raises(ValueError, match="Invalid recording session_id"):
        await run_recording_job(dummy_node, {"id": "../escape"})

    assert _should_attach_node_auth(
        "https://master.example.com/api/v1/media/s/index.m3u8",
        "https://master.example.com",
    )
    assert not _should_attach_node_auth(
        "https://evil.example.com/api/v1/media/s/index.m3u8",
        "https://master.example.com",
    )
    assert not _should_attach_node_auth(
        "file:///etc/passwd",
        "https://master.example.com",
    )


def test_settings_rejects_symmetric_and_none_jwt_algorithms() -> None:
    with pytest.raises(ValidationError):
        Settings(auth0_algorithms=["HS256"])
    with pytest.raises(ValidationError):
        Settings(auth0_algorithms=["none"])
    ok = Settings(auth0_algorithms=["RS256", "ES256"])
    assert ok.auth0_algorithms == ["RS256", "ES256"]


@pytest.mark.asyncio
async def test_tiktok_worker_uses_query_params_not_raw_interpolation(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, object] = {}

    async def fake_get(self, url, **kwargs):  # noqa: ANN001, ANN202
        captured["url"] = url
        captured["params"] = kwargs.get("params")
        return httpx.Response(200, json={"success": True, "is_live": False})

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    client = TikTokClient(Settings(tiktok_worker_resolver_url="https://resolver.example.com"))
    try:
        res = await client.resolve_via_worker("alice&admin=1#frag")
    finally:
        await client.close()

    assert res == {"success": True, "is_live": False}
    assert captured["url"] == "https://resolver.example.com/"
    assert captured["params"] == {"username": "alice&admin=1#frag"}


@pytest.mark.asyncio
async def test_auth0_sanitized_401_and_jwks_force_refresh_cooldown(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(auth0_module, "_TEST_JWKS_OVERRIDE", None)
    settings = get_settings()
    monkeypatch.setattr(settings, "auth0_domain", "tenant.example.com")

    with pytest.raises(HTTPException) as exc_info:
        await auth0_module._decode_and_verify_rs256(
            "not-a-valid-jwt",
            expected_audience="aud",
            verify_aud=True,
        )
    assert exc_info.value.status_code == 401
    assert exc_info.value.detail == "Invalid token header"

    # Force refresh with cooldown
    auth0_module._JWKS_CACHE.clear()
    auth0_module._JWKS_LAST_FORCE_REFRESH.clear()
    calls = 0

    async def fake_get(self, url, **kwargs):  # noqa: ANN001, ANN202
        nonlocal calls
        calls += 1
        return httpx.Response(
            200,
            json={"keys": [{"kid": f"k{calls}"}]},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    first = await auth0_module._fetch_jwks_url("test_dom", "https://tenant.example.com/.well-known/jwks.json")
    assert first["keys"][0]["kid"] == "k1"
    # First force refresh succeeds (outside cooldown)
    refreshed = await auth0_module._fetch_jwks_url(
        "test_dom", "https://tenant.example.com/.well-known/jwks.json", force_refresh=True
    )
    assert refreshed["keys"][0]["kid"] == "k2"
    # Second force refresh immediately inside 60s cooldown returns cached k2 without refetching
    throttled = await auth0_module._fetch_jwks_url(
        "test_dom", "https://tenant.example.com/.well-known/jwks.json", force_refresh=True
    )
    assert throttled["keys"][0]["kid"] == "k2"
    assert calls == 2


@pytest.mark.asyncio
async def test_user_storage_validation_blocks_path_injection() -> None:
    with pytest.raises(ValidationError):
        UserStorageUpdateIn(telegram_bot_token="123456:abc/../../sendMessage")
    with pytest.raises(ValidationError):
        UserStorageUpdateIn(telegram_chat_id="-1001234567890?extra=1")

    valid = UserStorageUpdateIn(telegram_chat_id="-1001234567890", telegram_bot_token="123456:ABCDEF_12345")
    assert valid.telegram_chat_id == "-1001234567890"

    bad_verify = await verify_channel_access("-1001234567890", bot_token="123456:bad/path")
    assert bad_verify["ok"] is False


def test_local_storage_blocks_traversal_and_symlink_escape(tmp_path) -> None:
    media_root = tmp_path / "media"
    media_root.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("top-secret", encoding="utf-8")

    storage = LocalStorage(Settings(local_media_root=str(media_root)))
    with pytest.raises(ValueError, match="invalid storage key"):
        storage.resolve("../secret.txt")
    with pytest.raises(ValueError, match="invalid storage key"):
        storage.resolve("a\x00b")

    link_path = media_root / "escape.txt"
    try:
        os.symlink(outside, link_path)
    except OSError:
        return
    with pytest.raises(ValueError, match="invalid storage key"):
        storage.resolve("escape.txt")


@pytest.mark.asyncio
async def test_system_log_ticket_rejects_suspended_admin_and_isolates_status_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _ensure_tables()
    async with session_scope() as session:
        susp_admin = User(
            email=f"susp_admin_{uuid4().hex[:6]}@example.com",
            role="admin",
            is_suspended=True,
            suspended_reason="policy",
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(susp_admin)
        await session.flush()
        susp_id = str(susp_admin.id)

    exp = int(time.time()) + 120
    sig = system_module._log_ticket_sign(susp_id, exp)
    auth_user = await system_module._authenticate_log_ticket(susp_id, str(exp), sig)
    assert auth_user is None

    # Verify per-admin cache isolation in system_status
    db_calls: list[str] = []

    def fake_host():
        return (
            system_module.HostOut(platform="p", python_version="3.13", cpu_count=1, cpu_model="x", uptime_seconds=1),
            system_module.CpuOut(percent=1.0, logical_cores=1),
            system_module.MemoryOut(total_mb=1, used_mb=1, available_mb=0, percent=100),
            system_module.SwapOut(total_mb=0, used_mb=0, percent=0),
        )

    async def fake_db(user):  # noqa: ANN001
        db_calls.append(str(user.id))
        return (
            system_module.DatabaseOut(ok=True, latency_ms=1.0, backend="sqlite"),
            system_module.CountsOut(users=1, targets=len(db_calls), live_targets=0, active_sessions=0, recordings=1),
            system_module.WorkersOut(registered=0, online=0),
        )

    monkeypatch.setattr(system_module, "_host_info", fake_host)
    monkeypatch.setattr(
        system_module,
        "_process_info",
        lambda: system_module.ProcessOut(pid=1, uptime_seconds=1, cpu_percent=0, rss_mb=1, vms_mb=1, threads=1),
    )
    monkeypatch.setattr(system_module, "_disks", lambda _s: [])
    monkeypatch.setattr(system_module, "_cgroup_info", lambda: system_module.CgroupOut(available=False))
    monkeypatch.setattr(system_module, "_database_status", fake_db)
    monkeypatch.setattr(system_module, "_status_cache", None)
    monkeypatch.setattr(
        system_module,
        "get_settings",
        lambda: SimpleNamespace(
            env="test",
            system_status_cache_ttl_seconds=30.0,
            admin_emails_set=set(),
        ),
    )

    admin_a = SimpleNamespace(id=uuid4(), email="a@example.com")
    admin_b = SimpleNamespace(id=uuid4(), email="b@example.com")
    res_a = await system_module.system_status(admin_a)
    res_b = await system_module.system_status(admin_b)
    assert res_a is not res_b
    assert res_a.counts.targets == 1
    assert res_b.counts.targets == 2


@pytest.mark.asyncio
async def test_nodes_rate_limit_and_chunked_upload_limit(monkeypatch: pytest.MonkeyPatch) -> None:
    await _ensure_tables()
    settings = get_settings()
    monkeypatch.setattr(settings, "rate_limit_api_requests_per_minute", 3)
    monkeypatch.setattr(settings, "rate_limit_auth_failures_per_minute", 2)
    reset_rate_limit_state()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 1. Missing x-node-auth on /api/v1/nodes/* is rate-limited + triggers 401 lockout
        for _ in range(2):
            r = await client.post(
                "/api/v1/nodes/heartbeat",
                headers={"X-Forwarded-For": "198.51.100.201"},
                json={"node_name": "n1"},
            )
            assert r.status_code == 401
        r_blocked = await client.post(
            "/api/v1/nodes/heartbeat",
            headers={"X-Forwarded-For": "198.51.100.201"},
            json={"node_name": "n1"},
        )
        assert r_blocked.status_code == 429

        # 2. Invalid x-node-auth (len >= 8) also triggers 401 brute-force lockout
        for _ in range(2):
            r = await client.post(
                "/api/v1/nodes/heartbeat",
                headers={
                    "X-Forwarded-For": "198.51.100.202",
                    "x-node-auth": "wrong_node_token_12345",
                },
                json={"node_name": "n1"},
            )
            assert r.status_code == 401
        r_node_locked = await client.post(
            "/api/v1/nodes/heartbeat",
            headers={
                "X-Forwarded-For": "198.51.100.202",
                "x-node-auth": "wrong_node_token_12345",
            },
            json={"node_name": "n1"},
        )
        assert r_node_locked.status_code == 429

    # 3. Chunked upload (no Content-Length) exceeding NodeUploadLimitMiddleware limit gets 413
    async def dummy_app(scope, receive, send):  # noqa: ANN001
        while True:
            msg = await receive()
            if not msg.get("more_body", False):
                break
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    mw = NodeUploadLimitMiddleware(dummy_app)
    chunks = [b"x" * (2 * 1024 * 1024), b"y" * (2 * 1024 * 1024)]  # 4 MB > 3 MB upload-manifest limit
    idx = 0

    async def fake_receive():
        nonlocal idx
        if idx < len(chunks):
            body = chunks[idx]
            idx += 1
            return {"type": "http.request", "body": body, "more_body": idx < len(chunks)}
        return {"type": "http.request", "body": b"", "more_body": False}

    sent: list[dict] = []

    async def fake_send(msg):  # noqa: ANN001
        sent.append(msg)

    scope = {
        "type": "http",
        "path": "/api/v1/nodes/upload-manifest",
        "raw_path": b"/api/v1/nodes/upload-manifest",
        "headers": [(b"transfer-encoding", b"chunked")],
    }
    await mw(scope, fake_receive, fake_send)
    assert sent[0]["status"] == 413


@pytest.mark.asyncio
async def test_storage_key_prefix_filter_does_not_treat_underscore_as_wildcard() -> None:
    await _ensure_tables()
    tag = uuid4().hex[:6]
    key_match = f"tiktok/alice_{tag}/seg_00001.ts"
    key_other = f"tiktok/aliceX{tag}/seg_00001.ts"
    async with session_scope() as session:
        session.add_all(
            [
                TelegramObject(storage_key=key_match, content_type="video/mp2t", state="uploaded", size_bytes=100),
                TelegramObject(storage_key=key_other, content_type="video/mp2t", state="uploaded", size_bytes=100),
            ]
        )

    async with session_scope() as session:
        found = (
            await session.execute(
                select(TelegramObject.storage_key).where(
                    storage_key_prefix_filter(TelegramObject.storage_key, f"tiktok/alice_{tag}/")
                )
            )
        ).scalars().all()
    assert found == [key_match]


@pytest.mark.asyncio
async def test_telegram_storage_byos_skips_cross_tenant_dedup(tmp_path) -> None:
    await _ensure_tables()
    sample = tmp_path / "thumb.jpg"
    sample.write_bytes(b"\xff\xd8\xff\xe0byos-isolation-test")

    storage = TelegramStorage(
        Settings(
            telegram_bot_token="111111:system_default_token_1234",
            telegram_chat_id="-1001111111",
            telegram_cache_dir=str(tmp_path / "cache"),
        )
    )
    import hashlib

    sha = hashlib.sha256(sample.read_bytes()).hexdigest()
    async with session_scope() as session:
        session.add(
            TelegramObject(
                storage_key=f"sys/{uuid4().hex}/thumb.jpg",
                file_id="sys_file_id_1",
                message_id=10,
                chat_id="-1001111111",
                bot_id="111111",
                size_bytes=sample.stat().st_size,
                sha256=sha,
                content_type="image/jpeg",
                state="uploaded",
            )
        )

    upload_single_mock = AsyncMock(
        return_value=SimpleNamespace(key="byos/thumb.jpg", size_bytes=sample.stat().st_size)
    )
    storage._upload_single = upload_single_mock  # type: ignore[method-assign]

    await storage.upload_file(
        str(sample),
        f"byos/{uuid4().hex}/thumb.jpg",
        "image/jpeg",
        chat_id="-1009999999",
        bot_token="999999:byos_custom_token_12345",
    )
    upload_single_mock.assert_awaited_once()


@pytest.mark.asyncio
async def test_edge_salvage_numeric_sort_and_retryable_on_finalize_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _ensure_tables()
    unsorted = [("seg_100000.ts", 10), ("seg_00002.ts", 10), ("seg_99999.ts", 10)]
    unsorted.sort(key=edge_salvage._seg_sort_key)
    assert [name for name, _ in unsorted] == ["seg_00002.ts", "seg_99999.ts", "seg_100000.ts"]

    async with session_scope() as session:
        plat = Platform(code=f"p_{uuid4().hex[:6]}", display_name="TikTok", adapter_class="dummy")
        session.add(plat)
        await session.flush()
        tgt = Target(platform_id=plat.id, external_username=f"u_{uuid4().hex[:6]}", status="active")
        session.add(tgt)
        await session.flush()
        sess = RecordingSession(target_id=tgt.id, status="recording", phase="recording", worker_id="edge-1")
        session.add(sess)
        await session.flush()
        sid = sess.id
        session.add(
            TelegramObject(
                storage_key=f"{sid}/seg_00001.ts",
                file_id="f1",
                message_id=1,
                chat_id="-1001",
                size_bytes=188,
                content_type="video/mp2t",
                state="uploaded",
            )
        )

    class _OkStorage:
        supports_local_path = False

        async def upload_file(self, path, key, content_type, **_kwargs):  # noqa: ANN001
            return SimpleNamespace(key=key, size_bytes=10)

    monkeypatch.setattr(edge_salvage, "get_storage", lambda _s=None: _OkStorage())

    async def boom_finalize(*_args, **_kwargs):  # noqa: ANN001
        raise RuntimeError("transient finalize failure")

    monkeypatch.setattr(edge_salvage, "finalize_session_recordings_for_windows", boom_finalize)

    with pytest.raises(RuntimeError, match="transient finalize failure"):
        await edge_salvage.salvage_edge_session(sid, spawn_continuation=False)

    # Session must NOT have been prematurely marked finished so retry stays possible
    async with session_scope() as session:
        refreshed = await session.get(RecordingSession, sid)
        assert refreshed is not None
        assert refreshed.status == "recording"


@pytest.mark.asyncio
async def test_billing_bulk_expire_and_admin_summary_sql_aggregates() -> None:
    await _ensure_tables()
    now = datetime.now(UTC)
    async with session_scope() as session:
        admin = User(email=f"adm_{uuid4().hex[:6]}@example.com", role="owner", plan_tier="unlimited")
        pro_user = User(
            email=f"pro_{uuid4().hex[:6]}@example.com",
            role="member",
            plan_tier="pro",
            plan_expires_at=now + timedelta(days=20),
        )
        session.add_all([admin, pro_user])
        await session.flush()

        paid_order = PaymentOrder(
            order_code=f"SKP{uuid4().hex[:8].upper()}",
            user_id=pro_user.id,
            plan_tier="pro",
            billing_cycle="monthly",
            amount_vnd=900,
            currency="USD",
            duration_days=30,
            status="paid",
            provider="polar",
            paid_at=now - timedelta(days=2),
            expires_at=now + timedelta(days=1),
        )
        overdue_order = PaymentOrder(
            order_code=f"SKO{uuid4().hex[:8].upper()}",
            user_id=pro_user.id,
            plan_tier="pro",
            billing_cycle="monthly",
            amount_vnd=900,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            expires_at=now - timedelta(minutes=10),
        )
        session.add_all([paid_order, overdue_order])
        await session.flush()
        overdue_code = overdue_order.order_code
        paid_code = paid_order.order_code

    async with session_scope() as session:
        u = await session.get(User, pro_user.id)
        orders = await billing_module.list_my_billing_orders(user=u, db=session)
        by_code = {o.order_code: o for o in orders}
        assert by_code[overdue_code].status == "expired"
        assert by_code[paid_code].status == "paid"

        a = await session.get(User, admin.id)
        summary = await billing_module.get_admin_billing_summary(_admin=a, db=session)
        assert summary.paid_orders_count >= 1
        assert summary.net_revenue_usd_cents >= 900
        assert summary.revenue_30d_usd_cents >= 900
        assert summary.mrr_estimate_usd_cents >= PLAN_PRICES_USD_CENTS["pro"]["monthly"]
        assert any(o.order_code == paid_code for o in summary.recent_orders)

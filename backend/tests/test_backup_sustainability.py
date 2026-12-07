"""Tests for Step 1 sustainability upgrades: 3-2-1 backup isolation, >18MB off-site R2/B2,
DB TTL pruning, presigned PUT URLs, HEAD object checks, and B2 region inference.
"""
from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import select

from apps.postprocess_worker import maintenance
from packages.core.settings import Settings, get_settings
from packages.db.models import (
    AuditLog,
    Base,
    Platform,
    ProcessedWebhookEvent,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
)
from packages.db.session import engine, session_scope
from packages.storage.r2_offload import (
    R2OffloadClient,
    infer_s3_region,
    is_b2_configured,
    is_r2_early_segment_key,
    presign_r2_put_url,
    sign_aws_sigv4_presigned_url,
)


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


def test_infer_s3_region_and_early_segment_filter() -> None:
    assert infer_s3_region("https://abc12345678.r2.cloudflarestorage.com", "auto") == "auto"
    assert infer_s3_region("https://s3.us-west-004.backblazeb2.com", "auto") == "us-west-004"
    assert infer_s3_region("https://s3.ap-southeast-1.amazonaws.com", "auto") == "ap-southeast-1"
    assert infer_s3_region("https://s3.us-west-004.backblazeb2.com", "eu-central-003") == "eu-central-003"

    assert is_r2_early_segment_key("sess-1/seg_00000.ts", 2) is True
    assert is_r2_early_segment_key("sess-1/seg_00001.ts", 2) is True
    assert is_r2_early_segment_key("sess-1/seg_00001_p0.ts", 2) is True
    assert is_r2_early_segment_key("sess-1/seg_00002.ts", 2) is False
    assert is_r2_early_segment_key("sess-1/seg_00000.ts", 0) is False
    assert is_r2_early_segment_key("../escape/seg_00000.ts", 3) is False


def test_sigv4_presigned_put_url_and_b2_config() -> None:
    url = sign_aws_sigv4_presigned_url(
        method="PUT",
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        key="exports/job123.mp4",
        access_key_id="AKIA_TEST",
        secret_access_key="SECRET_TEST",
        expires_seconds=900,
        region="auto",
        now_utc=datetime(2026, 12, 7, 10, 0, 0, tzinfo=UTC),
    )
    parts = urlsplit(url)
    qs = parse_qs(parts.query)
    assert parts.scheme == "https"
    assert parts.path == "/streamkeeper-assets/exports/job123.mp4"
    assert qs["X-Amz-Algorithm"] == ["AWS4-HMAC-SHA256"]
    assert qs["X-Amz-Credential"] == ["AKIA_TEST/20261207/auto/s3/aws4_request"]
    assert qs["X-Amz-Expires"] == ["900"]
    assert qs["X-Amz-SignedHeaders"] == ["host"]
    assert len(qs["X-Amz-Signature"][0]) == 64

    cfg = Settings(
        secret_key="test",
        database_url="sqlite+aiosqlite:///tmp/b2_test.db",
        r2_account_id="acc12345678",
        r2_bucket="streamkeeper-assets",
        r2_access_key_id="AK_R2",
        r2_secret_access_key="SK_R2",
        b2_endpoint_url="https://s3.us-west-004.backblazeb2.com",
        b2_bucket="streamkeeper-dr",
        b2_access_key_id="AK_B2",
        b2_secret_access_key="SK_B2",
    )
    assert is_b2_configured(cfg) is True
    assert presign_r2_put_url(cfg, "exports/job999.mp4") is not None
    assert presign_r2_put_url(cfg, "../escape.mp4") is None


@pytest.mark.asyncio
async def test_r2_client_head_object_and_put_bytes() -> None:
    objects: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "PUT":
            objects[request.url.path] = request.content
            return httpx.Response(200)
        if request.method == "HEAD":
            data = objects.get(request.url.path)
            if data is None:
                return httpx.Response(404)
            return httpx.Response(200, headers={"Content-Length": str(len(data))})
        return httpx.Response(405)

    client = R2OffloadClient(
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        access_key_id="AK",
        secret_access_key="SK",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
        assert await client.head_object("exports/a.mp4", client=http) is None
        assert await client.put_bytes(b"ftypisom1234", "exports/a.mp4", "video/mp4", client=http) is True
        assert await client.head_object("exports/a.mp4", client=http) == 12


@pytest.mark.asyncio
async def test_backup_over_18mb_still_uploads_to_r2_and_b2_and_alerts(monkeypatch, tmp_path) -> None:
    db_path = tmp_path / "oversized.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()

    # Force compressed limit tiny so the test runs instantaneously without creating >18MB random bytes.
    monkeypatch.setattr(maintenance, "SQLITE_BACKUP_MAX_BYTES", 10)

    r2_keys: list[str] = []
    b2_keys: list[str] = []
    alerts: list[tuple[str, str]] = []
    tg_called = False

    async def fake_r2(_settings, _path: str, key: str) -> bool:
        r2_keys.append(key)
        return True

    async def fake_b2(_settings, _path: str, key: str) -> bool:
        b2_keys.append(key)
        return True

    async def fake_alert(_settings, alert_key: str, *, severity: str, **_kwargs) -> bool:
        alerts.append((alert_key, severity))
        return True

    class FailTgStorage:
        async def upload_file(self, *_args, **_kwargs):
            nonlocal tg_called
            tg_called = True
            raise AssertionError("Telegram should be skipped when compressed backup exceeds 18MB limit")

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(maintenance, "mirror_backup_to_r2", fake_r2)
    monkeypatch.setattr(maintenance, "mirror_backup_to_b2", fake_b2)
    monkeypatch.setattr(maintenance, "emit_alert", fake_alert)
    monkeypatch.setattr(maintenance, "get_storage", lambda _s: FailTgStorage())

    await maintenance._run_one_backup(settings, str(db_path))

    assert tg_called is False
    assert len(r2_keys) == 1
    assert len(b2_keys) == 1
    assert alerts == [("backup_telegram_oversized", "warning")]


@pytest.mark.asyncio
async def test_backup_telegram_failure_does_not_block_r2_or_b2(monkeypatch, tmp_path) -> None:
    db_path = tmp_path / "small.db"
    conn = sqlite3.connect(db_path)
    conn.execute("CREATE TABLE t (id INTEGER PRIMARY KEY)")
    conn.commit()
    conn.close()

    r2_keys: list[str] = []
    b2_keys: list[str] = []

    async def fake_r2(_settings, _path: str, key: str) -> bool:
        r2_keys.append(key)
        return True

    async def fake_b2(_settings, _path: str, key: str) -> bool:
        b2_keys.append(key)
        return True

    class BrokenTgStorage:
        async def upload_file(self, *_args, **_kwargs):
            raise RuntimeError("Telegram FloodWait 429")

    settings = get_settings()
    monkeypatch.setattr(settings, "storage_backend", "telegram")
    monkeypatch.setattr(maintenance, "mirror_backup_to_r2", fake_r2)
    monkeypatch.setattr(maintenance, "mirror_backup_to_b2", fake_b2)
    monkeypatch.setattr(maintenance, "get_storage", lambda _s: BrokenTgStorage())

    await maintenance._run_one_backup(settings, str(db_path))

    assert len(r2_keys) == 1
    assert len(b2_keys) == 1


@pytest.mark.asyncio
async def test_prune_stale_db_rows_removes_expired_and_preserves_recent_and_active(monkeypatch) -> None:
    await _setup_db()
    tag = uuid4().hex[:8]
    now = datetime.now(UTC)

    old_deleted_key = f"prune-old-del-{tag}/seg_00000.ts"
    recent_deleted_key = f"prune-new-del-{tag}/seg_00000.ts"
    referenced_deleted_key = f"prune-ref-del-{tag}/index.m3u8"
    old_webhook_id = f"wh-old-{tag}"
    new_webhook_id = f"wh-new-{tag}"

    async with session_scope() as session:
        plat = (
            await session.execute(select(Platform).where(Platform.code == f"p_{tag}"))
        ).scalar_one_or_none()
        if plat is None:
            plat = Platform(
                code=f"p_{tag}",
                display_name="Test",
                adapter_class="packages.adapters.dummy.adapter:DummyAdapter",
            )
            session.add(plat)
            await session.flush()
        tgt = Target(platform_id=plat.id, external_username=f"u_{tag}")
        session.add(tgt)
        await session.flush()
        sess = RecordingSession(target_id=tgt.id, status="finished")
        session.add(sess)
        await session.flush()
        session.add(
            RecordingFile(
                session_id=sess.id,
                storage_key=referenced_deleted_key,
                state="active",
                format="hls",
            )
        )
        session.add_all(
            [
                TelegramObject(
                    storage_key=old_deleted_key,
                    content_type="video/mp2t",
                    state="deleted",
                    updated_at=now - timedelta(days=45),
                ),
                TelegramObject(
                    storage_key=recent_deleted_key,
                    content_type="video/mp2t",
                    state="deleted",
                    updated_at=now - timedelta(days=5),
                ),
                TelegramObject(
                    storage_key=referenced_deleted_key,
                    content_type="application/x-mpegURL",
                    state="deleted",
                    updated_at=now - timedelta(days=45),
                ),
                ProcessedWebhookEvent(
                    provider="polar",
                    webhook_id=old_webhook_id,
                    received_at=now - timedelta(days=45),
                ),
                ProcessedWebhookEvent(
                    provider="polar",
                    webhook_id=new_webhook_id,
                    received_at=now - timedelta(days=2),
                ),
                AuditLog(
                    action=f"old.audit.{tag}",
                    resource_type="test",
                    created_at=now - timedelta(days=200),
                ),
                AuditLog(
                    action=f"new.audit.{tag}",
                    resource_type="test",
                    created_at=now - timedelta(days=10),
                ),
            ]
        )

    settings = get_settings()
    monkeypatch.setattr(settings, "db_prune_deleted_objects_days", 30)
    monkeypatch.setattr(settings, "db_prune_webhook_events_days", 30)
    monkeypatch.setattr(settings, "db_prune_audit_logs_days", 180)

    counts = await maintenance.prune_stale_db_rows(settings)
    assert counts["telegram_objects"] >= 1
    assert counts["processed_webhook_events"] >= 1
    assert counts["audit_logs"] >= 1

    async with session_scope() as session:
        remaining_keys = set(
            (
                await session.execute(
                    select(TelegramObject.storage_key).where(
                        TelegramObject.storage_key.in_(
                            [old_deleted_key, recent_deleted_key, referenced_deleted_key]
                        )
                    )
                )
            )
            .scalars()
            .all()
        )
        assert old_deleted_key not in remaining_keys
        assert recent_deleted_key in remaining_keys
        assert referenced_deleted_key in remaining_keys

        remaining_wh = set(
            (
                await session.execute(
                    select(ProcessedWebhookEvent.webhook_id).where(
                        ProcessedWebhookEvent.webhook_id.in_([old_webhook_id, new_webhook_id])
                    )
                )
            )
            .scalars()
            .all()
        )
        assert remaining_wh == {new_webhook_id}

        remaining_audits = set(
            (
                await session.execute(
                    select(AuditLog.action).where(
                        AuditLog.action.in_([f"old.audit.{tag}", f"new.audit.{tag}"])
                    )
                )
            )
            .scalars()
            .all()
        )
        assert remaining_audits == {f"new.audit.{tag}"}

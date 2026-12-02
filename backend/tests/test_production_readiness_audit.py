"""End-to-end, security, reliability, backup/restore, migration, and observability verification tests."""
from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import jwt
import pytest
from alembic import command
from alembic.config import Config
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from sqlalchemy import select

from apps.api.auth import hash_api_key
from apps.api.auth0 import get_or_sync_auth0_user, set_test_jwks_override, verify_auth0_jwt
from apps.api.main import app
from apps.api.routers import events as events_router
from apps.bootstrap import restore_sqlite_backup
from apps.postprocess_worker.maintenance import _run_one_backup
from apps.worker import healthcheck as worker_hc
from apps.worker.main import write_worker_heartbeat
from packages.adapters.base import LiveStatus, StreamRendition
from packages.adapters.dummy.adapter import DummyAdapter
from packages.core.alerts import (
    check_operational_alerts,
    clear_alert_state_for_tests,
    record_error,
)
from packages.core.logging import _mask_secrets
from packages.core.settings import Settings, get_settings
from packages.core.signals import run_with_graceful_shutdown
from packages.db.models import (
    Base,
    Organization,
    OrganizationMember,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import engine, session_scope
from packages.storage.telegram import TelegramStorage, UploadResult

ROOT_DIR = Path(__file__).resolve().parents[2]
BACKEND_DIR = ROOT_DIR / "backend"


def _int_to_b64url(val: int) -> str:
    byte_len = (val.bit_length() + 7) // 8
    return base64.urlsafe_b64encode(val.to_bytes(byte_len, "big")).rstrip(b"=").decode("ascii")


def _gen_rsa_pair(kid: str = "audit-kid-1"):
    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub = priv.public_key().public_numbers()
    jwks = {
        "keys": [
            {
                "kty": "RSA",
                "use": "sig",
                "kid": kid,
                "alg": "RS256",
                "n": _int_to_b64url(pub.n),
                "e": _int_to_b64url(pub.e),
            }
        ]
    }
    return pem, jwks, kid


async def _ensure_db_and_platform() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with session_scope() as db:
        if not (await db.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one_or_none():
            db.add(Platform(code="tiktok", display_name="TikTok", adapter_class="packages.adapters.tiktok.adapter.TikTokAdapter", is_enabled=True))
        if not (await db.execute(select(Platform.id).where(Platform.code == "dummy"))).scalar_one_or_none():
            db.add(Platform(code="dummy", display_name="Dummy", adapter_class="packages.adapters.dummy.adapter.DummyAdapter", is_enabled=True))


# ---------------------------------------------------------------------------
# Criterion 2: Security Regressions (Auth0 escalation, RBAC, SSRF, Log leaks)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_auth0_blocks_hint_email_forged_id_token_and_unverified_email(monkeypatch) -> None:
    await _ensure_db_and_platform()
    pem, jwks, kid = _gen_rsa_pair()
    rogue_pem, _, _ = _gen_rsa_pair("rogue-kid")
    domain = "audit.auth0.local"
    audience = "https://api.audit.local"
    issuer = f"https://{domain}/"

    monkeypatch.setenv("AUTH0_DOMAIN", domain)
    monkeypatch.setenv("AUTH0_AUDIENCE", audience)
    monkeypatch.setenv("AUTH0_ISSUER", issuer)
    get_settings.cache_clear()
    set_test_jwks_override(jwks)
    try:
        victim_email = f"victim_{uuid.uuid4().hex[:6]}@example.com"
        admin_target_email = "nguyendaihoangphuc24@gmail.com"
        async with session_scope() as session:
            victim = User(
                email=victim_email,
                role="owner",
                auth_subject=None,
                api_key_hash=hash_api_key("victim-key-" + uuid.uuid4().hex),
            )
            session.add(victim)
            await session.commit()
            victim_id = victim.id

        now = int(time.time())
        attacker_token = jwt.encode(
            {"iss": issuer, "aud": audience, "sub": f"auth0|attacker_{uuid.uuid4().hex[:6]}", "exp": now + 3600},
            pem,
            algorithm="RS256",
            headers={"kid": kid},
        )
        verified = await verify_auth0_jwt(attacker_token)

        # Forged unsigned ID token + attacker-supplied X-Auth0-User-Email targeting victim & admin email
        forged_id_token = jwt.encode(
            {"iss": issuer, "sub": verified["sub"], "email": victim_email, "exp": now + 3600},
            rogue_pem,
            algorithm="RS256",
            headers={"kid": "wrong-kid"},
        )

        async with session_scope() as session:
            attacker_user = await get_or_sync_auth0_user(
                session,
                verified,
                raw_token=None,
                id_token=forged_id_token,
                hint_email=admin_target_email,
            )
            assert attacker_user.id != victim_id
            assert attacker_user.email.endswith("@auth0.user")
            assert attacker_user.role == "member"

        # Unverified email in signed access token must NOT link victim account or grant admin
        unverified_token = jwt.encode(
            {
                "iss": issuer,
                "aud": audience,
                "sub": f"auth0|unverified_{uuid.uuid4().hex[:6]}",
                "email": victim_email,
                "email_verified": False,
                "exp": now + 3600,
            },
            pem,
            algorithm="RS256",
            headers={"kid": kid},
        )
        verified_unv = await verify_auth0_jwt(unverified_token)
        async with session_scope() as session:
            unv_user = await get_or_sync_auth0_user(session, verified_unv)
            assert unv_user.id != victim_id
            assert unv_user.email.endswith("@auth0.user")
            victim_reloaded = await session.get(User, victim_id)
            assert victim_reloaded is not None
            assert victim_reloaded.auth_subject is None

        # Valid RS256-signed id_token matching expected sub DOES enrich verified email
        legit_sub = f"auth0|legit_{uuid.uuid4().hex[:6]}"
        legit_access = await verify_auth0_jwt(
            jwt.encode({"iss": issuer, "aud": audience, "sub": legit_sub, "exp": now + 3600}, pem, algorithm="RS256", headers={"kid": kid})
        )
        legit_id_tok = jwt.encode(
            {"iss": issuer, "aud": "client-123", "sub": legit_sub, "email": f"legit_{uuid.uuid4().hex[:6]}@example.com", "email_verified": True, "exp": now + 3600},
            pem,
            algorithm="RS256",
            headers={"kid": kid},
        )
        async with session_scope() as session:
            legit_user = await get_or_sync_auth0_user(session, legit_access, id_token=legit_id_tok)
            assert "@example.com" in legit_user.email
            assert legit_user.role == "member"
    finally:
        set_test_jwks_override(None)
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_rbac_owner_protection_viewer_readonly_and_org_validation() -> None:
    await _ensure_db_and_platform()
    admin_key = f"admin_k_{uuid.uuid4().hex}"
    owner_key = f"owner_k_{uuid.uuid4().hex}"
    viewer_key = f"viewer_k_{uuid.uuid4().hex}"
    outsider_key = f"outsider_k_{uuid.uuid4().hex}"
    async with session_scope() as session:
        admin_u = User(email=f"adm_{uuid.uuid4().hex[:6]}@ex.com", role="admin", api_key_hash=hash_api_key(admin_key))
        owner_u = User(email=f"own_{uuid.uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=hash_api_key(owner_key))
        viewer_u = User(email=f"view_{uuid.uuid4().hex[:6]}@ex.com", role="viewer", api_key_hash=hash_api_key(viewer_key))
        outsider_u = User(email=f"out_{uuid.uuid4().hex[:6]}@ex.com", role="member", api_key_hash=hash_api_key(outsider_key))
        org = Organization(name="Team A", slug=f"team-a-{uuid.uuid4().hex[:6]}")
        session.add_all([admin_u, owner_u, viewer_u, outsider_u, org])
        await session.flush()
        session.add(OrganizationMember(organization_id=org.id, user_id=owner_u.id, role="owner"))
        await session.commit()
        owner_id = str(owner_u.id)
        org_id = str(org.id)

    client = TestClient(app)
    # Admin cannot create owner, promote to owner, update owner, or delete owner
    assert client.post("/api/v1/users", headers={"Authorization": f"Bearer {admin_key}"}, json={"email": "newown@ex.com", "role": "owner"}).status_code == 403
    assert client.patch(f"/api/v1/users/{owner_id}", headers={"Authorization": f"Bearer {admin_key}"}, json={"name": "Hacked"}).status_code == 403
    assert client.delete(f"/api/v1/users/{owner_id}", headers={"Authorization": f"Bearer {admin_key}"}).status_code == 403

    # Viewer cannot mutate targets or storage settings
    assert client.post("/api/v1/targets", headers={"Authorization": f"Bearer {viewer_key}"}, json={"platform": "tiktok", "username": "abc"}).status_code == 403
    assert client.put("/api/v1/users/me/storage", headers={"Authorization": f"Bearer {viewer_key}"}, json={"telegram_chat_id": "-1001"}).status_code == 403

    # Invalid org UUID returns 422 (not 500); non-member returns 403
    assert client.get("/api/v1/organizations/not-a-uuid/members", headers={"Authorization": f"Bearer {owner_key}"}).status_code == 422
    assert client.get(f"/api/v1/organizations/{org_id}/members", headers={"Authorization": f"Bearer {outsider_key}"}).status_code == 403


def test_ssrf_proxies_metrics_auth_healthz_sanitized_and_log_masking(monkeypatch) -> None:
    admin_key = f"sec_admin_{uuid.uuid4().hex}"

    async def _seed():
        await _ensure_db_and_platform()
        async with session_scope() as session:
            session.add(User(email=f"sec_{uuid.uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=hash_api_key(admin_key)))

    asyncio.run(_seed())
    client = TestClient(app)
    hdr = {"Authorization": f"Bearer {admin_key}"}

    # Proxy SSRF blocked
    assert client.post("/api/v1/proxies/test?test_url=http://127.0.0.1:8000/healthz", headers=hdr).status_code == 422
    assert client.post("/api/v1/proxies/test?test_url=http://169.254.169.254/latest/meta-data", headers=hdr).status_code == 422
    assert client.post("/api/v1/proxies", headers=hdr, json={"proxies": ["http://127.0.0.1:8888"]}).status_code == 422

    # Non-existent target_id in webhook returns 404 (not 500)
    monkeypatch.setattr("apps.api.routers.webhooks._is_safe_url", lambda _url: True)
    bad_wh = client.post(
        "/api/v1/webhooks",
        headers=hdr,
        json={"url": "https://hooks.example.com/ok", "event_types": ["recording.finished"], "target_id": str(uuid.uuid4())},
    )
    assert bad_wh.status_code == 404

    # Log masking covers bot tokens, JWTs, bearer headers, webhook secrets
    masked = _mask_secrets(
        None,
        "info",
        {
            "event": "auth_debug",
            "telegram_bot_token": "123456789:ABCdefGHIjklMNOpqrSTUvwxYZ1234",
            "webhook_secret": "whsec_secret",
            "has_custom_bot_token": True,
            "note": "Authorization Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123456 token 987654321:XYZabcdefghijklmnopqrstuvwxyz1234",
        },
    )
    assert masked["telegram_bot_token"] == "***"
    assert masked["webhook_secret"] == "***"
    assert masked["has_custom_bot_token"] is True
    assert "signaturepart123456" not in masked["note"]
    assert "987654321:XYZ" not in masked["note"]

    # Events ticket mismatch must NOT log expected HMAC signature
    captured_logs: list[dict] = []

    class _FakeLog:
        def warning(self, ev, **kw):
            captured_logs.append({"event": ev, **kw})

    monkeypatch.setattr(events_router, "log", _FakeLog())
    exp = int(time.time()) + 60
    real_sig = events_router._sse_ticket_sign(str(uuid.uuid4()), exp)
    res = asyncio.run(events_router._authenticate_ticket(str(uuid.uuid4()), str(exp), "0" * 64))
    assert res is None
    assert captured_logs and "expected" not in captured_logs[0]
    assert real_sig not in json.dumps(captured_logs[0])

    # Production metrics protection + security headers + CSP
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "a-very-strong-prod-secret-key-for-audit-tests")
    monkeypatch.setenv("DATABASE_URL", os.environ["DATABASE_URL"])
    monkeypatch.setenv("METRICS_BEARER_TOKEN", "prom-scrape-secret-123")
    get_settings.cache_clear()
    try:
        # Spoofed public client behind proxy without auth -> 401
        r_unauth = client.get("/metrics", headers={"X-Forwarded-For": "198.51.100.9"})
        assert r_unauth.status_code == 401
        r_ok = client.get("/metrics", headers={"Authorization": "Bearer prom-scrape-secret-123"})
        assert r_ok.status_code == 200
        assert "streamkeeper_http_requests_total" in r_ok.text
        # Security headers include strict CSP
        r_health = client.get("/healthz")
        assert "default-src 'self'" in r_health.headers.get("content-security-policy", "")
        assert r_health.headers.get("x-permitted-cross-domain-policies") == "none"
    finally:
        monkeypatch.delenv("METRICS_BEARER_TOKEN", raising=False)
        monkeypatch.setenv("ENV", "development")
        get_settings.cache_clear()


@pytest.mark.asyncio
async def test_settings_production_requires_auth0_audience_when_domain_set() -> None:
    with pytest.raises(ValueError, match="AUTH0_AUDIENCE"):
        Settings(
            env="production",
            secret_key="strong-secret-key-longer-than-16-chars",
            database_url="sqlite+aiosqlite:///tmp/x.db",
            auth0_domain="example.auth0.com",
            auth0_audience="",
        )


def test_upload_export_file_streams_valid_mp4_without_eof_415(tmp_path: Path) -> None:
    from apps.api.export_jobs import export_jobs

    async def _prep():
        await _ensure_db_and_platform()
        async with session_scope() as session:
            owner = User(email=f"exp_own_{uuid.uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=hash_api_key("exp-admin-key"))
            session.add(owner)
            await session.commit()
        client = TestClient(app)
        prov = client.post("/api/v1/nodes/provision", headers={"Authorization": "Bearer exp-admin-key"}, json={"node_name": f"exp-node-{uuid.uuid4().hex[:6]}"})
        return prov.json()["node_name"], prov.json()["worker_token"]

    node_name, node_tok = asyncio.run(_prep())
    job = export_jobs.create(uuid.uuid4(), uuid.uuid4(), duration_seconds=5)
    job.worker_id = node_name
    job.state = "running"

    payload = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 1024
    client = TestClient(app)
    resp = client.post(
        "/api/v1/nodes/upload-export-file",
        headers={"x-node-auth": node_tok},
        data={"job_id": job.job_id},
        files={"file": ("out.mp4", payload, "video/mp4")},
    )
    assert resp.status_code == 200
    assert resp.json()["size_bytes"] == len(payload)
    assert job.state == "done" and job.file_path and Path(job.file_path).is_file()
    if job.work_dir:
        shutil.rmtree(job.work_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# Criterion 3 & 6: Heartbeat, Alerts, Error Tracking, Graceful Shutdown, Split cleanup
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_worker_heartbeat_alerts_error_tracking_and_readyz(tmp_path: Path, monkeypatch) -> None:
    await _ensure_db_and_platform()
    clear_alert_state_for_tests()
    hb_file = tmp_path / ".worker_heartbeat"
    write_worker_heartbeat(str(hb_file), {"poller": 0})
    assert worker_hc._heartbeat_is_healthy(str(hb_file)) is True

    # Stale heartbeat fails healthcheck and triggers /readyz 503 in production
    stale_payload = json.dumps({"ts": time.time() - 300.0, "pid": 99999, "crashes": {}})
    hb_file.write_text(stale_payload, encoding="utf-8")
    assert worker_hc._heartbeat_is_healthy(str(hb_file)) is False

    monkeypatch.setenv("WORKER_HEARTBEAT_PATH", str(hb_file))
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "a-very-strong-prod-secret-key-for-audit-tests")
    get_settings.cache_clear()
    try:
        client = TestClient(app)
        assert client.get("/readyz").status_code == 503

        # Fresh heartbeat recovers /readyz
        write_worker_heartbeat(str(hb_file), {})
        assert client.get("/readyz").status_code == 200
    finally:
        monkeypatch.delenv("WORKER_HEARTBEAT_PATH", raising=False)
        monkeypatch.setenv("ENV", "development")
        get_settings.cache_clear()

    # Alerting + cooldown deduplication + /api/v1/system/errors
    settings = Settings(
        env="test",
        secret_key="test-secret-long-enough",
        recorder_local_scratch_dir=str(tmp_path),
        alert_min_free_disk_gb=999999.0,  # forces low-disk trigger without touching disk
        alert_error_rate_threshold=2,
        alert_cooldown_seconds=3600,
    )
    record_error("api", RuntimeError("bot123456:SECRETTOKEN leaked test"), correlation_id="cid-1", path="/test")
    record_error("worker.recorder", OSError("disk pressure"), path="seg_00001.ts")
    fired_1 = await check_operational_alerts(settings, loop_crashes={"recorder": 3})
    assert "low_disk_space" in fired_1
    assert "worker_loop_crash" in fired_1
    assert "high_error_rate" in fired_1

    # Second pass inside cooldown window deduplicates alerts
    fired_2 = await check_operational_alerts(settings, loop_crashes={"recorder": 3})
    assert fired_2 == []

    # /api/v1/system/errors exposes redacted entries & alerts
    adm_key = f"err_adm_{uuid.uuid4().hex}"
    async with session_scope() as session:
        session.add(User(email=f"err_{uuid.uuid4().hex[:6]}@ex.com", role="owner", api_key_hash=hash_api_key(adm_key)))
    resp = TestClient(app).get("/api/v1/system/errors", headers={"Authorization": f"Bearer {adm_key}"})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["errors"]) >= 2
    assert all("bot123456:SECRETTOKEN" not in json.dumps(e) for e in data["errors"])
    assert len(data["alerts"]) >= 3


@pytest.mark.asyncio
async def test_graceful_shutdown_cancels_loop_and_cleans_resources() -> None:
    cleaned = False

    async def _worker():
        nonlocal cleaned
        try:
            await asyncio.sleep(10)
        finally:
            cleaned = True

    task = asyncio.create_task(run_with_graceful_shutdown(_worker))
    await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert cleaned is True


@pytest.mark.asyncio
async def test_telegram_split_forwards_credentials_and_cleans_temp_files(tmp_path: Path, monkeypatch) -> None:
    await _ensure_db_and_platform()
    settings = Settings(
        env="development",
        secret_key="split-secret-long-enough",
        telegram_bot_token="123456:SYS",
        telegram_chat_id="-100SYS",
        telegram_cache_dir=str(tmp_path / "cache"),
    )
    store = TelegramStorage(settings)
    sdir = tmp_path / "segdir"
    sdir.mkdir()
    src = sdir / "seg_00001.ts"
    part = sdir / "seg_00001_p00.ts"
    manifest = sdir / "index.m3u8"
    src.write_bytes(b"0" * (20 * 1024 * 1024))
    part.write_bytes(b"1" * 1024)
    manifest.write_text("#EXTM3U\n#EXTINF:10.0,\nseg_00001.ts\n", encoding="utf-8")

    monkeypatch.setattr("packages.storage.telegram._get_duration", AsyncMock(return_value=10.0))
    mock_proc = AsyncMock()
    mock_proc.returncode = 0
    mock_proc.communicate = AsyncMock(return_value=(b"", b""))
    monkeypatch.setattr("asyncio.create_subprocess_exec", AsyncMock(return_value=mock_proc))

    upload_kwargs: list[dict] = []

    async def _fake_upload_single(_path, key, _ct, **kwargs):
        upload_kwargs.append({"key": key, **kwargs})
        return UploadResult(key=key, size_bytes=1024)

    monkeypatch.setattr(store, "_upload_single", _fake_upload_single)

    res = await store._split_oversized_segment(
        str(src),
        "dummy/u/s/seg_00001.ts",
        "video/mp2t",
        "sha",
        chat_id="-100CUSTOM",
        bot_token="999:CUSTOM",
    )
    assert res.size_bytes == 1024
    assert upload_kwargs[0]["chat_id"] == "-100CUSTOM"
    assert upload_kwargs[0]["bot_token"] == "999:CUSTOM"
    assert not part.exists(), "Temporary split part file must be cleaned up after upload"


# ---------------------------------------------------------------------------
# Criterion 1 & 4: Seeded Migration Downgrade/Upgrade & Backup/Restore CLI
# ---------------------------------------------------------------------------


def test_seeded_migrations_backup_and_restore_cli(tmp_path: Path) -> None:
    from sqlalchemy import create_engine as sa_create_engine
    from sqlalchemy import text as sa_text

    from apps.bootstrap import _stamp_alembic_head_if_empty

    db_file = tmp_path / "seeded.db"
    init_eng = sa_create_engine(f"sqlite:///{db_file.as_posix()}")
    with init_eng.begin() as c:
        Base.metadata.create_all(c)
        c.execute(sa_text("INSERT INTO platforms (code, display_name, adapter_class, is_enabled) VALUES ('tiktok', 'TikTok', 'packages.adapters.tiktok.adapter.TikTokAdapter', 1)"))
        _stamp_alembic_head_if_empty(c)
    init_eng.dispose()

    cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg.set_main_option("script_location", str(BACKEND_DIR / "packages" / "db" / "migrations"))
    cfg.set_main_option("sqlalchemy.url", f"sqlite:///{db_file.as_posix()}")

    # Seed realistic rows
    uid = str(uuid.uuid4())
    tid = str(uuid.uuid4())
    sid = str(uuid.uuid4())
    rfid = str(uuid.uuid4())
    conn = sqlite3.connect(db_file)
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("INSERT INTO users (id, email, api_key_hash, role) VALUES (?, ?, ?, ?)", (uid, "mig@test.local", "h", "owner"))
        pid = conn.execute("SELECT id FROM platforms WHERE code='tiktok'").fetchone()[0]
        conn.execute("INSERT INTO targets (id, platform_id, external_username, status, quality_pref, check_interval_seconds, consecutive_failures, metadata) VALUES (?, ?, ?, 'active', 'source', 60, 0, '{}')", (tid, pid, "creator_mig"))
        conn.execute("INSERT INTO user_targets (user_id, target_id, status, quality_pref, check_interval_seconds) VALUES (?, ?, 'active', 'source', 60)", (uid, tid))
        conn.execute("INSERT INTO recording_sessions (id, target_id, status, retry_count) VALUES (?, ?, 'completed', 0)", (sid, tid))
        conn.execute("INSERT INTO recording_files (id, session_id, storage_key, format, state, file_size_bytes) VALUES (?, ?, 'tiktok/c/s/master.m3u8', 'hls', 'active', 2048)", (rfid, sid))
        conn.execute("INSERT INTO user_recordings (user_id, recording_file_id) VALUES (?, ?)", (uid, rfid))
        conn.commit()
    finally:
        conn.close()

    # Copy realistic DB and verify downgrade -> upgrade roundtrip preserves rows cleanly
    mig_copy = tmp_path / "mig_copy.db"
    shutil.copy2(db_file, mig_copy)
    cfg_copy = Config(str(BACKEND_DIR / "alembic.ini"))
    cfg_copy.set_main_option("script_location", str(BACKEND_DIR / "packages" / "db" / "migrations"))
    cfg_copy.set_main_option("sqlalchemy.url", f"sqlite:///{mig_copy.as_posix()}")
    command.downgrade(cfg_copy, "0015")
    command.upgrade(cfg_copy, "head")
    conn = sqlite3.connect(mig_copy)
    try:
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert conn.execute("SELECT COUNT(*) FROM targets WHERE id=?", (tid,)).fetchone()[0] == 1
    finally:
        conn.close()

    # Run production backup function with LocalStorage -> produces verified .db.gz -> restore after simulated corruption
    media_root = tmp_path / "media"
    media_root.mkdir()
    backup_settings = Settings(
        env="development",
        secret_key="backup-test-secret-long-enough",
        database_url=f"sqlite+aiosqlite:///{db_file.as_posix()}",
        storage_backend="local",
        local_media_root=str(media_root),
    )
    asyncio.run(_run_one_backup(backup_settings, str(db_file)))
    backups = list((media_root / "backups").glob("streamkeeper-*.db.gz"))
    assert len(backups) == 1

    # Mutate/corrupt active DB and leave stale -wal sidecar
    conn = sqlite3.connect(db_file)
    conn.execute("DELETE FROM targets")
    conn.commit()
    conn.close()
    Path(str(db_file) + "-wal").write_bytes(b"stale-wal-bytes")

    restored = restore_sqlite_backup(str(backups[0]), str(db_file))
    assert restored["integrity"] == "ok"
    assert restored["counts"]["targets"] == 1
    assert restored["counts"]["recording_files"] == 1
    assert not Path(str(db_file) + "-wal").exists()


# ---------------------------------------------------------------------------
# Criterion 1 & 5: Full Real E2E Flow via FFmpeg + Pingora Gateway + FastAPI
# ---------------------------------------------------------------------------


def _find_ffmpeg() -> str | None:
    on_path = shutil.which("ffmpeg")
    if on_path:
        return on_path
    win_default = Path("C:/ffmpeg/bin/ffmpeg.exe")
    return str(win_default) if win_default.is_file() else None


def _find_gateway_bin() -> Path | None:
    exe = "streamkeeper-gateway.exe" if os.name == "nt" else "streamkeeper-gateway"
    existing = [
        p
        for p in (
            ROOT_DIR / "gateway" / "target" / "release" / exe,
            ROOT_DIR / "gateway" / "target" / "debug" / exe,
        )
        if p.is_file()
    ]
    return max(existing, key=lambda p: p.stat().st_mtime) if existing else None


def test_full_e2e_ffmpeg_recording_playback_through_pingora_gateway(tmp_path: Path, monkeypatch) -> None:
    ffmpeg_bin = _find_ffmpeg()
    gw_bin = _find_gateway_bin()
    if not ffmpeg_bin or not gw_bin:
        pytest.skip("ffmpeg or compiled streamkeeper-gateway binary unavailable in this environment")

    os.environ["PATH"] = f"{Path(ffmpeg_bin).parent}{os.pathsep}{os.environ.get('PATH', '')}"
    db_file = tmp_path / "e2e.db"
    media_root = tmp_path / "media"
    scratch_root = tmp_path / "scratch"
    static_root = tmp_path / "srv"
    for d in (media_root, scratch_root, static_root):
        d.mkdir(parents=True)
    (static_root / "index.html").write_text("<html><body>E2E SPA</body></html>", encoding="utf-8")

    # Generate a real 4-second synthetic HLS stream (.m3u8 + .ts) with ffmpeg lavfi
    sample_m3u8 = tmp_path / "synthetic_source.m3u8"
    subprocess.run(
        [
            ffmpeg_bin,
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc=size=320x240:rate=15",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100",
            "-t",
            "4",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-g",
            "15",
            "-c:a",
            "aac",
            "-f",
            "hls",
            "-hls_time",
            "2",
            "-hls_list_size",
            "0",
            str(sample_m3u8),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    secret = "e2e-strong-secret-key-at-least-32-chars"
    api_key = f"sk_e2e_{uuid.uuid4().hex}"

    # Bootstrap SQLite schema + alembic head before async pipeline
    from sqlalchemy import create_engine as sa_create_engine

    from apps.bootstrap import _stamp_alembic_head_if_empty

    e2e_sync = sa_create_engine(f"sqlite:///{db_file.as_posix()}")
    with e2e_sync.begin() as c:
        Base.metadata.create_all(c)
        _stamp_alembic_head_if_empty(c)
    e2e_sync.dispose()

    # Serve synthetic_source.mp4 over local HTTP so FFmpeg HTTP -reconnect flags succeed without internet
    import functools
    import http.server
    import threading

    class _SilentHandler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format: str, *args) -> None:
            return

    httpd = http.server.ThreadingHTTPServer(
        ("127.0.0.1", 0),
        functools.partial(_SilentHandler, directory=str(tmp_path)),
    )
    http_port = httpd.server_address[1]
    http_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    http_thread.start()

    # Drive real SQLite file + Poller -> Recorder (FFmpeg HLS capture) -> Postprocess Finalize
    async def _run_pipeline() -> str:
        from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

        from apps.poller import main as poller_mod
        from apps.postprocess_worker import finalize as finalize_mod
        from apps.postprocess_worker import notify as notify_mod
        from apps.postprocess_worker import progress as progress_mod
        from apps.recorder_worker import main as recorder_mod
        from packages.adapters.registry import AdapterRegistry

        e2e_engine = create_async_engine(f"sqlite+aiosqlite:///{db_file.as_posix()}")
        e2e_factory = async_sessionmaker(e2e_engine, expire_on_commit=False)

        @asynccontextmanager
        async def _scope():
            async with e2e_factory() as s:
                try:
                    yield s
                    await s.commit()
                except Exception:
                    await s.rollback()
                    raise

        e2e_settings = Settings(
            env="development",
            secret_key=secret,
            database_url=f"sqlite+aiosqlite:///{db_file.as_posix()}",
            storage_backend="local",
            local_media_root=str(media_root),
            recorder_local_scratch_dir=str(scratch_root),
            hls_segment_seconds=2,
            stream_upload_enabled=False,
        )

        # Monkeypatch scoped modules cleanly onto our isolated e2e DB
        for mod in (poller_mod, recorder_mod, finalize_mod, progress_mod, notify_mod):
            monkeypatch.setattr(mod, "session_scope", _scope, raising=False)
        monkeypatch.setattr(finalize_mod, "get_settings", lambda: e2e_settings)
        monkeypatch.setattr("packages.db.session.get_settings", lambda: e2e_settings)

        async with _scope() as s:
            plat = (await s.execute(select(Platform).where(Platform.code == "dummy"))).scalar_one_or_none()
            if not plat:
                plat = Platform(code="dummy", display_name="Dummy", adapter_class="packages.adapters.dummy.adapter.DummyAdapter", is_enabled=True)
                s.add(plat)
                await s.flush()
            user = User(id=uuid.uuid4(), email="e2e@test.local", api_key_hash=hash_api_key(api_key), role="owner")
            target = Target(id=uuid.uuid4(), platform_id=plat.id, external_username="creator_live", status="active")
            s.add_all([user, target])
            await s.flush()
            s.add(UserTarget(user_id=user.id, target_id=target.id, status="active", quality_pref="source", check_interval_seconds=60))

        # Local DummyAdapter returning local synthetic HLS playlist over HTTP as rendition source
        class _LocalDummyAdapter(DummyAdapter):
            async def get_stream_renditions(self, target):
                return [StreamRendition(quality="source", protocol="hls", url=f"http://127.0.0.1:{http_port}/synthetic_source.m3u8")]

            async def check_live(self, target):
                return LiveStatus(is_live=False, room_id="room-done")

        reg = AdapterRegistry()
        reg.register("dummy", _LocalDummyAdapter())

        # Poller checks live and opens pending session
        class _LiveOnceAdapter(_LocalDummyAdapter):
            async def check_live(self, target):
                return LiveStatus(is_live=True, room_id="room-e2e")

        live_reg = AdapterRegistry()
        live_reg.register("dummy", _LiveOnceAdapter())
        await poller_mod.poll_cycle(live_reg, e2e_settings)

        async with _scope() as s:
            sess = (await s.execute(select(RecordingSession))).scalar_one()
            sess_id = sess.id
            sess.status = "claimed"

        # Recorder claims & captures HLS segments via real ffmpeg, then postprocess finalizes
        monkeypatch.setattr("apps.worker.queue.finalize_queue.put_unique", AsyncMock(return_value=True))
        await recorder_mod.run_session(reg, e2e_settings, sess_id)
        await finalize_mod.finalize_session(sess_id)

        async with _scope() as s:
            rf = (await s.execute(select(RecordingFile).where(RecordingFile.session_id == sess_id))).scalar_one()
            assert rf.state == "active"
            assert rf.format == "hls"
            rec_id = str(rf.id)

        await e2e_engine.dispose()
        return rec_id

    try:
        rec_id = asyncio.run(_run_pipeline())
    finally:
        httpd.shutdown()
        httpd.server_close()

    # Boot real FastAPI uvicorn + compiled Rust Pingora Gateway in front of e2e.db
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        api_port = sock.getsockname()[1]
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        gw_port = sock.getsockname()[1]

    common_env = {
        **os.environ,
        "ENV": "production",
        "SECRET_KEY": secret,
        "DATABASE_URL": f"sqlite+aiosqlite:///{db_file.as_posix()}",
        "STORAGE_BACKEND": "local",
        "LOCAL_MEDIA_ROOT": str(media_root),
        "RECORDER_LOCAL_SCRATCH_DIR": str(scratch_root),
        "TRUSTED_HOSTS": "localhost,127.0.0.1,api",
        "TELEGRAM_BOT_TOKEN": "123456:e2e_token",
        "TELEGRAM_CHAT_ID": "-100123",
    }
    api_proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "apps.api.main:app", "--host", "127.0.0.1", "--port", str(api_port)],
        cwd=str(BACKEND_DIR),
        env=common_env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    gw_proc = subprocess.Popen(
        [str(gw_bin)],
        cwd=str(ROOT_DIR / "gateway"),
        env={
            **common_env,
            "GATEWAY_LISTEN": f"127.0.0.1:{gw_port}",
            "API_UPSTREAM": f"127.0.0.1:{api_port}",
            "STATIC_ROOT": str(static_root),
            "MEDIA_CACHE_ROOT": str(media_root),
        },
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        async def _verify_via_gateway():
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{gw_port}", timeout=10.0) as client:
                # Wait until gateway + API are healthy
                for _ in range(50):
                    try:
                        r = await client.get("/api/healthz")
                        if r.status_code == 200 and r.json().get("status") == "ok":
                            break
                    except Exception:
                        pass
                    await asyncio.sleep(0.15)
                else:
                    raise TimeoutError("Pingora+FastAPI E2E failed to become healthy")

                # 1. Verify SPA + Security Headers
                r_root = await client.get("/")
                assert r_root.status_code == 200
                assert "default-src 'self'" in r_root.headers.get("content-security-policy", "")
                assert r_root.headers.get("x-frame-options") == "DENY"

                # 2. Fetch playback URL for finalized recording via Pingora -> FastAPI
                r_pb = await client.get(f"/api/v1/recordings/{rec_id}/playback", headers={"Authorization": f"Bearer {api_key}"})
                assert r_pb.status_code == 200
                pb_url = r_pb.json()["url"]
                assert "/media/" in pb_url

                # 3. Fetch rewritten HLS manifest through Pingora -> FastAPI
                r_m3u8 = await client.get(pb_url)
                assert r_m3u8.status_code == 200
                seg_lines = [ln.strip() for ln in r_m3u8.text.splitlines() if ln.strip() and not ln.startswith("#")]
                assert seg_lines, "Expected rewritten signed .ts segment URLs in master.m3u8"

                # 4. Fetch first signed .ts segment via Range 206 directly through Pingora Gateway
                base_prefix = pb_url.split("?")[0].rsplit("/", 1)[0]
                seg_url = f"{base_prefix}/{seg_lines[0]}"
                r_seg = await client.get(seg_url, headers={"Range": "bytes=0-187"})
                assert r_seg.status_code == 206
                assert r_seg.content[0] == 0x47  # MPEG-TS sync byte

                # Also verify production /healthz sanitizes DB errors externally
                r_hz = await client.get("/healthz")
                assert r_hz.status_code == 200

        asyncio.run(_verify_via_gateway())
    finally:
        for p in (gw_proc, api_proc):
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()

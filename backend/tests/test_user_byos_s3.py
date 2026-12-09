"""Tests for open-standard S3-compatible BYOS archive (API, encryption, SSRF, and mirroring)."""
from __future__ import annotations

import hashlib
import uuid
from datetime import UTC, datetime

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from apps.api.main import app
from packages.core.security import ENC_V1_PREFIX
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
)
from packages.db.session import SessionFactory, engine
from packages.storage import s3_byos


async def _ensure_schema_and_user(email: str, raw_api_key: str, *, role: str = "admin") -> uuid.UUID:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    key_hash = hashlib.sha256(raw_api_key.encode("utf-8")).hexdigest()
    async with SessionFactory() as db:
        existing = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if existing is not None:
            existing.api_key_hash = key_hash
            existing.role = role
            await db.commit()
            return existing.id
        u = User(
            email=email,
            name="S3 Test User",
            role=role,
            api_key_hash=key_hash,
            plan_tier="pro",
        )
        db.add(u)
        await db.commit()
        await db.refresh(u)
        return u.id


@pytest.mark.asyncio
async def test_s3_byos_api_crud_encryption_and_ssrf(monkeypatch):
    raw_key = f"sk_test_s3_{uuid.uuid4().hex}"
    email = f"s3-byos-{uuid.uuid4().hex[:8]}@example.com"
    user_id = await _ensure_schema_and_user(email, raw_key)
    headers = {"Authorization": f"Bearer {raw_key}"}

    # Allow test public hostname resolution without live DNS dependency
    real_is_safe = s3_byos.is_safe_url

    def _fake_is_safe(url: str, **kwargs):
        if "s3.us-west-004.backblazeb2.com" in url or "acct123.r2.cloudflarestorage.com" in url:
            return True
        return real_is_safe(url, **kwargs)

    monkeypatch.setattr(s3_byos, "is_safe_url", _fake_is_safe)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 0. Regular members must receive 403 on S3 BYOS management endpoints
        member_key = f"sk_test_s3_member_{uuid.uuid4().hex}"
        await _ensure_schema_and_user(f"s3-member-{uuid.uuid4().hex[:8]}@example.com", member_key, role="member")
        member_headers = {"Authorization": f"Bearer {member_key}"}
        assert (await client.get("/api/v1/users/me/storage/s3", headers=member_headers)).status_code == 403
        assert (await client.put("/api/v1/users/me/storage/s3", headers=member_headers, json={"clear": True})).status_code == 403
        assert (await client.post("/api/v1/users/me/storage/s3/test", headers=member_headers, json={})).status_code == 403

        # 1. Initially unconfigured
        r0 = await client.get("/api/v1/users/me/storage/s3", headers=headers)
        assert r0.status_code == 200
        assert r0.json()["configured"] is False
        assert r0.json()["has_secret_key"] is False

        # 2. SSRF & protocol rejections
        for bad_endpoint in (
            "http://s3.us-west-004.backblazeb2.com",
            "https://127.0.0.1:9000",
            "https://169.254.169.254",
            "https://localhost:9000",
            "https://user:pass@s3.us-west-004.backblazeb2.com",
        ):
            bad_resp = await client.put(
                "/api/v1/users/me/storage/s3",
                headers=headers,
                json={
                    "endpoint_url": bad_endpoint,
                    "bucket": "my-archive",
                    "access_key_id": "AKIA1234567890",
                    "secret_access_key": "super-secret-value-xyz",
                },
            )
            assert bad_resp.status_code == 400, f"expected 400 for {bad_endpoint}, got {bad_resp.status_code}"

        # Traversal prefix rejection
        bad_prefix = await client.put(
            "/api/v1/users/me/storage/s3",
            headers=headers,
            json={
                "endpoint_url": "https://s3.us-west-004.backblazeb2.com",
                "bucket": "my-archive",
                "access_key_id": "AKIA1234567890",
                "secret_access_key": "super-secret-value-xyz",
                "prefix": "ok/../escape",
            },
        )
        assert bad_prefix.status_code == 400

        # 3. Valid save -> encrypted at rest, masked on read, secret never returned
        save_resp = await client.put(
            "/api/v1/users/me/storage/s3",
            headers=headers,
            json={
                "endpoint_url": "https://s3.us-west-004.backblazeb2.com/",
                "bucket": "my-archive-bucket",
                "region": "auto",
                "access_key_id": "004abcdef12345678",
                "secret_access_key": "K004superSecretKeyValue999",
                "prefix": "/clips/2026/",
            },
        )
        assert save_resp.status_code == 200
        body = save_resp.json()
        assert body["configured"] is True
        assert body["endpoint_url"] == "https://s3.us-west-004.backblazeb2.com"
        assert body["region"] == "us-west-004"
        assert body["bucket"] == "my-archive-bucket"
        assert body["prefix"] == "clips/2026"
        assert body["access_key_id_masked"] == "004a…5678"
        assert body["has_secret_key"] is True
        assert "K004superSecretKeyValue999" not in save_resp.text

        # Verify encryption in SQLite
        async with SessionFactory() as db:
            db_u = await db.get(User, user_id)
            assert db_u is not None
            assert db_u.s3_access_key_id is not None and db_u.s3_access_key_id.startswith(ENC_V1_PREFIX)
            assert db_u.s3_secret_access_key is not None and db_u.s3_secret_access_key.startswith(ENC_V1_PREFIX)
            assert "K004superSecretKeyValue999" not in db_u.s3_secret_access_key

        # 4. Updating prefix without resending secret keeps existing credentials
        upd_resp = await client.put(
            "/api/v1/users/me/storage/s3",
            headers=headers,
            json={
                "endpoint_url": "https://s3.us-west-004.backblazeb2.com",
                "bucket": "my-archive-bucket",
                "prefix": "recordings",
            },
        )
        assert upd_resp.status_code == 200
        assert upd_resp.json()["prefix"] == "recordings"
        assert upd_resp.json()["configured"] is True

        # 5. Test connection endpoint exercises PUT + HEAD + DELETE via mock transport
        seen_methods: list[tuple[str, str]] = []

        def _s3_handler(request: httpx.Request) -> httpx.Response:
            seen_methods.append((request.method, request.url.path))
            if request.method == "PUT":
                return httpx.Response(200)
            if request.method == "HEAD":
                return httpx.Response(200, headers={"content-length": "64"})
            if request.method == "DELETE":
                return httpx.Response(204)
            return httpx.Response(405)

        mock_transport = httpx.MockTransport(_s3_handler)
        monkeypatch.setattr(s3_byos, "create_ssrf_safe_transport", lambda **kw: mock_transport)

        test_resp = await client.post("/api/v1/users/me/storage/s3/test", headers=headers, json={})
        assert test_resp.status_code == 200
        assert test_resp.json()["ok"] is True
        assert [m for m, _ in seen_methods] == ["PUT", "HEAD", "DELETE"]
        assert all("/my-archive-bucket/recordings/.streamkeeper-probe-" in p for _, p in seen_methods)

        # 6. Clear disconnects cleanly
        clear_resp = await client.put(
            "/api/v1/users/me/storage/s3",
            headers=headers,
            json={"clear": True},
        )
        assert clear_resp.status_code == 200
        assert clear_resp.json()["configured"] is False
        assert clear_resp.json()["has_secret_key"] is False


@pytest.mark.asyncio
async def test_mirror_recording_to_user_s3_best_effort(tmp_path):
    raw_key = f"sk_test_mirror_{uuid.uuid4().hex}"
    email = f"s3-mirror-{uuid.uuid4().hex[:8]}@example.com"
    user_id = await _ensure_schema_and_user(email, raw_key)

    from packages.core.security import encrypt_db_secret

    async with SessionFactory() as db:
        u = await db.get(User, user_id)
        assert u is not None
        u.s3_endpoint_url = "https://acct123.r2.cloudflarestorage.com"
        u.s3_region = "auto"
        u.s3_bucket = "user-mirror-bucket"
        u.s3_access_key_id = encrypt_db_secret("AKIA_MIRROR_123456")
        u.s3_secret_access_key = encrypt_db_secret("SECRET_MIRROR_789012")
        u.s3_prefix = "sk-backup"

        plat = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one_or_none()
        if plat is None:
            plat = Platform(code="tiktok", display_name="TikTok", adapter_class="TikTokAdapter")
            db.add(plat)
            await db.flush()

        target = Target(
            platform_id=plat.id,
            external_username=f"mirror_user_{uuid.uuid4().hex[:6]}",
        )
        db.add(target)
        await db.flush()

        rec_sess = RecordingSession(target_id=target.id, status="completed")
        db.add(rec_sess)
        await db.flush()

        rec_file = RecordingFile(
            session_id=rec_sess.id,
            owner_user_id=user_id,
            storage_key=f"tiktok/{target.external_username}/{rec_sess.id}/index.m3u8",
            thumbnail_key=f"tiktok/{target.external_username}/{rec_sess.id}/thumb.webp",
            format="hls",
            duration_seconds=20,
            file_size_bytes=4096,
            segment_count=2,
            start_seg_idx=0,
            end_seg_idx=1,
            created_at=datetime.now(UTC),
        )
        db.add(rec_file)
        await db.flush()
        db.add(UserRecording(user_id=user_id, recording_file_id=rec_file.id))
        await db.commit()
        await db.refresh(rec_file)

        # Create local scratch files: index.m3u8, thumb.webp, seg_00000.ts, seg_00001.ts, seg_00002.ts (out of window!)
        scratch = tmp_path / str(rec_sess.id)
        scratch.mkdir(parents=True)
        (scratch / "index.m3u8").write_text("#EXTM3U\n#EXTINF:10,\nseg_00000.ts\n#EXT-X-ENDLIST\n", encoding="utf-8")
        (scratch / "thumb.webp").write_bytes(b"RIFF....WEBP")
        (scratch / "seg_00000.ts").write_bytes(b"\x47" * 188)
        (scratch / "seg_00001.ts").write_bytes(b"\x47" * 188)
        (scratch / "seg_00002.ts").write_bytes(b"\x47" * 188)

        uploaded_paths: list[str] = []

        def _ok_handler(request: httpx.Request) -> httpx.Response:
            if request.method == "PUT":
                uploaded_paths.append(request.url.path)
                return httpx.Response(200)
            return httpx.Response(404)

        summary = await s3_byos.mirror_recording_to_user_s3(
            db,
            rec_file,
            local_scratch_dir=str(scratch),
            transport=httpx.MockTransport(_ok_handler),
            validate_ssrf=False,
        )
        assert summary["users_mirrored"] == 1
        assert summary["errors"] == 0
        # Sidecar + index.m3u8 + thumb.webp + seg_00000.ts + seg_00001.ts (seg_00002.ts excluded!)
        assert summary["objects_uploaded"] == 5
        assert any(".recording-" in p and p.endswith(".json") for p in uploaded_paths)
        assert any(p.endswith("/index.m3u8") for p in uploaded_paths)
        assert any(p.endswith("/seg_00000.ts") for p in uploaded_paths)
        assert any(p.endswith("/seg_00001.ts") for p in uploaded_paths)
        assert not any(p.endswith("/seg_00002.ts") for p in uploaded_paths)

        # Best-effort failure safety: upstream 500 or network error must NEVER raise
        def _boom_handler(_request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("simulated S3 outage")

        fail_summary = await s3_byos.mirror_recording_to_user_s3(
            db,
            rec_file,
            local_scratch_dir=str(scratch),
            transport=httpx.MockTransport(_boom_handler),
            validate_ssrf=False,
        )
        assert fail_summary["users_mirrored"] == 0
        assert fail_summary["errors"] == 1

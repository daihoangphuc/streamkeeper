"""Production security hardening regression suite (F-01 through F-12)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import uuid
from datetime import timedelta
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, select

from apps.api.auth import generate_api_key, hash_api_key
from apps.api.export_engine import (
    export_ffmpeg_args,
    export_reencode_args,
    write_cached_export_playlist,
)
from apps.api.main import app
from apps.api.middleware import reset_rate_limit_state
from apps.api.oidc import (
    get_or_sync_oidc_user,
    set_test_jwks_override,
    verify_google_id_token,
)
from apps.api.routers import billing
from apps.api.routers.events import _authenticate_ticket, _sse_ticket_sign
from apps.api.routers.media import _safe_content_disposition_filename
from apps.api.routers.proxies import _is_safe_proxy_entry
from apps.api.schemas import TargetCreate
from packages.core.hls import validate_safe_hls_manifest
from packages.core.net import is_safe_url
from packages.core.plans import PLAN_FREE, PLAN_STUDIO
from packages.core.security import ENC_V1_PREFIX, decrypt_db_secret, encrypt_db_secret
from packages.core.settings import Settings, get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    Base,
    PaymentOrder,
    Platform,
    RecordingSession,
    Target,
    User,
    UserTarget,
    Webhook,
)
from packages.db.session import engine, session_scope
from packages.db.storage_routing import get_session_storage_credentials


@pytest.fixture(autouse=True)
async def _cleanup_fk_child_rows():
    yield
    try:
        async with session_scope() as session:
            await session.execute(delete(PaymentOrder))
            await session.execute(delete(Webhook))
            await session.commit()
    except Exception:  # noqa: BLE001
        pass


async def _ensure_schema() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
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


def _sign_polar(raw: bytes, secret: str) -> dict[str, str]:
    wid = f"msg_sec_{uuid.uuid4().hex[:8]}"
    ts = str(int(time.time()))
    signed = f"{wid}.{ts}.".encode() + raw
    sig = base64.b64encode(hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()).decode(
        "ascii"
    )
    return {
        "webhook-id": wid,
        "webhook-timestamp": ts,
        "webhook-signature": f"v1,{sig}",
    }


def _make_req(body: bytes, headers: dict[str, str]):
    class _Req:
        def __init__(self) -> None:
            self.headers = headers
            self._body = body

        async def stream(self):
            yield self._body

    return _Req()


# ---------------------------------------------------------------------------
# F-01: Billing Currency Confusion & Missing-Amount / Discount Bypass
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f01_legacy_vnd_webhook_cannot_fulfill_polar_usd_order(monkeypatch):
    await _ensure_schema()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_webhook_secret", "sepay_sec_f01")

    async with session_scope() as session:
        user = User(
            email=f"f01_u_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(user)
        await session.flush()

        usd_order = PaymentOrder(
            order_code=f"SK{uuid.uuid4().hex[:8].upper()}",
            user_id=user.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="yearly",
            amount_vnd=12999,  # USD cents ($129.99)
            currency="USD",
            duration_days=365,
            status="pending",
            provider="polar",
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        session.add(usd_order)
        await session.commit()

        # Attacker sends a 12,999 VND SePay transfer referencing the USD Polar order code
        sepay_body = json.dumps(
            {
                "id": f"sepay_{uuid.uuid4().hex[:8]}",
                "content": f"Thanh toan {usd_order.order_code}",
                "transferAmount": 12999,
            }
        ).encode("utf-8")
        res = await billing.billing_webhook(
            "sepay",
            _make_req(sepay_body, {"x-webhook-secret": "sepay_sec_f01"}),
            db=session,
        )
        assert res.status == "currency_mismatch"

        await session.refresh(usd_order)
        await session.refresh(user)
        assert usd_order.status == "pending"
        assert user.plan_tier == PLAN_FREE


@pytest.mark.asyncio
async def test_f01_missing_amount_and_bogus_discount_rejected(monkeypatch):
    await _ensure_schema()
    settings = get_settings()
    monkeypatch.setattr(settings, "billing_webhook_secret", "sepay_sec_amt")
    monkeypatch.setattr(settings, "polar_webhook_secret", "polar_whs_sec_amt")
    monkeypatch.setattr(settings, "polar_product_studio_monthly", "prod_studio_mo_sec")

    async with session_scope() as session:
        user = User(
            email=f"f01_amt_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            plan_tier=PLAN_FREE,
            api_key_hash=hash_api_key(generate_api_key()),
        )
        session.add(user)
        await session.flush()

        vnd_order = PaymentOrder(
            order_code=f"SK{uuid.uuid4().hex[:8].upper()}",
            user_id=user.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=299_000,
            currency="VND",
            duration_days=30,
            status="pending",
            provider="sepay",
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        usd_order = PaymentOrder(
            order_code=f"SK{uuid.uuid4().hex[:8].upper()}",
            user_id=user.id,
            plan_tier=PLAN_STUDIO,
            billing_cycle="monthly",
            amount_vnd=1499,
            currency="USD",
            duration_days=30,
            status="pending",
            provider="polar",
            expires_at=utc_now() + timedelta(minutes=30),
            created_at=utc_now(),
        )
        session.add_all([vnd_order, usd_order])
        await session.commit()

        # 1) Legacy VND webhook with no amount field must be rejected
        no_amt_vnd = json.dumps(
            {"id": f"sp_{uuid.uuid4().hex[:8]}", "content": vnd_order.order_code}
        ).encode("utf-8")
        r_vnd = await billing.billing_webhook(
            "sepay",
            _make_req(no_amt_vnd, {"x-webhook-secret": "sepay_sec_amt"}),
            db=session,
        )
        assert r_vnd.status == "missing_amount"

        # 2) Polar order.paid with no amount field must be rejected
        no_amt_polar = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_noamt_{uuid.uuid4().hex[:8]}",
                    "currency": "usd",
                    "product_id": "prod_studio_mo_sec",
                    "metadata": {"order_code": usd_order.order_code, "user_id": str(user.id)},
                },
            }
        ).encode("utf-8")
        r_polar_noamt = await billing.billing_webhook(
            "polar",
            _make_req(no_amt_polar, _sign_polar(no_amt_polar, "polar_whs_sec_amt")),
            db=session,
        )
        assert r_polar_noamt.status == "missing_amount"

        # 3) Polar order.paid with discount_amount=1 and paid_amount=100 (101 < 1499) -> underpaid
        underpaid_discount = json.dumps(
            {
                "type": "order.paid",
                "data": {
                    "id": f"ord_disc_{uuid.uuid4().hex[:8]}",
                    "currency": "usd",
                    "product_id": "prod_studio_mo_sec",
                    "net_amount": 100,
                    "discount_amount": 1,
                    "metadata": {"order_code": usd_order.order_code, "user_id": str(user.id)},
                },
            }
        ).encode("utf-8")
        r_polar_disc = await billing.billing_webhook(
            "polar",
            _make_req(underpaid_discount, _sign_polar(underpaid_discount, "polar_whs_sec_amt")),
            db=session,
        )
        assert r_polar_disc.status == "underpaid"

        await session.refresh(user)
        assert user.plan_tier == PLAN_FREE


# ---------------------------------------------------------------------------
# F-02: Edge Node Ownership / Storage Key Hijack & FFmpeg HLS Injection
# ---------------------------------------------------------------------------


def test_f02_hls_manifest_validator_blocks_lfi_and_ssrf():
    safe = (
        "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:20\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n"
        "#EXTINF:10.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n"
    )
    assert validate_safe_hls_manifest(safe) is True
    assert validate_safe_hls_manifest(safe.replace("seg_00001.ts", "seg_00001_p00.ts")) is True

    evil_cases = [
        "#EXTM3U\n#EXTINF:10.0,\nfile:///etc/passwd\n",
        "#EXTM3U\n#EXTINF:10.0,\nhttp://169.254.169.254/latest/meta-data\n",
        "#EXTM3U\n#EXTINF:10.0,\n../other_session/seg_00001.ts\n",
        "#EXTM3U\n#EXTINF:10.0,\n/etc/shadow\n",
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="http://127.0.0.1:8000/metrics"\n#EXTINF:10.0,\nseg_00001.ts\n',
        '#EXTM3U\n#EXT-X-MAP:URI="file:///data/streamkeeper/streamkeeper.db"\n#EXTINF:10.0,\nseg_00001.ts\n',
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="http://evil/a.m3u8"\n#EXTINF:10.0,\nseg_00001.ts\n',
        "NOT_A_MANIFEST\nseg_00001.ts\n",
    ]
    for payload in evil_cases:
        assert validate_safe_hls_manifest(payload) is False, f"Should reject: {payload!r}"

    local_args = export_ffmpeg_args("/tmp/export.m3u8", "/tmp/out.mp4")
    assert local_args[local_args.index("-allowed_extensions") + 1] == "ts,m3u8,m4s,mp4"
    assert local_args[local_args.index("-protocol_whitelist") + 1] == "file,crypto"
    reenc_args = export_reencode_args("http://127.0.0.1:8000/media/x/index.m3u8", "/tmp/out.mp4")
    assert reenc_args[reenc_args.index("-allowed_extensions") + 1] == "ts,m3u8,m4s,mp4"
    assert reenc_args[reenc_args.index("-protocol_whitelist") + 1] == "http,https,tcp,tls,crypto"


@pytest.mark.asyncio
async def test_f02_edge_node_unclaimed_finish_and_forged_storage_key_rejected():
    await _ensure_schema()
    admin_key = generate_api_key()
    async with session_scope() as session:
        admin = User(
            email=f"f02_adm_{uuid.uuid4().hex[:6]}@ex.com",
            role="owner",
            api_key_hash=hash_api_key(admin_key),
        )
        session.add(admin)
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        target = Target(external_username=f"f02_t_{uuid.uuid4().hex[:6]}", platform_id=plat.id)
        session.add(target)
        await session.flush()

        unclaimed = RecordingSession(target_id=target.id, status="recording", worker_id=None)
        session.add(unclaimed)
        await session.commit()
        unclaimed_id = str(unclaimed.id)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        prov = await client.post(
            "/api/v1/nodes/provision",
            headers={"Authorization": f"Bearer {admin_key}"},
            json={"node_name": f"f02-node-{uuid.uuid4().hex[:6]}", "region": "sg"},
        )
        assert prov.status_code == 200
        node_name = prov.json()["node_name"]
        node_hdr = {"x-node-auth": prov.json()["worker_token"]}

        # 1) Unowned non-pending session (worker_id=None, status="recording") must NOT be finishable
        r_unclaimed = await client.post(
            "/api/v1/nodes/finish-job",
            headers=node_hdr,
            json={
                "session_id": unclaimed_id,
                "node_name": node_name,
                "status": "finished",
                "file_size_bytes": 1000,
                "duration_seconds": 10,
                "storage_key": f"{unclaimed_id}/index.m3u8",
                "segment_count": 1,
            },
        )
        assert r_unclaimed.status_code == 403

        # 2) Assign session to node; forged cross-tenant storage_key & thumbnail_key must return 400
        async with session_scope() as session:
            sess = await session.get(RecordingSession, uuid.UUID(unclaimed_id))
            assert sess is not None
            sess.worker_id = node_name
            sess.status = "recording"
            await session.commit()

        r_bad_key = await client.post(
            "/api/v1/nodes/finish-job",
            headers=node_hdr,
            json={
                "session_id": unclaimed_id,
                "node_name": node_name,
                "status": "finished",
                "file_size_bytes": 1000,
                "duration_seconds": 10,
                "storage_key": f"{uuid.uuid4()}/index.m3u8",
                "segment_count": 1,
            },
        )
        assert r_bad_key.status_code == 400

        r_bad_thumb = await client.post(
            "/api/v1/nodes/finish-job",
            headers=node_hdr,
            json={
                "session_id": unclaimed_id,
                "node_name": node_name,
                "status": "finished",
                "file_size_bytes": 1000,
                "duration_seconds": 10,
                "storage_key": f"{unclaimed_id}/index.m3u8",
                "thumbnail_key": "../victim/thumb.jpg",
                "segment_count": 1,
            },
        )
        assert r_bad_thumb.status_code == 400

        # 3) Malicious HLS manifest upload must return 415
        r_bad_manifest = await client.post(
            "/api/v1/nodes/upload-manifest",
            headers=node_hdr,
            data={
                "session_id": unclaimed_id,
                "manifest_content": '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="file:///etc/passwd"\nseg_00001.ts\n',
            },
        )
        assert r_bad_manifest.status_code == 415


@pytest.mark.asyncio
async def test_f02_cached_export_playlist_rejects_malicious_manifest(tmp_path, monkeypatch):
    from apps.api.routers import _telegram_media

    async def evil_manifest(*_args):
        return "#EXTM3U\n#EXTINF:10.0,\n../../etc/passwd\n"

    monkeypatch.setattr(_telegram_media, "_load_manifest_body", evil_manifest)

    class _DummyStore:
        @staticmethod
        def prefix_of(key: str) -> str:
            return key.rsplit("/", 1)[0]

        def cache_path_for(self, key: str) -> str:
            return str(tmp_path / key)

    res = await write_cached_export_playlist(
        _DummyStore(), "sess1/index.m3u8", str(tmp_path), get_settings()
    )
    assert res is None


# ---------------------------------------------------------------------------
# F-03: Strict OIDC email_verified Validation
# ---------------------------------------------------------------------------


def _make_rsa_pair():
    priv = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    pub = priv.public_key().public_numbers()

    def _b64(val: int) -> str:
        return (
            base64.urlsafe_b64encode(val.to_bytes((val.bit_length() + 7) // 8, "big"))
            .rstrip(b"=")
            .decode("ascii")
        )

    jwks = {
        "keys": [
            {"kty": "RSA", "use": "sig", "kid": "k1", "alg": "RS256", "n": _b64(pub.n), "e": _b64(pub.e)}
        ]
    }
    return pem, jwks


@pytest.mark.asyncio
async def test_f03_unverified_email_claims_cannot_link_or_escalate_admin(monkeypatch):
    await _ensure_schema()
    victim_email = f"f03_admin_{uuid.uuid4().hex[:6]}@ex.com"
    monkeypatch.setenv("ADMIN_EMAILS", victim_email)
    get_settings.cache_clear()
    try:
        async with session_scope() as session:
            victim = User(
                email=victim_email,
                role="owner",
                api_key_hash=hash_api_key(generate_api_key()),
            )
            session.add(victim)
            await session.commit()
            victim_id = victim.id

        for bad_verified in (None, "false", "true", 0, 1, False):
            async with session_scope() as session:
                sub = f"google|unverified_{uuid.uuid4().hex[:8]}"
                payload = {"sub": sub, "email": victim_email}
                if bad_verified is not None:
                    payload["email_verified"] = bad_verified
                u = await get_or_sync_oidc_user(session, payload)
                assert u.id != victim_id
                assert u.role == "member"
                assert u.email != victim_email

        # Google ID token with unverified email rejected with 401
        pem, jwks = _make_rsa_pair()
        set_test_jwks_override(jwks)
        monkeypatch.setenv("GOOGLE_CLIENT_ID", "g-client-id")
        get_settings.cache_clear()
        try:
            tok = jwt.encode(
                {
                    "iss": "https://accounts.google.com",
                    "aud": "g-client-id",
                    "sub": "12345",
                    "email": victim_email,
                    "email_verified": False,
                    "exp": int(time.time()) + 300,
                },
                pem,
                algorithm="RS256",
                headers={"kid": "k1"},
            )
            with pytest.raises(HTTPException) as exc:
                await verify_google_id_token(tok)
            assert exc.value.status_code == 401
        finally:
            set_test_jwks_override(None)
    finally:
        monkeypatch.delenv("ADMIN_EMAILS", raising=False)
        monkeypatch.delenv("GOOGLE_CLIENT_ID", raising=False)
        get_settings.cache_clear()


# ---------------------------------------------------------------------------
# F-05: Path Traversal / Double-Slash Rate-Limit & Upload-Limit Bypass
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f05_middleware_rejects_api_dot_segments_and_normalizes_double_slash():
    await _ensure_schema()
    reset_rate_limit_state()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Encoded dot-segment trick in /api/ path rejected with 400
        r_dot = await client.get("/api/v1/nodes/%2e%2e/targets")
        assert r_dot.status_code == 400

        # Double-slash upload path still hits NodeUploadLimitMiddleware 413
        r_upload = await client.post(
            "/api/v1/nodes//upload-manifest",
            headers={"Content-Length": str(10 * 1024 * 1024)},
            content=b"x",
        )
        assert r_upload.status_code == 413


# ---------------------------------------------------------------------------
# F-06: Polar Checkout/Portal Open Redirect via Untrusted Origin/Host
# ---------------------------------------------------------------------------


def test_f06_derive_public_origin_blocks_attacker_origin_and_forwarded_host():
    prod_cfg = Settings(
        env="production",
        secret_key="a-very-strong-production-secret-key-for-tests",
        database_url="sqlite+aiosqlite:///tmp/f06.db",
        trusted_hosts="streamkeeper.dpdns.org,localhost,127.0.0.1,api",
        trust_proxy_headers=False,
    )
    evil_req = SimpleNamespace(
        headers={
            "origin": "https://evil-phishing.example.com",
            "x-forwarded-host": "evil-phishing.example.com",
            "host": "evil-phishing.example.com",
        }
    )
    assert billing._derive_public_origin(evil_req, prod_cfg) is None
    assert billing._derive_portal_return_url(prod_cfg, evil_req) is None

    http_downgrade = SimpleNamespace(headers={"origin": "http://streamkeeper.dpdns.org"})
    assert billing._derive_public_origin(http_downgrade, prod_cfg) is None

    good_req = SimpleNamespace(headers={"origin": "https://streamkeeper.dpdns.org"})
    assert billing._derive_public_origin(good_req, prod_cfg) == "https://streamkeeper.dpdns.org"
    assert (
        billing._derive_portal_return_url(prod_cfg, good_req)
        == "https://streamkeeper.dpdns.org/pricing"
    )


# ---------------------------------------------------------------------------
# F-07: Shared Target Profile Poisoning & avatar_url Validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f07_target_avatar_validation_and_shared_profile_protection():
    await _ensure_schema()

    for bad_avatar in (
        "javascript:alert(1)",
        "http://cdn.example.com/a.jpg",
        "https://127.0.0.1/a.jpg",
        "https://10.0.0.5/a.jpg",
        "https://100.64.0.1/a.jpg",
        "https://api/a.jpg",
        "https://user:pass@cdn.example.com/a.jpg",
    ):
        with pytest.raises(ValueError):
            TargetCreate(platform="tiktok", username="alice", avatar_url=bad_avatar)

    ok_model = TargetCreate(
        platform="tiktok",
        username="alice",
        avatar_url="https://p16-sign-sg.tiktokcdn.com/avatar.jpeg",
        display_name="Alice Official",
    )
    assert ok_model.avatar_url == "https://p16-sign-sg.tiktokcdn.com/avatar.jpeg"

    # Non-admin Tenant B cannot overwrite existing Target's avatar_url/display_name
    key_a = generate_api_key()
    key_b = generate_api_key()
    uname = f"shared_f07_{uuid.uuid4().hex[:6]}"
    async with session_scope() as session:
        session.add_all(
            [
                User(
                    email=f"f07_a_{uuid.uuid4().hex[:6]}@ex.com",
                    role="member",
                    api_key_hash=hash_api_key(key_a),
                ),
                User(
                    email=f"f07_b_{uuid.uuid4().hex[:6]}@ex.com",
                    role="member",
                    api_key_hash=hash_api_key(key_b),
                ),
            ]
        )
        await session.commit()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Untrusted third-party avatar_url from non-admin on a brand-new target is stripped (anti tracking-pixel)
        r_tracker = await client.post(
            "/api/v1/targets",
            headers={"Authorization": f"Bearer {key_a}"},
            json={
                "platform": "tiktok",
                "username": f"tracker_{uname}",
                "avatar_url": "https://tracker.attacker.example/pixel.png",
                "display_name": "Tracker Test",
            },
        )
        assert r_tracker.status_code == 201
        assert r_tracker.json()["avatar_url"] is None

        r1 = await client.post(
            "/api/v1/targets",
            headers={"Authorization": f"Bearer {key_a}"},
            json={
                "platform": "tiktok",
                "username": uname,
                "avatar_url": "https://p16-sign-sg.tiktokcdn.com/original.jpg",
                "display_name": "Original Creator",
            },
        )
        assert r1.status_code == 201

        r2 = await client.post(
            "/api/v1/targets",
            headers={"Authorization": f"Bearer {key_b}"},
            json={
                "platform": "tiktok",
                "username": uname,
                "avatar_url": "https://tracker.attacker.example/pixel.png",
                "display_name": "HACKED NAME",
            },
        )
        assert r2.status_code == 201
        data = r2.json()
        assert data["avatar_url"] == "https://p16-sign-sg.tiktokcdn.com/original.jpg"
        assert data["display_name"] == "Original Creator"


# ---------------------------------------------------------------------------
# F-08: SSRF CGNAT / Docker Hostnames / Proxy Pool Restrictions
# ---------------------------------------------------------------------------


def test_f08_ssrf_blocks_cgnat_internal_hostnames_and_private_proxies():
    assert is_safe_url("http://100.64.0.1/admin", getaddrinfo_fn=lambda h, p: [(2, 1, 6, "", ("100.64.0.1", 0))]) is False
    assert is_safe_url("http://telegram-bot-api:8081/bot/getMe") is False
    assert is_safe_url("http://metadata.google.internal/computeMetadata/v1/") is False
    assert is_safe_url("https://user:pass@example.com/hook", getaddrinfo_fn=lambda h, p: [(2, 1, 6, "", ("93.184.216.34", 0))]) is False

    for bad_proxy in (
        "http://10.0.0.1:8080",
        "http://172.17.0.1:8080",
        "http://192.168.1.5:8080",
        "http://100.64.0.10:8080",
        "http://169.254.169.254:80",
        "http://telegram-bot-api:8081",
        "http://api:8000",
    ):
        assert _is_safe_proxy_entry(bad_proxy) is False, f"Proxy should be blocked: {bad_proxy}"
    assert _is_safe_proxy_entry("socks5://user:pass@1.1.1.1:1080") is True


# ---------------------------------------------------------------------------
# F-09: Production Media Master Bypass Disabled, Private Cache-Control, CSP
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f09_media_master_secret_disabled_in_prod_and_filename_sanitized(monkeypatch):
    assert _safe_content_disposition_filename('a"\r\nX-Injected: 1.mp4') == "a_X-Injected_1.mp4"

    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "a-very-strong-production-secret-key-for-f09")
    monkeypatch.setenv("DATABASE_URL", "sqlite+aiosqlite:///tmp/f09.db")
    monkeypatch.setenv("EDGE_NODE_AUTH_SECRET", "legacy-master-secret-xyz")
    get_settings.cache_clear()
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            r = await client.get(
                "/media/media-auth",
                headers={
                    "X-Forwarded-Uri": "/media/sessions/s1/seg_00001.ts",
                    "x-node-auth": "legacy-master-secret-xyz",
                },
            )
            assert r.status_code == 403
            csp = r.headers.get("content-security-policy", "")
            assert "'sha256-u+9ehonuB70bPZasgq7niUF2BFH7p+z+sJHPExBB3ls='" in csp
            hsts = r.headers.get("strict-transport-security", "")
            assert "includeSubDomains" in hsts
    finally:
        monkeypatch.setenv("ENV", "development")
        monkeypatch.delenv("EDGE_NODE_AUTH_SECRET", raising=False)
        get_settings.cache_clear()


# ---------------------------------------------------------------------------
# F-11: Suspended User SSE Denial & Production /healthz /readyz Redaction
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f11_suspended_user_blocked_from_sse_and_prod_healthz_redacted(monkeypatch):
    await _ensure_schema()
    susp_key = generate_api_key()
    async with session_scope() as session:
        susp = User(
            email=f"f11_susp_{uuid.uuid4().hex[:6]}@ex.com",
            role="member",
            is_suspended=True,
            suspended_reason="Abuse",
            api_key_hash=hash_api_key(susp_key),
        )
        session.add(susp)
        await session.commit()
        susp_id = str(susp.id)

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_get = await client.get(
            "/api/v1/events/ticket", headers={"Authorization": f"Bearer {susp_key}"}
        )
        assert r_get.status_code == 403

        r_post = await client.post(
            "/api/v1/events/ticket", headers={"Authorization": f"Bearer {susp_key}"}
        )
        assert r_post.status_code == 403

    # Pre-issued ticket for a newly-suspended user is rejected by _authenticate_ticket
    exp = int(time.time()) + 120
    sig = _sse_ticket_sign(susp_id, exp)
    assert await _authenticate_ticket(susp_id, str(exp), sig) is None

    # /healthz & /readyz redact counts/disk/heartbeat metrics in production
    monkeypatch.setenv("ENV", "production")
    monkeypatch.setenv("SECRET_KEY", "a-very-strong-production-secret-key-for-f11")
    monkeypatch.setenv("DATABASE_URL", "sqlite+aiosqlite:///tmp/f11.db")
    monkeypatch.setenv("WORKER_HEARTBEAT_PATH", "/nonexistent/f11_hb")
    get_settings.cache_clear()
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            hz = await client.get("/healthz")
            assert hz.status_code == 200
            assert hz.json() == {"status": "ok"}

            rz = await client.get("/readyz")
            assert rz.status_code == 200
            assert rz.json() == {"status": "ready"}
    finally:
        monkeypatch.setenv("ENV", "development")
        monkeypatch.delenv("WORKER_HEARTBEAT_PATH", raising=False)
        get_settings.cache_clear()


# ---------------------------------------------------------------------------
# F-12: DB Secret Encryption At Rest (HKDF-SHA256 + Fernet)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_f12_db_secret_encryption_roundtrip_and_storage_webhook_integration(monkeypatch):
    await _ensure_schema()

    plain = "123456789:AAFakeTelegramBotTokenSecret"
    enc = encrypt_db_secret(plain, secret_key="unit-test-secret-key-32-bytes-long")
    assert enc is not None and enc.startswith(ENC_V1_PREFIX)
    assert plain not in enc
    assert decrypt_db_secret(enc, secret_key="unit-test-secret-key-32-bytes-long") == plain
    # Transparent legacy plaintext fallback
    assert decrypt_db_secret("legacy-plain-value", secret_key="unit-test-secret-key-32-bytes-long") == "legacy-plain-value"
    # Wrong key fails cleanly
    with pytest.raises(ValueError):
        decrypt_db_secret(enc, secret_key="wrong-secret-key-32-bytes-long!!")

    # Integration: PUT /api/v1/users/me/storage encrypts bot_token in DB and storage_routing decrypts it
    adm_key = generate_api_key()
    async with session_scope() as session:
        adm = User(
            email=f"f12_adm_{uuid.uuid4().hex[:6]}@ex.com",
            role="owner",
            api_key_hash=hash_api_key(adm_key),
        )
        session.add(adm)
        await session.commit()
        adm_id = adm.id

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_st = await client.put(
            "/api/v1/users/me/storage",
            headers={"Authorization": f"Bearer {adm_key}"},
            json={"telegram_chat_id": "-10011223344", "telegram_bot_token": plain},
        )
        assert r_st.status_code == 200
        assert r_st.json()["has_custom_bot_token"] is True

        # Webhook creation encrypts secret at rest
        monkeypatch.setattr("apps.api.routers.webhooks._is_safe_url", lambda _u: True)
        r_wh = await client.post(
            "/api/v1/webhooks",
            headers={"Authorization": f"Bearer {adm_key}"},
            json={
                "url": "https://hooks.example.com/f12",
                "event_types": ["recording.finished"],
                "secret": "wh_raw_secret_xyz",
            },
        )
        assert r_wh.status_code == 201
        wh_id = uuid.UUID(r_wh.json()["id"])

    async with session_scope() as session:
        db_user = await session.get(User, adm_id)
        assert db_user is not None
        assert db_user.telegram_bot_token is not None
        assert db_user.telegram_bot_token.startswith(ENC_V1_PREFIX)
        assert plain not in db_user.telegram_bot_token

        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        tgt = Target(external_username=f"f12_t_{uuid.uuid4().hex[:6]}", platform_id=plat.id)
        session.add(tgt)
        await session.flush()
        session.add(UserTarget(user_id=adm_id, target_id=tgt.id, status="active"))
        sess = RecordingSession(target_id=tgt.id, status="recording")
        session.add(sess)
        await session.commit()

        chat_id, decrypted_tok = await get_session_storage_credentials(session, sess.id)
        assert chat_id == "-10011223344"
        assert decrypted_tok == plain

        db_wh = await session.get(Webhook, wh_id)
        assert db_wh is not None
        assert db_wh.secret.startswith(ENC_V1_PREFIX)
        assert decrypt_db_secret(db_wh.secret) == "wh_raw_secret_xyz"


# ---------------------------------------------------------------------------
# R-03 / R-04 / R-05: Adversarial Post-Patch Hardening Regressions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_r03_db_secret_prefix_injection_and_corrupt_ciphertext_recovery():
    await _ensure_schema()

    # R-03a: Raw input starting with `enc:v1:` MUST still be encrypted (no skip bypass)
    tricky = "enc:v1:user-literal-secret-🔑"
    enc = encrypt_db_secret(tricky, secret_key="r03-unit-secret-key-32-bytes-long")
    assert enc is not None and enc.startswith(ENC_V1_PREFIX)
    assert enc != tricky
    assert decrypt_db_secret(enc, secret_key="r03-unit-secret-key-32-bytes-long") == tricky

    # Non-ASCII / corrupted enc:v1: payload raises ValueError cleanly (never UnicodeEncodeError)
    with pytest.raises(ValueError):
        decrypt_db_secret("enc:v1:not-ascii-🔑", secret_key="r03-unit-secret-key-32-bytes-long")

    # R-03b: Corrupted stored bot token returns HTTP 400 on /me/storage/test and falls back cleanly in storage_routing
    adm_key = generate_api_key()
    async with session_scope() as session:
        adm = User(
            email=f"r03_adm_{uuid.uuid4().hex[:6]}@ex.com",
            role="owner",
            telegram_chat_id="-10099887766",
            telegram_bot_token="enc:v1:corrupted-fernet-token",
            api_key_hash=hash_api_key(adm_key),
        )
        session.add(adm)
        await session.flush()
        plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        tgt = Target(external_username=f"r03_t_{uuid.uuid4().hex[:6]}", platform_id=plat.id)
        session.add(tgt)
        await session.flush()
        session.add(UserTarget(user_id=adm.id, target_id=tgt.id, status="active"))
        sess = RecordingSession(target_id=tgt.id, status="recording")
        session.add(sess)
        await session.commit()

        chat_id, bot_tok = await get_session_storage_credentials(session, sess.id)
        assert chat_id == "-10099887766"
        assert bot_tok is None

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_test = await client.post(
            "/api/v1/users/me/storage/test",
            headers={"Authorization": f"Bearer {adm_key}"},
            json={},
        )
        assert r_test.status_code == 400


def test_r04_r05_non_canonical_ip_ssrf_non443_port_and_long_hls_segments():
    from apps.api.routers.proxies import _proxy_hostname_resolves_safely

    # R-04: Decimal, hex, octal, shorthand IPv4, NAT64, and 6to4 loopback/private bypasses blocked
    non_canonical_hosts = (
        "2130706433",       # 127.0.0.1 decimal
        "0x7f000001",       # 127.0.0.1 hex
        "127.1",            # 127.0.0.1 shorthand
        "0177.0.0.1",       # 127.0.0.1 octal
        "0",                # 0.0.0.0 unspecified
        "[64:ff9b::7f00:1]",  # NAT64 -> 127.0.0.1
        "[2002:7f00:1::]",    # 6to4 -> 127.0.0.1
    )
    for host in non_canonical_hosts:
        assert _is_safe_proxy_entry(f"http://{host}:8080") is False, f"Proxy should block {host}"
        with pytest.raises(ValueError):
            TargetCreate(platform="tiktok", username="alice", avatar_url=f"https://{host}/a.jpg")
        assert is_safe_url(f"http://{host}/admin") is False, f"is_safe_url should block {host}"

    # Domain-based proxy resolving to private IP must be rejected
    assert (
        _proxy_hostname_resolves_safely(
            "127.0.0.1.nip.io",
            getaddrinfo_fn=lambda _h, _p: [(2, 1, 6, "", ("127.0.0.1", 0))],
        )
        is False
    )
    assert (
        _proxy_hostname_resolves_safely(
            "proxy.public.example",
            getaddrinfo_fn=lambda _h, _p: [(2, 1, 6, "", ("1.1.1.1", 0))],
        )
        is True
    )

    # R-05: Non-443 port rejected in production public origin derivation
    prod_cfg = Settings(
        env="production",
        secret_key="a-very-strong-production-secret-key-for-r05",
        database_url="sqlite+aiosqlite:///tmp/r05.db",
        trusted_hosts="streamkeeper.dpdns.org",
        trust_proxy_headers=False,
    )
    odd_port_req = SimpleNamespace(headers={"origin": "https://streamkeeper.dpdns.org:9999"})
    assert billing._derive_public_origin(odd_port_req, prod_cfg) is None
    std_port_req = SimpleNamespace(headers={"origin": "https://streamkeeper.dpdns.org:443"})
    assert billing._derive_public_origin(std_port_req, prod_cfg) == "https://streamkeeper.dpdns.org:443"

    # R-05: Ultra-long livestream 6-digit segment names accepted cleanly
    long_manifest = "#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10.0,\nseg_100000.ts\n#EXTINF:10.0,\nseg_100001_p00.ts\n#EXT-X-ENDLIST\n"
    assert validate_safe_hls_manifest(long_manifest) is True

    # SonarQube BLOCKER S5131: _rewrite_manifest strips XSS / newline / tag injection in exp & sig
    from apps.api.routers.media import _rewrite_manifest

    rewritten = _rewrite_manifest(
        "#EXTM3U\n#EXTINF:10.0,\nseg_00001.ts\n",
        "1700000000<script>alert(1)</script>\n#EXT-X-KEY:URI=http://evil",
        "deadbeef<img src=x>",
    )
    assert "<script>" not in rewritten
    assert "#EXT-X-KEY" not in rewritten
    assert "seg_00001.ts?exp=17000000001&sig=deadbeefimgsrcx&p=1" in rewritten

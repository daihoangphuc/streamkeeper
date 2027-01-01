"""Security audit test suite: auth parsing, webhook SSRF, path traversal, security headers, and log masking."""
from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

from apps.api.auth import get_current_user, hash_api_key
from apps.api.main import app
from packages.core.logging import _mask_secrets
from packages.core.settings import Settings
from packages.db.models import Base, User
from packages.db.session import engine, session_scope
from packages.storage.local import LocalStorage


def test_auth_malformed_header() -> None:
    req = MagicMock(spec=Request)
    req.state = MagicMock()
    req.state.lang = "en"
    session = MagicMock()

    # Empty header
    with pytest.raises(HTTPException) as exc:
        asyncio.run(get_current_user(req, authorization=None, session=session))
    assert exc.value.status_code == 401

    # Missing bearer token
    with pytest.raises(HTTPException) as exc:
        asyncio.run(get_current_user(req, authorization="Bearer", session=session))
    assert exc.value.status_code == 401

    # Whitespace only token
    with pytest.raises(HTTPException) as exc:
        asyncio.run(get_current_user(req, authorization="Bearer   ", session=session))
    assert exc.value.status_code == 401

    # Non-bearer scheme
    with pytest.raises(HTTPException) as exc:
        asyncio.run(get_current_user(req, authorization="Basic 12345", session=session))
    assert exc.value.status_code == 401


def test_local_storage_abs_root_rejected(tmp_path: Path) -> None:
    settings = Settings(
        env="development",
        secret_key="test-secret",
        local_media_root=str(tmp_path),
    )
    store = LocalStorage(settings)

    # Empty key or relative root '.' must be rejected with ValueError
    with pytest.raises(ValueError, match="invalid storage key"):
        store._abs("")

    with pytest.raises(ValueError, match="invalid storage key"):
        store._abs(".")

    with pytest.raises(ValueError, match="invalid storage key"):
        store._abs("../outside")


def test_logging_secret_masking() -> None:
    import time

    from packages.core.logging import _mask_string

    event_dict = {
        "event": "test_event",
        "api_key": "sk_supersecret12345678901234567890",
        "secret": "my-secret-value",
        "nested": {
            "token": "token-1234",
            "msg": "URL with bot123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11 in string",
            "key_ref": "using sk_abcdefghijklmnopqrstuvwxyz123456 to auth",
            "proxy": "http://proxyuser:supersecret@10.0.0.1:8080/path",
            "db": "postgresql+asyncpg://admin:pass:with:colons@db.local:5432/app",
            "token_only_url": "https://:onlytoken@api.example.com/v1",
            "safe_url": "https://host.example:8080/path contact@example.com",
        },
    }
    processed = _mask_secrets(None, "info", event_dict)
    assert processed["api_key"] == "***"
    assert processed["secret"] == "***"
    assert processed["nested"]["token"] == "***"
    assert "bot[REDACTED]" in processed["nested"]["msg"]
    assert "sk_[REDACTED]" in processed["nested"]["key_ref"]
    assert processed["nested"]["proxy"] == "http://proxyuser:****@10.0.0.1:8080/path"
    assert processed["nested"]["db"] == "postgresql+asyncpg://admin:****@db.local:5432/app"
    assert processed["nested"]["token_only_url"] == "https://:****@api.example.com/v1"
    assert processed["nested"]["safe_url"] == "https://host.example:8080/path contact@example.com"

    # Verify linear-time performance on backtracking-adversarial inputs (python:S8786)
    t0 = time.monotonic()
    _mask_string("a" * 50_000)
    _mask_string("http://" + "a:" * 25_000)
    assert (time.monotonic() - t0) < 0.5


@pytest.mark.asyncio
async def test_security_headers_present() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    client = TestClient(app)
    resp = client.get("/healthz")
    assert resp.status_code == 200
    assert resp.headers.get("x-content-type-options") == "nosniff"
    assert resp.headers.get("x-frame-options") == "DENY"
    assert resp.headers.get("referrer-policy") == "strict-origin-when-cross-origin"
    assert "geolocation=()" in resp.headers.get("permissions-policy", "")


@pytest.mark.asyncio
async def test_api_healthz_alias_answers_json_for_caddy_proxy() -> None:
    """Caddy proxies `/api/*`; ops healthcheck #6 needs a JSON body there."""
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    client = TestClient(app)
    resp = client.get("/api/healthz")
    assert resp.status_code == 200
    assert resp.json()["status"] == "ok"



@pytest.mark.asyncio
async def test_webhook_create_rejects_unsafe_ssrf_url() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    uid = uuid4()
    raw_key = "test_key_for_ssrf"
    async with session_scope() as session:
        # Webhook CRUD is admin/owner-only; role must be explicit now that
        # User.role defaults to "member" (a member correctly gets 403 before
        # the SSRF check this test exercises).
        user = User(id=uid, email="ssrf@test.local", role="owner", api_key_hash=hash_api_key(raw_key))
        session.add(user)

    client = TestClient(app)
    headers = {"Authorization": f"Bearer {raw_key}"}

    # Loopback IP
    resp = client.post(
        "/api/v1/webhooks",
        json={"url": "http://127.0.0.1:8000/callback", "event_types": ["recording.finished"]},
        headers=headers,
    )
    assert resp.status_code == 422

    # AWS/Cloud metadata IP
    resp2 = client.post(
        "/api/v1/webhooks",
        json={"url": "http://169.254.169.254/latest/meta-data", "event_types": ["recording.finished"]},
        headers=headers,
    )
    assert resp2.status_code == 422

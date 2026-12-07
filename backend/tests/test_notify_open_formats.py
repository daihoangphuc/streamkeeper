"""Tests for open-standard webhook formats (Discord, Slack, ntfy, generic) and test ping API."""
from __future__ import annotations

import hashlib
import hmac
import json
import uuid

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from apps.api.main import app
from apps.api.routers import webhooks as webhooks_router
from apps.postprocess_worker.notify import build_webhook_request, detect_webhook_provider
from packages.db.models import Base, User
from packages.db.session import SessionFactory, engine


def test_detect_webhook_provider_matrix():
    assert detect_webhook_provider("https://discord.com/api/webhooks/123/abc") == "discord"
    assert detect_webhook_provider("https://canary.discord.com/api/webhooks/123/abc") == "discord"
    assert detect_webhook_provider("https://discordapp.com/api/webhooks/123/abc") == "discord"
    assert detect_webhook_provider("https://hooks.slack.com/services/T00/B00/XXXX") == "slack"
    assert detect_webhook_provider("https://ntfy.sh/my-streamkeeper-topic") == "ntfy"
    assert detect_webhook_provider("https://alerts.example.org/topic?format=ntfy") == "ntfy"
    assert detect_webhook_provider("https://hooks.example.com/streamkeeper") == "generic"


def test_build_webhook_request_formats_and_hmac():
    secret = "test-webhook-secret"
    payload = {"session_id": "sess-1", "username": "creator1", "duration_seconds": 120}

    # Discord Rich Embed
    prov, body, hdrs = build_webhook_request(
        "https://discord.com/api/webhooks/123/tok",
        "recording.finished",
        "tgt-1",
        payload,
        secret,
    )
    assert prov == "discord"
    parsed = json.loads(body)
    assert parsed["username"] == "StreamKeeper"
    assert len(parsed["embeds"]) == 1
    assert "Recording Finished" in parsed["embeds"][0]["title"]
    assert hdrs["X-StreamKeeper-Event"] == "recording.finished"
    assert hdrs["X-StreamKeeper-Signature"] == hmac.new(
        secret.encode(), body, hashlib.sha256
    ).hexdigest()

    # Slack Block Kit
    prov, body, hdrs = build_webhook_request(
        "https://hooks.slack.com/services/T1/B2/SECRET",
        "recording.failed",
        "tgt-1",
        {"error": "stream offline"},
        secret,
    )
    assert prov == "slack"
    parsed = json.loads(body)
    assert "Recording Failed" in parsed["text"]
    assert parsed["blocks"][0]["type"] == "header"
    assert hdrs["X-StreamKeeper-Signature"] == hmac.new(
        secret.encode(), body, hashlib.sha256
    ).hexdigest()

    # ntfy open push headers + UTF-8 text
    prov, body, hdrs = build_webhook_request(
        "https://ntfy.sh/streamkeeper-alerts",
        "recording.failed",
        "tgt-1",
        {"error": "ffmpeg exit 1"},
        secret,
    )
    assert prov == "ntfy"
    assert hdrs["Content-Type"] == "text/plain; charset=utf-8"
    assert "Recording Failed" in hdrs["Title"]
    assert hdrs["Priority"] == "high"
    assert "warning" in hdrs["Tags"]
    assert b"ffmpeg exit 1" in body
    assert hdrs["X-StreamKeeper-Signature"] == hmac.new(
        secret.encode(), body, hashlib.sha256
    ).hexdigest()

    # Generic JSON remains backward-compatible
    prov, body, hdrs = build_webhook_request(
        "https://hooks.example.com/sk",
        "recording.finished",
        "tgt-1",
        payload,
        secret,
    )
    assert prov == "generic"
    parsed = json.loads(body)
    assert parsed == {"event": "recording.finished", "target_id": "tgt-1", "data": payload}


@pytest.mark.asyncio
async def test_webhook_test_ping_endpoint(monkeypatch):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    raw_key = f"sk_test_wh_{uuid.uuid4().hex}"
    email = f"wh-admin-{uuid.uuid4().hex[:8]}@example.com"
    key_hash = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()
    async with SessionFactory() as db:
        existing = (await db.execute(select(User).where(User.email == email))).scalar_one_or_none()
        if existing is None:
            db.add(User(email=email, role="owner", api_key_hash=key_hash, plan_tier="unlimited"))
            await db.commit()

    monkeypatch.setattr(webhooks_router, "_is_safe_url", lambda url: "127.0.0.1" not in url)
    delivered: list[tuple[str, bytes, dict[str, str]]] = []

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        delivered.append((str(request.url), request.content, dict(request.headers)))
        return httpx.Response(204)

    monkeypatch.setattr(
        webhooks_router,
        "create_ssrf_safe_transport",
        lambda **kw: httpx.MockTransport(_mock_handler),
    )

    headers = {"Authorization": f"Bearer {raw_key}"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        create_resp = await client.post(
            "/api/v1/webhooks",
            headers=headers,
            json={
                "url": "https://discord.com/api/webhooks/999/secret-tok",
                "event_types": ["recording.finished"],
                "secret": "my-hmac-key",
            },
        )
        assert create_resp.status_code == 201
        wh_id = create_resp.json()["id"]

        ping_resp = await client.post(f"/api/v1/webhooks/{wh_id}/test", headers=headers)
        assert ping_resp.status_code == 200
        assert ping_resp.json() == {"ok": True, "provider": "discord", "status_code": 204}
        assert len(delivered) == 1
        sent_url, sent_body, sent_hdrs = delivered[0]
        assert sent_url == "https://discord.com/api/webhooks/999/secret-tok"
        assert sent_hdrs["x-streamkeeper-event"] == "webhook.test"
        assert "embeds" in json.loads(sent_body)

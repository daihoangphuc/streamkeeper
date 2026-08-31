"""Webhook delivery tests: SSRF guard, HMAC signing, and event filtering.

These cases exercise the real SQLite DB instead of mock-only plumbing.
"""
from __future__ import annotations

import hashlib
import hmac
from unittest.mock import MagicMock
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import delete

from apps.postprocess_worker.notify import _is_safe_url, _sign, dispatch_event
from packages.core.domain import EventType
from packages.db.models import Base, User, Webhook
from packages.db.session import engine, session_scope


async def _setup_db() -> None:
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with session_scope() as session:
        await session.execute(delete(Webhook))
        await session.execute(delete(User))


async def _make_webhook(url: str, event_types: list[str], secret: str = "s") -> Webhook:
    uid = uuid4()
    async with session_scope() as session:
        user = User(id=uid, email=f"{uid.hex}@test.local", api_key_hash=uid.hex)
        session.add(user)
        await session.flush()
        hook = Webhook(
            id=uuid4(),
            user_id=uid,
            url=url,
            event_types=event_types,
            secret=secret,
        )
        session.add(hook)
        await session.flush()
        return hook


# ------------------------------ SSRF guard ---------------------------------


def test_is_safe_url_blocks_loopback_literal():
    assert _is_safe_url("http://127.0.0.1:9000/hook") is False


def test_is_safe_url_blocks_link_local_metadata():
    assert _is_safe_url("http://169.254.169.254/latest/meta-data") is False


def test_is_safe_url_blocks_non_http_scheme():
    assert _is_safe_url("file:///etc/passwd") is False
    assert _is_safe_url("ftp://example.com/x") is False


def test_is_safe_url_false_on_dns_failure():
    # Tên miền .invalid không bao giờ resolve được.
    assert _is_safe_url("https://does-not-resolve.invalid/hook") is False


def test_is_safe_url_allows_public_host(monkeypatch):
    monkeypatch.setattr(
        "apps.postprocess_worker.notify.socket.getaddrinfo",
        lambda host, port: [(2, 1, 6, "", ("93.184.216.34", 0))],
    )
    assert _is_safe_url("https://hooks.example.com/x") is True


def test_sign_matches_reference_hmac():
    body = b'{"event":"recording.finished"}'
    expected = hmac.new(b"secret-1", body, hashlib.sha256).hexdigest()
    assert _sign("secret-1", body) == expected
    assert _sign("secret-2", body) != expected


# --------------------------- delivery behaviour ----------------------------


@pytest.mark.asyncio
async def test_dispatch_skips_unsafe_url(monkeypatch) -> None:
    await _setup_db()
    await _make_webhook("http://127.0.0.1:9000/hook", [EventType.RECORDING_FINISHED.value], "s")
    posted: list[str] = []

    class _FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, **kwargs):
            posted.append(url)

    monkeypatch.setattr("apps.postprocess_worker.notify.httpx.AsyncClient", _FakeClient)

    await dispatch_event(EventType.RECORDING_FINISHED.value, None, {"session_id": "x"})
    # SSRF guard phải chặn trước khi POST bất kể row có trong DB.
    assert posted == []


@pytest.mark.asyncio
async def test_dispatch_sends_signed_headers(monkeypatch) -> None:
    # hooks.example.com khong resolve duoc o moi truong test: gia lap DNS tra
    # ve IP cong khai de vuot qua SSRF guard (co unit test rieng cho guard).
    monkeypatch.setattr(
        "apps.postprocess_worker.notify.socket.getaddrinfo",
        lambda host, port: [(2, 1, 6, "", ("93.184.216.34", 0))],
    )
    await _setup_db()
    await _make_webhook("https://hooks.example.com/x", [EventType.RECORDING_FINISHED.value], "sekrit")

    calls: list[tuple[str, bytes, dict]] = []

    class _FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, content=None, headers=None):
            calls.append((url, content or b"", headers or {}))
            return MagicMock(spec=httpx.Response)

    monkeypatch.setattr("apps.postprocess_worker.notify.httpx.AsyncClient", _FakeClient)

    await dispatch_event(EventType.RECORDING_FINISHED.value, None, {"session_id": "abc"})
    assert len(calls) == 1
    url, body, headers = calls[0]
    assert url == "https://hooks.example.com/x"
    assert headers["X-StreamKeeper-Signature"] == hmac.new(
        b"sekrit", body, hashlib.sha256
    ).hexdigest()
    assert headers["X-StreamKeeper-Event"] == "recording.finished"


@pytest.mark.asyncio
async def test_dispatch_ignores_non_matching_event_type(monkeypatch) -> None:
    await _setup_db()
    await _make_webhook("https://hooks.example.com/x", [EventType.RECORDING_STARTED.value], "s")

    posted: list[str] = []

    class _FakeClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, **kwargs):
            posted.append(url)

    monkeypatch.setattr("apps.postprocess_worker.notify.httpx.AsyncClient", _FakeClient)

    await dispatch_event(EventType.RECORDING_FINISHED.value, None, {})
    assert posted == []


@pytest.mark.asyncio
async def test_dispatch_swallows_network_error(monkeypatch) -> None:
    """Endpoint sập không được làm crash caller (fire-and-forget có log)."""
    await _setup_db()
    await _make_webhook("https://hooks.example.com/x", [EventType.RECORDING_FINISHED.value], "s")

    class _BoomClient:
        def __init__(self, *a, **k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def post(self, url, **kwargs):
            raise httpx.ConnectError("down")

    monkeypatch.setattr("apps.postprocess_worker.notify.httpx.AsyncClient", _BoomClient)

    # Không được raise — chỉ log warning.
    await dispatch_event(EventType.RECORDING_FINISHED.value, None, {})

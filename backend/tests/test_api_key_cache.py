"""Regression tests for the TTL cache on API-key authentication."""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace

import pytest

from apps.api import auth as auth_module
from apps.api.auth import authenticate_credential, hash_api_key, invalidate_api_key_cache
from apps.api.routers import users as users_module
from packages.db.models import User


class _FakeResult:
    def __init__(self, row) -> None:
        self._row = row

    def scalar_one_or_none(self):
        return self._row


class _CountingSession:
    def __init__(self, user) -> None:
        self.calls = 0
        self.user = user

    async def execute(self, _stmt):
        self.calls += 1
        return _FakeResult(self.user)


def _fake_user() -> User:
    return User(
        id=uuid.uuid4(),
        email="cache-test@example.local",
        name="cache test",
        role="admin",
        api_key_hash=hash_api_key("sk_cache_test"),
        telegram_chat_id="-100",
    )


def _settings(ttl: float):
    return SimpleNamespace(api_key_cache_ttl_seconds=ttl, google_client_id="")


@pytest.fixture(autouse=True)
def _clean_cache(monkeypatch):
    invalidate_api_key_cache()
    monkeypatch.setattr(auth_module, "get_settings", lambda: _settings(30.0))
    yield
    invalidate_api_key_cache()


@pytest.mark.asyncio
async def test_second_api_key_request_does_not_touch_db():
    session = _CountingSession(_fake_user())
    first, _ = await authenticate_credential(session, "sk_cache_test")
    second, _ = await authenticate_credential(session, "sk_cache_test")
    assert session.calls == 1
    assert first.id == second.id
    assert first.email == second.email
    assert first.role == second.role
    assert first.telegram_chat_id == "-100"


@pytest.mark.asyncio
async def test_cache_expires_after_ttl(monkeypatch):
    monkeypatch.setattr(auth_module, "get_settings", lambda: _settings(0.01))
    session = _CountingSession(_fake_user())
    await authenticate_credential(session, "sk_cache_test")
    await asyncio.sleep(0.03)
    await authenticate_credential(session, "sk_cache_test")
    assert session.calls == 2


@pytest.mark.asyncio
async def test_invalidate_by_user_id_forces_lookup():
    user = _fake_user()
    session = _CountingSession(user)
    await authenticate_credential(session, "sk_cache_test")
    invalidate_api_key_cache(user.id)
    await authenticate_credential(session, "sk_cache_test")
    assert session.calls == 2


@pytest.mark.asyncio
async def test_invalid_key_is_never_cached():
    session = _CountingSession(None)
    for _ in range(2):
        with pytest.raises(Exception):
            await authenticate_credential(session, "sk_wrong_key")
    assert session.calls == 2


@pytest.mark.asyncio
async def test_cache_is_hard_bounded_when_all_1100_keys_are_still_live():
    """1024 live entries must not grow past the cap; oldest inserted goes first."""
    for i in range(1100):
        raw = f"sk_bulk_{i}"
        user = _fake_user()
        user.api_key_hash = hash_api_key(raw)
        await authenticate_credential(_CountingSession(user), raw)

    assert len(auth_module._API_KEY_CACHE) == auth_module._API_KEY_CACHE_MAX
    assert hash_api_key("sk_bulk_0") not in auth_module._API_KEY_CACHE
    assert hash_api_key("sk_bulk_1099") in auth_module._API_KEY_CACHE


@pytest.mark.asyncio
async def test_expired_entries_are_evicted_before_live_ones(monkeypatch):
    monkeypatch.setattr(auth_module, "get_settings", lambda: _settings(0.01))
    user = _fake_user()
    for i in range(auth_module._API_KEY_CACHE_MAX):
        await authenticate_credential(_CountingSession(user), f"sk_old_{i}")
    await asyncio.sleep(0.03)  # all of them are now expired

    monkeypatch.setattr(auth_module, "get_settings", lambda: _settings(30.0))
    fresh_raw = "sk_fresh"
    await authenticate_credential(_CountingSession(user), fresh_raw)

    assert len(auth_module._API_KEY_CACHE) == 1
    assert hash_api_key("sk_old_0") not in auth_module._API_KEY_CACHE
    assert hash_api_key(fresh_raw) in auth_module._API_KEY_CACHE


@pytest.mark.asyncio
async def test_mutation_endpoint_refetches_session_bound_user(monkeypatch):
    """The cache returns a transient User; mutation handlers must use db.get(User, id)."""
    user_id = uuid.uuid4()
    snapshot_user = SimpleNamespace(
        id=user_id, telegram_chat_id=None, telegram_bot_token=None
    )
    db_row = SimpleNamespace(telegram_chat_id=None, telegram_bot_token=None)
    get_calls: list = []

    class _FakeDb:
        async def get(self, model, key):
            get_calls.append((model, key))
            return db_row

        async def commit(self):
            return None

        async def refresh(self, _row):
            return None

    invalidated: list = []
    monkeypatch.setattr(users_module, "get_settings", lambda: SimpleNamespace(
        bot_tokens_pool=[], telegram_chat_id="-default"
    ))
    monkeypatch.setattr(users_module, "invalidate_api_key_cache", invalidated.append)

    payload = SimpleNamespace(telegram_chat_id="-1001234567890", telegram_bot_token=None)
    result = await users_module.update_storage_settings(payload, snapshot_user, _FakeDb())

    assert get_calls == [(User, user_id)]
    assert db_row.telegram_chat_id == "-1001234567890"
    assert result.telegram_chat_id == "-1001234567890"
    assert invalidated == [user_id]


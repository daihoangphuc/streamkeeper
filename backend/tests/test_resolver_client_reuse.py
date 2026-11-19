"""Regression: Worker Edge Resolver must reuse one HTTP client per adapter."""
from __future__ import annotations

import pytest

from packages.adapters.tiktok import client as tiktok_client_module
from packages.adapters.tiktok.client import TikTokClient
from packages.core.settings import Settings


class _FakeResponse:
    status_code = 200

    def json(self):
        return {"success": True, "is_live": False, "checked_from_region": "test"}


class _FakeClient:
    instances: list["_FakeClient"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.is_closed = False
        self.calls: list[tuple] = []
        _FakeClient.instances.append(self)

    async def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        return _FakeResponse()

    async def aclose(self):
        self.is_closed = True


@pytest.fixture(autouse=True)
def _fake_httpx(monkeypatch):
    _FakeClient.instances = []
    monkeypatch.setattr(tiktok_client_module.httpx, "AsyncClient", _FakeClient)


def _settings() -> Settings:
    return Settings(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only",
        tiktok_worker_resolver_url="http://resolver.local",
    )


@pytest.mark.asyncio
async def test_resolver_client_is_created_once_and_reused():
    client = TikTokClient(_settings())
    assert await client.resolve_via_worker("user1", timeout=3.0) is not None
    first = client._resolver_client_instance
    assert await client.resolve_via_worker("user2", timeout=1.0) is not None
    assert client._resolver_client_instance is first
    assert len(_FakeClient.instances) == 1
    assert first.calls[0][1]["timeout"] == 3.0
    assert first.calls[1][1]["timeout"] == 1.0


@pytest.mark.asyncio
async def test_close_closes_resolver_client():
    client = TikTokClient(_settings())
    await client.resolve_via_worker("user1")
    instance = client._resolver_client_instance
    await client.close()
    assert instance.is_closed is True
    assert client._resolver_client_instance is None


@pytest.mark.asyncio
async def test_no_resolver_url_creates_no_client():
    settings = _settings()
    settings.tiktok_worker_resolver_url = ""
    client = TikTokClient(settings)
    assert await client.resolve_via_worker("user1") is None
    assert len(_FakeClient.instances) == 0

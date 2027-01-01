"""Tests for Cloudflare Worker Resolver v2 upgrades in TikTok adapter."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from packages.adapters.base import ResolvedTarget
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.strategies import WebScraperStrategy
from packages.core.settings import Settings


def _make_settings(**overrides) -> Settings:
    defaults = dict(
        _env_file=None,
        env="development",
        database_url="sqlite+aiosqlite:///:memory:",
        secret_key="test-only",
        tiktok_worker_resolver_url="https://w1.example.workers.dev,https://w2.example.workers.dev",
        tiktok_worker_resolver_key="secret-resolver-key",
    )
    defaults.update(overrides)
    return Settings(**defaults)


@pytest.mark.asyncio
async def test_tiktok_client_multi_worker_failover_auth_and_cache() -> None:
    calls: list[tuple[str, dict[str, str], dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(
            (
                str(request.url),
                dict(request.url.params),
                {k.lower(): v for k, v in request.headers.items()},
            )
        )
        if request.url.host == "w1.example.workers.dev":
            return httpx.Response(503, json={"success": False})
        return httpx.Response(
            200,
            json={
                "success": True,
                "username": "alice",
                "is_live": True,
                "room_id": "12345678",
                "room_checked": True,
                "stream_url": "https://cdn.example/source.flv",
                "stream_urls": [
                    {"url": "https://cdn.example/source.flv", "protocol": "flv", "quality": "source"},
                    {"url": "https://cdn.example/source.m3u8", "protocol": "hls", "quality": "source"},
                ],
                "checked_from_region": "SIN",
            },
        )

    client = TikTokClient(_make_settings())
    client._resolver_client_instance = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        first = await client.resolve_via_worker("alice", room_id="12345678")
        assert first is not None
        assert first["is_live"] is True
        assert len(calls) == 2  # w1 503 -> failover to w2
        assert calls[1][1] == {"username": "alice", "room_id": "12345678"}
        assert calls[1][2]["x-resolver-key"] == "secret-resolver-key"
        assert "authorization" not in calls[1][2]
        assert "x-node-auth" not in calls[1][2]

        # Immediate second call hits 12s in-process cache -> 0 new HTTP requests!
        second = await client.resolve_via_worker("alice", room_id="12345678")
        assert second is not None
        assert second["stream_url"] == "https://cdn.example/source.flv"
        assert len(calls) == 2

        # Lookup without room_id also hits cached entry populated from room_id lookup
        third = await client.resolve_via_worker("alice")
        assert third is not None
        assert len(calls) == 2
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_tiktok_client_bypasses_edge_cache_when_use_cache_false() -> None:
    calls: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(dict(request.url.params))
        return httpx.Response(
            200,
            json={
                "success": True,
                "is_live": False,
                "room_id": None,
                "room_checked": False,
                "nickname": "Offline Creator",
                "diagnostics": {
                    "api_live": True,
                    "room_info": False,
                    "html_room_found": False,
                },
            },
        )

    client = TikTokClient(
        _make_settings(tiktok_worker_resolver_url="https://w1.example.workers.dev")
    )
    client._resolver_client_instance = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        result = await client.resolve_via_worker("alice", use_cache=False)
        assert result is not None
        assert calls == [{"username": "alice", "nocache": "1"}]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_tiktok_client_rejects_incomplete_worker_and_fails_over() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.host)
        if request.url.host == "w1.example.workers.dev":
            return httpx.Response(
                200,
                json={
                    "success": True,
                    "is_live": False,
                    "room_id": None,
                    "room_checked": False,
                    "nickname": None,
                    "diagnostics": {
                        "api_live": False,
                        "room_info": False,
                        "html_room_found": False,
                    },
                },
            )
        return httpx.Response(
            200,
            json={
                "success": True,
                "is_live": True,
                "room_id": "12345678",
                "room_checked": True,
                "diagnostics": {
                    "api_live": True,
                    "room_info": True,
                    "html_room_found": False,
                },
            },
        )

    client = TikTokClient(_make_settings())
    client._resolver_client_instance = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    try:
        result = await client.resolve_via_worker("alice")
        assert result is not None
        assert result["room_id"] == "12345678"
        assert calls == ["w1.example.workers.dev", "w2.example.workers.dev"]
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_strategy_skips_vps_webcast_when_edge_worker_v2_verifies_room_and_streams() -> None:
    client = MagicMock()
    client.settings = MagicMock(
        tiktok_cookie_session="",
        tiktok_proxy_pool_url="",
        tiktok_worker_resolver_url="https://w1.example.workers.dev",
    )
    client.stream_headers = MagicMock(return_value={"Referer": "https://www.tiktok.com/"})
    client.get_json = AsyncMock(side_effect=AssertionError("VPS IP must not be called when Edge v2 verified"))
    strat = WebScraperStrategy(client)

    # Case 1: Worker v2 already verified room_id offline (room_checked=True) -> skip VPS webcast
    client.resolve_via_worker = AsyncMock(
        return_value={
            "success": True,
            "is_live": False,
            "room_id": "7777777777",
            "room_checked": True,
            "nickname": "Creator",
            "avatar_url": "https://cdn.example/avatar.webp",
        }
    )
    target = ResolvedTarget(platform_code="tiktok", external_username="creator", room_id="7777777777")
    status = await strat.live_status(target)
    assert status.is_live is False
    assert status.display_name == "Creator"
    client.get_json.assert_not_awaited()

    # Case 2: Worker v2 returns rich stream_urls -> renditions() skips VPS webcast completely
    client.resolve_via_worker = AsyncMock(
        return_value={
            "success": True,
            "is_live": True,
            "room_id": "8888888888",
            "room_checked": True,
            "stream_url": "https://pull-flv-origin.tiktokcdn.com/origin.flv",
            "stream_urls": [
                {"url": "https://pull-flv-origin.tiktokcdn.com/origin.flv", "protocol": "flv", "quality": "source"},
                {"url": "https://pull-hls-origin.tiktokcdn.com/origin.m3u8", "protocol": "hls", "quality": "source"},
            ],
        }
    )
    renditions = await strat.renditions(target)
    assert len(renditions) == 2
    assert renditions[0].protocol == "flv"
    assert renditions[1].protocol == "hls"
    client.get_json.assert_not_awaited()

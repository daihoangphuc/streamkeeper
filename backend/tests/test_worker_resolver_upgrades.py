"""Tests for Cloudflare Worker Resolver v2 upgrades across TikTok adapter & Edge Nodes."""
from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest

from apps.edge_worker.node import EdgeWorkerNode
from apps.edge_worker.recorder import _gather_initial_candidates
from apps.edge_worker.tiktok_resolver import resolve_candidates_via_worker_url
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
            "stream_url": "https://cdn.example/origin.flv",
            "stream_urls": [
                {"url": "https://cdn.example/origin.flv", "protocol": "flv", "quality": "source"},
                {"url": "https://cdn.example/origin.m3u8", "protocol": "hls", "quality": "source"},
            ],
        }
    )
    renditions = await strat.renditions(target)
    assert len(renditions) == 2
    assert renditions[0].protocol == "flv"
    assert renditions[1].protocol == "hls"
    client.get_json.assert_not_awaited()


@pytest.mark.asyncio
async def test_edge_worker_auto_syncs_resolver_url_and_parses_multi_candidates() -> None:
    seen_headers: list[dict[str, str]] = []

    def worker_handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append({k.lower(): v for k, v in request.headers.items()})
        if request.url.host == "dead.example.workers.dev":
            return httpx.Response(502)
        return httpx.Response(
            200,
            json={
                "success": True,
                "is_live": True,
                "room_id": "555123456",
                "stream_url": "https://cdn.example/a.flv",
                "stream_urls": [
                    {"url": "https://cdn.example/a.flv", "protocol": "flv", "quality": "source"},
                    {"url": "https://cdn.example/a.m3u8", "protocol": "hls", "quality": "hd"},
                ],
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(worker_handler)) as clean_client:
        cands, rid, is_live = await resolve_candidates_via_worker_url(
            "https://dead.example.workers.dev,https://live.example.workers.dev",
            "creator_x",
            resolver_key="k123",
            nocache=True,
            http_client=clean_client,
        )

    assert rid == "555123456"
    assert is_live is True
    assert len(cands) == 2
    assert cands[0]["url"] == "https://cdn.example/a.flv"
    for hdrs in seen_headers:
        assert "x-node-auth" not in hdrs
        assert "authorization" not in hdrs
        assert hdrs.get("x-resolver-key") == "k123"

    # Verify EdgeWorkerNode auto-syncs resolver_url returned by Master /register
    def master_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "status": "ok",
                "node_id": "n-1",
                "node_name": "edge-auto",
                "region": "sg",
                "heartbeat_interval_seconds": 10,
                "resolver_url": "https://tiktok-resolver.example.workers.dev",
            },
        )

    node = EdgeWorkerNode()
    node.node_name = "edge-auto"
    node.token = "tok-123"
    node.resolver_url = ""
    node._has_local_resolver_url = False
    node._client = httpx.AsyncClient(
        base_url="http://master.local",
        headers={"x-node-auth": "tok-123"},
        transport=httpx.MockTransport(master_handler),
    )
    try:
        ok = await node.register()
        assert ok is True
        assert node.resolver_url == "https://tiktok-resolver.example.workers.dev"
    finally:
        await node._client.aclose()


@pytest.mark.asyncio
async def test_edge_gather_initial_candidates_prefers_worker_resolver_before_direct(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from apps.edge_worker import recorder as ew_recorder

    direct_mock = AsyncMock(side_effect=AssertionError("direct TikTok resolve should not run when Worker succeeds"))
    monkeypatch.setattr(ew_recorder, "resolve_tiktok_direct", direct_mock)
    monkeypatch.setattr(
        ew_recorder,
        "resolve_candidates_via_worker_url",
        AsyncMock(
            return_value=(
                [{"url": "https://cdn.example/from-cf.flv", "protocol": "flv", "quality": "source"}],
                "99887766",
                True,
            )
        ),
    )

    cands, room_id = await _gather_initial_candidates(
        {"id": "sess1"},
        "tiktok",
        "creator_cf",
        None,
        "sess1",
        resolver_url="https://tiktok-resolver.example.workers.dev",
    )
    assert room_id == "99887766"
    assert len(cands) == 1
    assert cands[0]["url"] == "https://cdn.example/from-cf.flv"
    direct_mock.assert_not_awaited()

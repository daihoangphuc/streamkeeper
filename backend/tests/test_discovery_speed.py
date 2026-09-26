"""Latency-critical mechanics behind the discovery typeahead.

The user-facing complaint was "typing in /discovery takes forever": every fresh
prefix re-ran the full multi-source search with the retrying HTTP client (a
blocked source burned its whole 2.5s budget on 403 backoff), then re-scraped
heavy HTML pages per result to confirm live status. These tests pin the three
behaviours that keep the pipeline fast:

* single-shot client calls never retry a block;
* a source that keeps failing is skipped (breaker) instead of re-asked;
* the fast live check stays on JSON endpoints — no HTML scraping.
"""
import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from packages.adapters.base import ResolvedTarget
from packages.adapters.tiktok.client import RateLimited, TikTokClient
from packages.adapters.tiktok.search import TikTokProfileSearch
from packages.adapters.tiktok.strategies import WebScraperStrategy


def _client() -> TikTokClient:
    client = TikTokClient.__new__(TikTokClient)
    client.settings = MagicMock(tiktok_worker_resolver_url="", tiktok_cookie_session="")
    client.proxy_pool = MagicMock(get_proxy=MagicMock(return_value=None))
    client.captcha_solver = MagicMock()
    client._clients = {}
    return client


# --- single-shot calls: a block must cost one attempt, not a retry storm -----


@pytest.mark.asyncio
async def test_get_json_once_does_not_retry_rate_limited() -> None:
    client = _client()
    inner = AsyncMock(
        side_effect=RateLimited("status=403"),
    )
    client._send = inner

    with pytest.raises(RateLimited):
        await client.get_json_once("https://x")

    assert inner.await_count == 1


@pytest.mark.asyncio
async def test_get_json_once_does_not_retry_http_errors() -> None:
    """A non-JSON soft-block page (200 + HTML) must also be a single attempt."""
    client = _client()
    inner = AsyncMock(side_effect=ValueError("not json"))
    client._send = inner

    with pytest.raises(ValueError):
        await client.get_json_once("https://x")

    assert inner.await_count == 1


# --- per-source breaker: a dead source is skipped, not re-asked --------------


@pytest.mark.asyncio
async def test_breaker_skips_source_after_repeated_failures() -> None:
    """After 3 consecutive failures the search API is parked: the next searches
    answer from the remaining sources without touching it again."""
    client = _client()
    calls = {"api": 0}

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        if "search/user/full" in url:
            calls["api"] += 1
            raise RateLimited("status=403")
        if "search/general/preview" in url:
            return {"sug_list": [{"content": "someuser live"}]}
        raise AssertionError(f"unexpected url {url}")

    client.get_json_once = fake_send
    client.get_text_once = AsyncMock(side_effect=AssertionError("page fallback not expected"))
    search = TikTokProfileSearch(client)

    for _ in range(3):
        results = await search.search("nonexistent_handle_xyz", limit=5)
        assert results, "preview suggestions must still come through"

    assert calls["api"] == 3, "the blocked API is asked exactly once per failure"
    for _ in range(5):
        results = await search.search("another_handle_xyz", limit=5)
        assert results

    assert calls["api"] == 3, "breaker open -> the dead source is not re-asked"


@pytest.mark.asyncio
async def test_breaker_recovers_after_success() -> None:
    """One success resets the failure count: an intermittently flaky source is
    never parked just because it failed a few times between hits."""
    client = _client()
    search = TikTokProfileSearch(client)

    for _ in range(2):
        search._breaker.record_failure("search_api")
    search._breaker.record_success("search_api")
    for _ in range(2):
        search._breaker.record_failure("search_api")

    assert not search._breaker.is_open("search_api")


@pytest.mark.asyncio
async def test_worker_resolver_runs_inside_the_parallel_batch() -> None:
    """The worker edge-resolver must not be awaited serially before the other
    sources: a slow worker must not add its latency to the batch."""
    client = _client()
    client.settings.tiktok_worker_resolver_url = "https://worker.example"

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        raise RateLimited("status=403")

    client.get_json_once = fake_send
    client.get_text_once = fake_send

    async def slow_worker(username, timeout=10.0):
        await asyncio.sleep(0.05)
        return {
            "success": True,
            "nickname": "Worker",
            "avatar_url": "http://a",
            "room_id": "123",
            "is_live": True,
        }

    client.resolve_via_worker = slow_worker
    search = TikTokProfileSearch(client)

    results = await search.search("someuser", limit=5)
    assert results[0].username == "someuser"
    assert results[0].is_live is True


# --- fast live check: JSON endpoints only ------------------------------------


@pytest.mark.asyncio
async def test_live_status_fast_known_room_asks_room_info_only() -> None:
    client = _client()

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        assert "webcast" in url and params.get("room_id") == "42"
        return {"data": {"status": 2, "id": "42", "owner": {"nickname": "Live Now"}}}

    client.get_json_once = fake_send
    client.get_text = AsyncMock(side_effect=AssertionError("full check must not run"))
    client.get_text_once = AsyncMock(side_effect=AssertionError("no HTML scraping here"))

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="u", room_id="42")
    )

    assert status.is_live is True
    assert status.room_id == "42"
    assert status.display_name == "Live Now"


@pytest.mark.asyncio
async def test_live_status_fast_resolves_room_then_checks() -> None:
    client = _client()
    urls: list[str] = []

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        urls.append(url)
        if "api-live" in url:
            return {"data": {"user": {"roomId": "77"}}}
        return {"data": {"status": 4, "id": "77"}}

    client.get_json_once = fake_send
    client.get_text_once = AsyncMock(side_effect=AssertionError("no HTML scraping here"))

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="u")
    )

    assert status.is_live is False
    assert status.room_id == "77"
    assert len(urls) == 2


@pytest.mark.asyncio
async def test_empty_or_invalid_json_does_not_trip_circuit_breaker() -> None:
    """When TikTok returns 200 with empty body or HTML instead of JSON, get_json_once
    returns {} safely without raising JSONDecodeError, and search_api breaker remains closed."""
    client = _client()

    # Mock response with empty text
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = ""
    mock_resp.raise_for_status = MagicMock()

    # httpx.Client.cookies.clear() is synchronous; AsyncMock here turns that
    # call into an unawaited coroutine and creates a misleading test warning.
    mock_httpx_client = MagicMock()
    mock_httpx_client.get = AsyncMock(return_value=mock_resp)
    client._get_client = MagicMock(return_value=mock_httpx_client)

    search = TikTokProfileSearch(client)
    for _ in range(5):
        results = await search.search("testuser", limit=5)
        assert results[0].username == "testuser"

    # Circuit breaker must still be closed, not tripped by empty responses
    assert not search._breaker.is_open("search_api")


@pytest.mark.asyncio
async def test_live_status_fast_prefers_worker_resolver() -> None:
    """live_status_fast should query worker resolver first if configured, avoiding TikTok 403 blocks."""
    client = _client()
    client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": True,
        "room_id": "999888",
        "nickname": "Edge Live Star",
        "avatar_url": "https://img.test/avatar.jpg",
    })
    client.get_json_once = AsyncMock(side_effect=AssertionError("direct API should not be called"))

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="worker_star")
    )

    assert status.is_live is True
    assert status.room_id == "999888"
    assert status.display_name == "Edge Live Star"
    client.resolve_via_worker.assert_awaited_once_with("worker_star", timeout=2.5)
    client.get_json_once.assert_not_called()


@pytest.mark.asyncio
async def test_live_status_fast_keeps_avatar_when_offline() -> None:
    """api-live tra user (avatar + nickname) ngay ca khi offline: avatar phai
    duoc giu lai thay vi vut bo — neu khong ket qua /discovery khong bao gio
    co avatar khi worker chua cau hinh va profile HTML bi captcha."""
    client = _client()

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        assert "api-live" in url
        return {
            "data": {
                "user": {
                    "uniqueId": "offline_star",
                    "nickname": "Offline Star",
                    "avatarMedium": "https://img.test/offline.jpg",
                }
            }
        }

    client.get_json_once = fake_send

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="offline_star")
    )

    assert status.is_live is False
    assert status.avatar_url == "https://img.test/offline.jpg"
    assert status.display_name == "Offline Star"


@pytest.mark.asyncio
async def test_live_status_fast_keeps_avatar_when_room_ended() -> None:
    """room/info tra status 4 (ended) + owner rong: giu avatar tu api-live."""
    client = _client()

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        if "api-live" in url:
            return {
                "data": {
                    "user": {
                        "uniqueId": "ended_star",
                        "nickname": "Ended Star",
                        "avatarMedium": "https://img.test/ended.jpg",
                        "roomId": "66",
                    }
                }
            }
        assert "webcast" in url
        return {"data": {"status": 4, "id": "66", "owner": {}}}

    client.get_json_once = fake_send

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="ended_star")
    )

    assert status.is_live is False
    assert status.room_id == "66"
    assert status.avatar_url == "https://img.test/ended.jpg"
    assert status.display_name == "Ended Star"


@pytest.mark.asyncio
async def test_live_status_fast_keeps_api_avatar_when_room_info_fails() -> None:
    """room/info fail (WAF) nhung api-live da cho avatar: giu avatar tu
    api-live thay vi tra LiveStatus tran."""
    client = _client()

    async def fake_send(url, params=None, with_cookie=True, *, as_json=True):
        if "api-live" in url:
            return {
                "data": {
                    "user": {
                        "uniqueId": "waf_user",
                        "nickname": "WAF User",
                        "avatarThumb": "https://img.test/waf.jpg",
                        "roomId": "55",
                    }
                }
            }
        raise TimeoutError("waf blocked")

    client.get_json_once = fake_send

    strat = WebScraperStrategy(client)
    status = await strat.live_status_fast(
        ResolvedTarget(platform_code="tiktok", external_username="waf_user")
    )

    assert status.is_live is False
    assert status.room_id == "55"
    assert status.avatar_url == "https://img.test/waf.jpg"
    assert status.display_name == "WAF User"

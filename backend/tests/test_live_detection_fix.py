"""Regression tests cho bug fix live detection.

Bug #1: NameError 'title' undefined trong WebScraperStrategy.live_status()
        khi Cloudflare Worker Resolver trả về is_live=True + stream_url.

Bug #4: UnboundLocalError 'payload' trong WebScraperStrategy.renditions()
        khi room_id là None (block `if room_id:` bị skip).
"""
from __future__ import annotations

import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from packages.adapters.base import LiveStatus, ResolvedTarget
from packages.adapters.tiktok.strategies import WebScraperStrategy


def _make_strategy() -> WebScraperStrategy:
    """Tạo WebScraperStrategy với client mock."""
    client = MagicMock()
    client.settings = MagicMock()
    client.settings.tiktok_cookie_session = ""
    client.settings.tiktok_proxy_pool_url = ""
    client.settings.tiktok_worker_resolver_url = "https://fake-worker.example.com"
    client.stream_headers = MagicMock(return_value={})
    return WebScraperStrategy(client)


# ---------------------------------------------------------------------------
# Bug #1: title NameError
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_live_status_worker_live_with_stream_url_no_nameerror():
    """Bug #1: Worker trả is_live=True + stream_url phải trả LiveStatus(is_live=True)
    mà KHÔNG ném NameError."""
    strat = _make_strategy()

    # Worker resolver trả về live + stream URL
    strat.client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": True,
        "room_id": "7123456789",
        "stream_url": "https://pull-hls.tiktok.com/live/hangcuong68.m3u8",
        "title": "TRIỆU HÀNG 193 live stream",
    })

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="hangcuong68",
        room_id="7123456789",
    )

    result = await strat.live_status(target)

    assert result.is_live is True
    assert result.room_id == "7123456789"
    # title phải được lấy từ worker_data, không ném NameError
    assert result.title == "TRIỆU HÀNG 193 live stream"


@pytest.mark.asyncio
async def test_live_status_worker_live_with_stream_url_no_title_field():
    """Bug #1: Worker trả is_live=True + stream_url nhưng KHÔNG có 'title' field
    -> title phải là None, không crash."""
    strat = _make_strategy()

    strat.client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": True,
        "room_id": "9999999999",
        "stream_url": "https://pull-flv.tiktok.com/live/user123.flv",
        # không có 'title' key
    })

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="user123",
        room_id=None,
    )

    result = await strat.live_status(target)

    assert result.is_live is True
    assert result.title is None  # worker_data.get("title") or None -> None


@pytest.mark.asyncio
async def test_live_status_worker_offline_no_room_id_returns_offline():
    """Bug #2 logic: Worker báo offline + không có existing_room_id -> offline ngay."""
    strat = _make_strategy()

    strat.client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": False,
        "room_id": None,
    })

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="someuser",
        room_id=None,
    )

    result = await strat.live_status(target)
    assert result.is_live is False


@pytest.mark.asyncio
async def test_live_status_worker_offline_existing_room_id_checks_room_info():
    """Bug #2 logic: Khi worker báo offline nhưng có existing_room_id,
    hệ thống phải query room/info để cross-verify trước khi quyết định."""
    strat = _make_strategy()

    strat.client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": False,  # worker báo offline
        "room_id": "7777777777",
    })

    # Room/info xác nhận: thật ra ĐANG LIVE (status=2)
    strat.client.get_json = AsyncMock(return_value={
        "data": {
            "id": "7777777777",
            "status": 2,  # LIVE!
            "title": "Đang live nè",
            "owner": {},
        }
    })

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="hangcuong68",
        room_id="7777777777",  # existing room_id
    )

    result = await strat.live_status(target)
    # room/info nói live -> phải trả True dù worker nói False
    assert result.is_live is True


# ---------------------------------------------------------------------------
# Bug #4: UnboundLocalError payload trong renditions()
# ---------------------------------------------------------------------------

@pytest.mark.asyncio
async def test_renditions_no_room_id_no_unboundlocalerror():
    """Bug #4: Khi room_id là None, hàm renditions() không được crash
    UnboundLocalError trên biến 'payload'."""
    strat = _make_strategy()

    # room_id là None -> _room_id_for trả None -> block `if room_id:` bị skip
    strat.client.resolve_via_worker = AsyncMock(return_value=None)

    async def _fake_resolve(username):
        return None, None

    strat._resolve_room_id = _fake_resolve

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="someofflineuser",
        room_id=None,
    )

    # Phải trả list rỗng, KHÔNG ném UnboundLocalError
    result = await strat.renditions(target)
    assert isinstance(result, list)
    assert len(result) == 0


@pytest.mark.asyncio
async def test_renditions_worker_provides_stream_url_when_no_room_id():
    """Bug #4: Khi room_id là None nhưng worker có stream_url -> trả 1 rendition."""
    strat = _make_strategy()

    strat.client.resolve_via_worker = AsyncMock(return_value={
        "success": True,
        "is_live": True,
        "stream_url": "https://pull-hls.tiktok.com/stream/test.m3u8",
    })

    async def _fake_resolve(username):
        return None, None

    strat._resolve_room_id = _fake_resolve

    target = ResolvedTarget(
        platform_code="tiktok",
        external_username="testuser",
        room_id=None,
    )

    result = await strat.renditions(target)
    assert len(result) == 1
    assert result[0].url == "https://pull-hls.tiktok.com/stream/test.m3u8"
    assert result[0].protocol == "hls"

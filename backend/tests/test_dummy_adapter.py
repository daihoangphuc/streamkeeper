"""Dummy adapter behavior (no network, no DB)."""
import pytest

from packages.adapters.dummy.adapter import DummyAdapter


@pytest.mark.asyncio
async def test_live_detection_and_renditions():
    adapter = DummyAdapter()
    resolved = await adapter.resolve_target("@tester_live")
    assert resolved.external_username == "tester_live"
    assert resolved.external_user_id == "dummy-tester_live"

    status = await adapter.check_live(resolved)
    assert status.is_live is True

    offline = await adapter.check_live(await adapter.resolve_target("someone"))
    assert offline.is_live is False

    renditions = await adapter.get_stream_renditions(resolved)
    assert renditions and renditions[0].protocol == "hls"


@pytest.mark.asyncio
async def test_bulk_check_live_default_path():
    adapter = DummyAdapter()
    targets = [await adapter.resolve_target(n) for n in ("a_live", "b", "c_live")]
    result = await adapter.bulk_check_live(targets)
    assert result["a_live"].is_live is True
    assert result["c_live"].is_live is True
    assert result["b"].is_live is False

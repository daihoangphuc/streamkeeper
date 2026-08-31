"""Tests for Smart Proxy Pool Manager & Health tracking."""
import time
import pytest
from packages.core.proxy_manager import (
    ProxyEntry,
    ProxyStatus,
    ProxyStrategy,
    SmartProxyPool,
)


def test_proxy_entry_parsing():
    entry1 = ProxyEntry.from_url("http://user:pass@192.168.1.100:8080", region="vn", tags=["residential"])
    assert entry1 is not None
    assert entry1.protocol == "http"
    assert entry1.host == "192.168.1.100"
    assert entry1.port == 8080
    assert entry1.username == "user"
    assert entry1.password == "pass"
    assert entry1.region == "vn"
    assert "residential" in entry1.tags
    assert entry1._safe_url() == "http://user:****@192.168.1.100:8080"

    entry2 = ProxyEntry.from_url("socks5://10.0.0.1:1080")
    assert entry2 is not None
    assert entry2.protocol == "socks5"
    assert entry2.port == 1080


def test_smart_proxy_pool_load_and_strategy():
    raw = "http://1.1.1.1:8080, http://2.2.2.2:8080\nhttp://3.3.3.3:8080"
    pool = SmartProxyPool(raw_proxies=raw, strategy=ProxyStrategy.LEAST_USED)
    assert pool.total_count == 3
    assert pool.available_count == 3

    # Pick proxy least used
    p1 = pool.get_proxy()
    assert p1 is not None
    assert p1.host in ("1.1.1.1", "2.2.2.2", "3.3.3.3")

    # Pick again, should pick another because p1 was just used
    p2 = pool.get_proxy()
    assert p2 is not None
    assert p2.host != p1.host


def test_proxy_cooldown_on_rate_limit():
    pool = SmartProxyPool("http://1.1.1.1:8080, http://2.2.2.2:8080", default_cooldown_seconds=10.0)
    p1 = pool.get_proxy()
    assert p1 is not None

    # Simulate 429 RateLimit on p1
    pool.record_failure(p1, status_code=429)
    assert p1.status == ProxyStatus.COOLDOWN
    assert not p1.is_available

    # Now get_proxy should only return p2
    p2 = pool.get_proxy()
    assert p2 is not None
    assert p2.host != p1.host

    # Simulate success on p2
    pool.record_success(p2, latency_ms=120.0)
    assert p2.status == ProxyStatus.HEALTHY
    assert p2.success_count == 1
    assert p2.latency_ms == 120.0
    assert p2.reputation_score > 50.0

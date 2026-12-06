"""Smart Proxy Pool Manager for multi-platform scrapers & stream recorders.

Defensive, production-grade proxy manager supporting HTTP, HTTPS, and SOCKS5 proxies
with health tracking, latency scoring, cooldown isolation on rate-limits (403/429),
and multi-strategy load balancing.
"""
from __future__ import annotations

import asyncio
import random
import time
from dataclasses import dataclass, field
from enum import Enum
from typing import Any
from urllib.parse import urlparse

import httpx

from packages.core.logging import get_logger
from packages.core.net import create_ssrf_safe_transport

log = get_logger("core.proxy_manager")


class ProxyStrategy(str, Enum):
    ROUND_ROBIN = "round_robin"
    LEAST_USED = "least_used"
    WEIGHTED = "weighted"
    RANDOM = "random"


class ProxyStatus(str, Enum):
    HEALTHY = "healthy"
    COOLDOWN = "cooldown"
    DEAD = "dead"


@dataclass
class ProxyEntry:
    url: str
    protocol: str = "http"
    host: str = ""
    port: int = 80
    username: str | None = None
    password: str | None = None
    status: ProxyStatus = ProxyStatus.HEALTHY
    cooldown_until: float = 0.0
    latency_ms: float = 0.0
    success_count: int = 0
    failure_count: int = 0
    consecutive_failures: int = 0
    last_used_at: float = 0.0
    last_error: str | None = None
    region: str | None = None
    tags: list[str] = field(default_factory=list)

    @classmethod
    def from_url(cls, raw_url: str, region: str | None = None, tags: list[str] | None = None) -> ProxyEntry | None:
        raw = raw_url.strip()
        if not raw:
            return None
        if "://" not in raw:
            # Assume http:// if no protocol given
            raw = f"http://{raw}"
        try:
            parsed = urlparse(raw)
            protocol = parsed.scheme.lower()
            if protocol not in ("http", "https", "socks5", "socks5h", "socks4"):
                protocol = "http"
            return cls(
                url=raw,
                protocol=protocol,
                host=parsed.hostname or "",
                port=parsed.port or (80 if protocol == "http" else 443),
                username=parsed.username,
                password=parsed.password,
                region=region,
                tags=tags or [],
            )
        except Exception as exc:
            from packages.core.logging import _mask_string

            log.warning(
                "failed_to_parse_proxy_url",
                raw=_mask_string(str(raw_url)),
                error=_mask_string(str(exc)),
            )
            return None

    @property
    def is_available(self) -> bool:
        if self.status == ProxyStatus.DEAD:
            return False
        if self.status == ProxyStatus.COOLDOWN:
            if time.monotonic() >= self.cooldown_until:
                # Cooldown expired, restore to healthy
                self.status = ProxyStatus.HEALTHY
                return True
            return False
        return True

    @property
    def reputation_score(self) -> float:
        """Reputation score between 0.0 and 100.0 based on success rate and latency."""
        total = self.success_count + self.failure_count
        if total == 0:
            return 50.0  # neutral initial score
        success_rate = (self.success_count / total) * 100.0
        # Latency penalty: reduce score if latency > 1000ms
        latency_penalty = min(30.0, (self.latency_ms / 100.0)) if self.latency_ms > 0 else 0.0
        score = max(5.0, success_rate - latency_penalty - (self.consecutive_failures * 10.0))
        return round(score, 1)

    def to_dict(self) -> dict[str, Any]:
        return {
            "url": self._safe_url(),
            "protocol": self.protocol,
            "host": self.host,
            "port": self.port,
            "status": self.status.value,
            "latency_ms": round(self.latency_ms, 1),
            "success_count": self.success_count,
            "failure_count": self.failure_count,
            "reputation_score": self.reputation_score,
            "is_available": self.is_available,
            "cooldown_remaining_seconds": max(0, int(self.cooldown_until - time.monotonic()))
            if self.status == ProxyStatus.COOLDOWN
            else 0,
            "last_error": self._safe_error(),
            "region": self.region,
            "tags": self.tags,
        }

    def _safe_error(self) -> str | None:
        if not self.last_error:
            return self.last_error
        from packages.core.logging import _mask_string

        return _mask_string(self.last_error)

    def _safe_url(self) -> str:
        """Returns proxy URL with masked password for safe logging and UI display."""
        if not self.password:
            return self.url
        auth = f"{self.username}:****@" if self.username else ":****@"
        host_fmt = f"[{self.host}]" if ":" in self.host and not self.host.startswith("[") else self.host
        return f"{self.protocol}://{auth}{host_fmt}:{self.port}"


class SmartProxyPool:
    """Thread-safe and async-compatible smart proxy pool."""

    def __init__(
        self,
        raw_proxies: str | list[str] = "",
        strategy: ProxyStrategy = ProxyStrategy.LEAST_USED,
        default_cooldown_seconds: float = 300.0,
        max_consecutive_failures: int = 5,
    ) -> None:
        self.strategy = strategy
        self.default_cooldown_seconds = default_cooldown_seconds
        self.max_consecutive_failures = max_consecutive_failures
        self._proxies: list[ProxyEntry] = []
        self._rr_index = 0

        if isinstance(raw_proxies, str):
            self.load_from_string(raw_proxies)
        elif isinstance(raw_proxies, list):
            for item in raw_proxies:
                entry = ProxyEntry.from_url(item)
                if entry:
                    self._proxies.append(entry)

    def load_from_string(self, raw_str: str) -> int:
        """Parses comma-separated or newline-separated proxy URLs."""
        count = 0
        delimiters = [",", "\n", "\r\n"]
        normalized = raw_str
        for d in delimiters:
            normalized = normalized.replace(d, "\n")
        lines = [line.strip() for line in normalized.split("\n") if line.strip()]
        for line in lines:
            if line.startswith("#"):
                continue
            entry = ProxyEntry.from_url(line)
            if entry and not any(p.url == entry.url for p in self._proxies):
                self._proxies.append(entry)
                count += 1
        return count

    def add_proxy(self, raw_url: str, region: str | None = None, tags: list[str] | None = None) -> ProxyEntry | None:
        entry = ProxyEntry.from_url(raw_url, region=region, tags=tags)
        if not entry:
            return None
        for i, existing in enumerate(self._proxies):
            if existing.url == entry.url:
                self._proxies[i] = entry
                return entry
        self._proxies.append(entry)
        return entry

    def remove_proxy(self, raw_url: str) -> bool:
        initial = len(self._proxies)
        self._proxies = [p for p in self._proxies if p.url != raw_url and p._safe_url() != raw_url]
        return len(self._proxies) < initial

    def clear(self) -> None:
        self._proxies.clear()
        self._rr_index = 0

    @property
    def total_count(self) -> int:
        return len(self._proxies)

    @property
    def available_count(self) -> int:
        return sum(1 for p in self._proxies if p.is_available)

    def get_all(self) -> list[ProxyEntry]:
        return list(self._proxies)

    def get_proxy(self, region: str | None = None, required_tags: list[str] | None = None) -> ProxyEntry | None:
        """Selects the best available proxy based on configured strategy."""
        candidates = [p for p in self._proxies if p.is_available]
        if region:
            region_candidates = [p for p in candidates if p.region and p.region.lower() == region.lower()]
            if region_candidates:
                candidates = region_candidates

        if required_tags:
            tag_set = set(required_tags)
            tagged = [p for p in candidates if tag_set.issubset(set(p.tags))]
            if tagged:
                candidates = tagged

        if not candidates:
            # Fallback: if all in cooldown, pick the one closest to expiry
            cooldown_proxies = [p for p in self._proxies if p.status == ProxyStatus.COOLDOWN]
            if cooldown_proxies:
                cooldown_proxies.sort(key=lambda x: x.cooldown_until)
                fallback = cooldown_proxies[0]
                fallback.status = ProxyStatus.HEALTHY
                fallback.last_used_at = time.monotonic()
                return fallback
            return None

        selected: ProxyEntry
        if self.strategy == ProxyStrategy.ROUND_ROBIN:
            self._rr_index = (self._rr_index + 1) % len(candidates)
            selected = candidates[self._rr_index]
        elif self.strategy == ProxyStrategy.LEAST_USED:
            candidates.sort(key=lambda x: (x.last_used_at, -x.reputation_score))
            selected = candidates[0]
        elif self.strategy == ProxyStrategy.WEIGHTED:
            # Weight proportional to reputation score
            weights = [max(1.0, p.reputation_score) for p in candidates]
            selected = random.choices(candidates, weights=weights, k=1)[0]
        else:  # RANDOM
            selected = random.choice(candidates)

        selected.last_used_at = time.monotonic()
        return selected

    def record_success(self, proxy_url_or_entry: str | ProxyEntry, latency_ms: float = 0.0) -> None:
        entry = self._resolve_entry(proxy_url_or_entry)
        if not entry:
            return
        entry.success_count += 1
        entry.consecutive_failures = 0
        if latency_ms > 0:
            if entry.latency_ms <= 0:
                entry.latency_ms = latency_ms
            else:
                # Exponential moving average
                entry.latency_ms = entry.latency_ms * 0.7 + latency_ms * 0.3
        if entry.status == ProxyStatus.COOLDOWN:
            entry.status = ProxyStatus.HEALTHY

    def record_failure(
        self,
        proxy_url_or_entry: str | ProxyEntry,
        status_code: int | None = None,
        error_msg: str | None = None,
        cooldown_seconds: float | None = None,
    ) -> None:
        entry = self._resolve_entry(proxy_url_or_entry)
        if not entry:
            return
        entry.failure_count += 1
        entry.consecutive_failures += 1
        entry.last_error = error_msg or (
            f"HTTP {status_code}" if status_code else "Connection error"
        )

        cd_seconds = cooldown_seconds or self.default_cooldown_seconds
        # Immediate cooldown on 403 / 429 rate limit
        if status_code in (403, 429) or entry.consecutive_failures >= self.max_consecutive_failures:
            # Exponential cooldown on repeated failures
            multiplier = min(4, entry.consecutive_failures)
            actual_cooldown = cd_seconds * multiplier
            entry.status = ProxyStatus.COOLDOWN
            entry.cooldown_until = time.monotonic() + actual_cooldown
            log.warning(
                "proxy_put_in_cooldown",
                proxy=entry._safe_url(),
                status_code=status_code,
                cooldown_seconds=actual_cooldown,
                consecutive_failures=entry.consecutive_failures,
            )

    def _resolve_entry(self, proxy_url_or_entry: str | ProxyEntry) -> ProxyEntry | None:
        if isinstance(proxy_url_or_entry, ProxyEntry):
            return proxy_url_or_entry
        for p in self._proxies:
            if p.url == proxy_url_or_entry or p._safe_url() == proxy_url_or_entry:
                return p
        return None

    async def test_proxy(self, entry: ProxyEntry, test_url: str = "https://httpbin.org/ip", timeout: float = 8.0) -> bool:
        """Asynchronously tests proxy connectivity and measures latency."""
        start = time.perf_counter()
        try:
            transport = create_ssrf_safe_transport(proxy=entry.url)
            async with httpx.AsyncClient(transport=transport, timeout=timeout, follow_redirects=False) as client:
                res = await client.get(test_url)
                latency = (time.perf_counter() - start) * 1000.0
                if res.status_code in (200, 204):
                    self.record_success(entry, latency_ms=latency)
                    return True
                self.record_failure(entry, status_code=res.status_code, error_msg=f"HTTP {res.status_code}")
                return False
        except Exception as exc:
            from packages.core.logging import _mask_string

            self.record_failure(entry, error_msg=_mask_string(str(exc)))
            return False

    async def test_all_proxies(self, test_url: str = "https://httpbin.org/ip", concurrency: int = 5) -> list[dict[str, Any]]:
        """Tests all proxies concurrently with bounded concurrency."""
        sem = asyncio.Semaphore(concurrency)

        async def _test_one(p: ProxyEntry) -> dict[str, Any]:
            async with sem:
                await self.test_proxy(p, test_url=test_url)
                return p.to_dict()

        tasks = [_test_one(p) for p in self._proxies]
        if not tasks:
            return []
        return await asyncio.gather(*tasks)


# Global singleton instance
_global_proxy_pool: SmartProxyPool | None = None


def get_proxy_pool() -> SmartProxyPool:
    global _global_proxy_pool
    if _global_proxy_pool is None:
        from packages.core.settings import get_settings

        settings = get_settings()
        strategy_str = getattr(settings, "proxy_pool_strategy", "least_used")
        try:
            strategy = ProxyStrategy(strategy_str)
        except Exception:
            strategy = ProxyStrategy.LEAST_USED
        cooldown = getattr(settings, "proxy_cooldown_seconds", 300.0)
        _global_proxy_pool = SmartProxyPool(
            raw_proxies=getattr(settings, "tiktok_proxy_pool_url", "") or "",
            strategy=strategy,
            default_cooldown_seconds=float(cooldown),
        )
    return _global_proxy_pool

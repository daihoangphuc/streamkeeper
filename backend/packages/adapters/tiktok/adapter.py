"""TikTok adapter -- the one place that knows TikTok exists (spec section 6).

Implements the PlatformAdapter contract using a config-driven fallback chain of
strategies with a per-target circuit breaker. Room-id resolution is cached in
memory here (the poller also persists it on the target row + a Redis TTL in a
full deployment).
"""
from __future__ import annotations

from packages.adapters.base import (
    AdapterError,
    BaseAdapter,
    LiveStatus,
    ResolvedTarget,
    StreamRendition,
    TargetNotFoundError,
)
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.strategies import (
    CircuitBreaker,
    ManagedProviderStrategy,
    MobileApiStrategy,
    WebScraperStrategy,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings

log = get_logger("tiktok.adapter")


class TikTokAdapter(BaseAdapter):
    platform_code = "tiktok"

    def __init__(self) -> None:
        self.settings = get_settings()
        self.client = TikTokClient(self.settings)
        self._breaker = CircuitBreaker(threshold=self.settings.poller_circuit_breaker_threshold)
        self._room_cache: dict[str, str] = {}

        # Build the fallback chain; managed provider only if configured.
        self._strategies = [WebScraperStrategy(self.client), MobileApiStrategy(self.client)]
        if self.settings.tiktok_managed_api_provider:
            self._strategies.append(ManagedProviderStrategy(self.client))

    async def resolve_target(self, username: str) -> ResolvedTarget:
        u = username.lstrip("@")
        last_error: Exception | None = None
        for strat in self._strategies:
            try:
                resolved = await strat.resolve(u)
                if u in self._room_cache:
                    resolved.room_id = self._room_cache[u]
                return resolved
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                continue
        raise TargetNotFoundError(f"could not resolve @{u}: {last_error}")

    async def check_live(self, target: ResolvedTarget) -> LiveStatus:
        key = target.external_username
        if self._breaker.is_open(key):
            raise AdapterError(f"circuit open for {key}")
        last_error: Exception | None = None
        for strat in self._strategies:
            try:
                status = await strat.live_status(target)
                self._breaker.record_success(key)
                if status.room_id:
                    self._room_cache[key] = status.room_id
                return status
            except NotImplementedError:
                continue
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                continue
        self._breaker.record_failure(key)
        raise AdapterError(f"check_live failed for {key}: {last_error}")

    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        last_error: Exception | None = None
        for strat in self._strategies:
            try:
                renditions = await strat.renditions(target)
                if renditions:
                    return renditions
            except NotImplementedError:
                continue
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                continue
        if last_error:
            raise AdapterError(f"no renditions for {target.external_username}: {last_error}")
        return []

    async def close(self) -> None:
        await self.client.close()

    # A real deployment would override bulk_check_live to use the managed
    # provider's bulk endpoint (up to 50 accounts/call) when configured;
    # otherwise BaseAdapter's bounded-concurrency gather is used.

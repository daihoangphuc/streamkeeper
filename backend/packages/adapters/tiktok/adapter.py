"""TikTok adapter -- the one place that knows TikTok exists (spec section 6).

Implements the PlatformAdapter contract using a config-driven fallback chain of
strategies with a per-target circuit breaker. Room-id resolution is cached in
memory here (the poller also persists it on the target row + a Redis TTL in a
full deployment).
"""
from __future__ import annotations

import time

from packages.adapters.base import (
    AdapterError,
    BaseAdapter,
    LiveStatus,
    ProfileSuggestion,
    ResolvedTarget,
    StreamRendition,
)
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.search import TikTokProfileSearch
from packages.adapters.tiktok.strategies import (
    CircuitBreaker,
    ManagedProviderStrategy,
    WebScraperStrategy,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings

log = get_logger("tiktok.adapter")


class TikTokAdapter(BaseAdapter):
    platform_code = "tiktok"

    # TTL cho room_id cache: room id chi dung trong mot phien live; giu mai mot
    # room cu khien phien sau do resolve tre (room da chet) va cache phinh
    # khong gioi han theo so target tung xem. 30 phut la du cho mot phien live
    # dai, va du ngan de room het han khong con anh huong.
    _ROOM_CACHE_TTL_SECONDS = 1800.0
    _ROOM_CACHE_MAX_ENTRIES = 1024

    def __init__(self) -> None:
        self.settings = get_settings()
        self.client = TikTokClient(self.settings)
        self._breaker = CircuitBreaker(threshold=self.settings.poller_circuit_breaker_threshold)
        self._room_cache: dict[str, tuple[str, float]] = {}
        # Typeahead search for the Add-a-target form. Isolated in search.py so
        # the (inherently brittle) scraping of TikTok's search/profile surfaces
        # never mixes with the recording-critical live-check path.
        self._profile_search = TikTokProfileSearch(self.client)

        # Build the fallback chain; managed provider only if configured.
        self._strategies = [WebScraperStrategy(self.client)]
        if self.settings.tiktok_managed_api_provider:
            self._strategies.append(ManagedProviderStrategy(self.client))

    def _room_cache_get(self, username: str) -> str | None:
        entry = self._room_cache.get(username)
        if entry is None:
            return None
        room_id, stored_at = entry
        if time.monotonic() - stored_at > self._ROOM_CACHE_TTL_SECONDS:
            self._room_cache.pop(username, None)
            return None
        return room_id

    def _room_cache_set(self, username: str, room_id: str) -> None:
        if len(self._room_cache) >= self._ROOM_CACHE_MAX_ENTRIES:
            # Xoa nhanh nua cu nhat theo thoi diem luu; cache nay chi la
            # duong tat resolve, khong phai du lieu nghiep vu.
            for key, _ in sorted(self._room_cache.items(), key=lambda kv: kv[1][1])[: self._ROOM_CACHE_MAX_ENTRIES // 4]:
                self._room_cache.pop(key, None)
        self._room_cache[username] = (room_id, time.monotonic())

    async def resolve_target(self, username: str) -> ResolvedTarget:
        u = username.lstrip("@")
        for strat in self._strategies:
            try:
                resolved = await strat.resolve(u)
                cached = self._room_cache_get(u)
                if cached:
                    resolved.room_id = cached
                return resolved
            except Exception:  # noqa: BLE001
                continue
        # Fallback: when creator is currently offline, still create a valid ResolvedTarget
        # so the poller can watch them and trigger recording as soon as they go live!
        return ResolvedTarget(
            platform_code="tiktok",
            external_username=u,
            room_id=self._room_cache_get(u),
        )

    async def check_live(self, target: ResolvedTarget) -> LiveStatus:
        key = target.external_username
        if self._breaker.is_open(key):
            raise AdapterError(f"circuit open for {key}")
        last_error: Exception | None = None
        for strat in self._strategies:
            try:
                status = await strat.live_status(target)
                self._breaker.record_success(key)
                if status.is_live and status.room_id:
                    self._room_cache_set(key, status.room_id)
                return status
            except NotImplementedError:
                continue
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                continue
        self._breaker.record_failure(key)
        raise AdapterError(f"check_live failed for {key}: {last_error}")

    async def check_live_fast(self, target: ResolvedTarget) -> LiveStatus:
        """Typeahead-grade live check: first strategy's JSON-only path.

        The full :meth:`check_live` chain can scrape two HTML pages per user and
        then replay everything through the (identical) alternate strategy; for
        search-result decoration that latency is pure waste, so this stops at
        the cheap JSON endpoints and answers "not live" when inconclusive.
        """
        for strat in self._strategies:
            fast = getattr(strat, "live_status_fast", None)
            if fast is None:
                continue
            try:
                return await fast(target)
            except NotImplementedError:
                continue
            except Exception as exc:  # noqa: BLE001 - a hint must never raise
                log.info(
                    "tiktok.check_live_fast_failed",
                    username=target.external_username,
                    strategy=strat.name,
                    err=str(exc),
                )
                return LiveStatus(is_live=False)
        return LiveStatus(is_live=False)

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

    async def search_profiles(self, query: str, limit: int = 8) -> list[ProfileSuggestion]:
        """Best-effort account search for the Add-a-target typeahead.

        Returns [] instead of raising: an empty dropdown lets the user type the
        handle manually, while an exception would block adding a target at all.
        Room ids found here seed the live check, saving one request per result.
        """
        try:
            results = await self._profile_search.search(query, limit=limit)
        except Exception as exc:  # noqa: BLE001 - typeahead is never critical
            log.info("search.failed", query=query, err=str(exc))
            return []
        for item in results:
            if item.room_id and self._room_cache_get(item.username) is None:
                self._room_cache_set(item.username, item.room_id)
        return results

    async def get_profile(self, username: str) -> ProfileSuggestion | None:
        """Lay thong tin profile (avatar, nickname, room_id) cua streamer tu adapter."""
        try:
            return await self._profile_search.profile(username)
        except Exception as exc:  # noqa: BLE001
            log.info("tiktok.get_profile_failed", username=username, err=str(exc))
            return None

    async def close(self) -> None:
        await self.client.close()

    # A real deployment would override bulk_check_live to use the managed
    # provider's bulk endpoint (up to 50 accounts/call) when configured;
    # otherwise BaseAdapter's bounded-concurrency gather is used.

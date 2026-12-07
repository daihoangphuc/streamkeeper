"""The platform-adapter contract -- the extensibility mechanism (spec section 5).

Every platform-specific behavior (resolving a username, checking live status,
getting a playable stream URL) goes behind this interface. Nothing outside
`packages/adapters/<platform>/` should ever know a specific platform exists.
"""
from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Literal, Protocol, runtime_checkable

from pydantic import BaseModel, field_validator


class AdapterError(Exception):
    """Generic, retryable adapter failure (network, transient WAF, etc.)."""


class TargetNotFoundError(AdapterError):
    """The username does not exist / cannot be resolved."""


class ResolvedTarget(BaseModel):
    platform_code: str
    external_username: str
    external_user_id: str | None = None
    room_id: str | None = None


class LiveStatus(BaseModel):
    is_live: bool
    room_id: str | None = None
    title: str | None = None
    viewer_count: int | None = None
    started_at: datetime | None = None
    display_name: str | None = None
    avatar_url: str | None = None


class ProfileSuggestion(BaseModel):
    """One typeahead result for the "Add a target" form.

    Deliberately platform-neutral: the UI renders avatar + display name +
    @username + a platform chip + a live ring, and knows nothing about TikTok.
    Adding YouTube/Twitch later means implementing `search_profiles` in that
    adapter -- zero UI or API changes.
    """

    platform_code: str
    username: str
    display_name: str | None = None
    avatar_url: str | None = None
    follower_count: int | None = None
    # False also means "unknown": live status is only resolved for the first few
    # results (see Settings.discovery_live_check_limit) so typing stays instant.
    is_live: bool = False
    room_id: str | None = None
    profile_url: str | None = None
    verified: bool = False


_QUALITY_ALIASES: dict[str, Literal["source", "fhd", "hd", "sd", "audio_only"]] = {
    "source": "source",
    "origin": "source",
    "original": "source",
    "raw": "source",
    "fhd": "fhd",
    "full_hd": "fhd",
    "full_hd1": "fhd",
    "uhd": "fhd",
    "uhd_60": "fhd",
    "1080p": "fhd",
    "hd": "hd",
    "hd1": "hd",
    "720p": "hd",
    "sd": "sd",
    "sd1": "sd",
    "sd2": "sd",
    "ld": "sd",
    "480p": "sd",
    "360p": "sd",
    "audio_only": "audio_only",
    "audio": "audio_only",
    "ao": "audio_only",
}


class StreamRendition(BaseModel):
    quality: Literal["source", "fhd", "hd", "sd", "audio_only"]
    protocol: Literal["flv", "hls"]
    url: str
    # HTTP headers ffmpeg/ffprobe must send to fetch this URL. TikTok's signed
    # CDN URLs stall/403 without a browser User-Agent + Referer (+ cookie).
    headers: dict[str, str] | None = None
    expires_at: datetime | None = None  # signed-URL expiry, when known

    @field_validator("quality", mode="before")
    @classmethod
    def _normalize_quality(cls, v: object) -> str:
        raw = str(v or "source").strip().lower()
        return _QUALITY_ALIASES.get(raw, "sd")

    @field_validator("protocol", mode="before")
    @classmethod
    def _normalize_protocol(cls, v: object) -> str:
        raw = str(v or "flv").strip().lower()
        return "hls" if raw == "hls" else "flv"


@runtime_checkable
class PlatformAdapter(Protocol):
    platform_code: str

    async def resolve_target(self, username: str) -> ResolvedTarget: ...
    async def check_live(self, target: ResolvedTarget) -> LiveStatus: ...
    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]: ...
    async def bulk_check_live(self, targets: list[ResolvedTarget]) -> dict[str, LiveStatus]: ...


class BaseAdapter:
    """Convenience base providing a default `bulk_check_live` (bounded-concurrency
    gather over `check_live`). Concrete adapters override the three core methods
    and, optionally, `bulk_check_live` when a real batch endpoint exists.
    """

    platform_code: str = "base"

    async def resolve_target(self, username: str) -> ResolvedTarget:  # pragma: no cover
        raise NotImplementedError

    async def check_live(self, target: ResolvedTarget) -> LiveStatus:  # pragma: no cover
        raise NotImplementedError

    async def check_live_fast(self, target: ResolvedTarget) -> LiveStatus:
        """Cheaper, best-effort live check for typeahead search results.

        The default is simply the full check; adapters whose full check is
        expensive (multi-request scraping chains) override this with a
        JSON-only variant. Used only to reorder/dress search suggestions —
        never for recording decisions — so inconclusive answers may report
        ``is_live=False``.
        """
        return await self.check_live(target)

    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]:  # pragma: no cover
        raise NotImplementedError

    async def search_profiles(self, query: str, limit: int = 8) -> list[ProfileSuggestion]:
        """Typeahead search for accounts on this platform.

        Optional capability: an adapter that cannot search returns an empty list
        rather than raising, so the Add-a-target form degrades to plain manual
        entry instead of showing an error the user cannot act on.
        """
        return []

    async def get_profile(self, username: str) -> ProfileSuggestion | None:
        """Resolve one exact handle to a profile suggestion (with avatar and display_name)."""
        return None

    async def bulk_check_live(
        self, targets: list[ResolvedTarget], max_concurrency: int = 20
    ) -> dict[str, LiveStatus]:
        sem = asyncio.Semaphore(max_concurrency)

        async def _one(target: ResolvedTarget) -> tuple[str, LiveStatus]:
            async with sem:
                return target.external_username, await self.check_live(target)

        pairs = await asyncio.gather(*(_one(t) for t in targets))
        return dict(pairs)

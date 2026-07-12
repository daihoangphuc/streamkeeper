"""The platform-adapter contract -- the extensibility mechanism (spec section 5).

Every platform-specific behavior (resolving a username, checking live status,
getting a playable stream URL) goes behind this interface. Nothing outside
`packages/adapters/<platform>/` should ever know a specific platform exists.
"""
from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Literal, Protocol, runtime_checkable

from pydantic import BaseModel


class AdapterError(Exception):
    """Generic, retryable adapter failure (network, transient WAF, etc.)."""


class TargetNotFoundError(AdapterError):
    """The username does not exist / cannot be resolved."""


class TargetUnavailableError(AdapterError):
    """Target exists but is banned / private / blocked."""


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


class StreamRendition(BaseModel):
    quality: Literal["source", "fhd", "hd", "sd", "audio_only"]
    protocol: Literal["flv", "hls"]
    url: str
    # HTTP headers ffmpeg/ffprobe must send to fetch this URL. TikTok's signed
    # CDN URLs stall/403 without a browser User-Agent + Referer (+ cookie).
    headers: dict[str, str] | None = None
    expires_at: datetime | None = None  # signed-URL expiry, when known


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

    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]:  # pragma: no cover
        raise NotImplementedError

    async def bulk_check_live(
        self, targets: list[ResolvedTarget], max_concurrency: int = 20
    ) -> dict[str, LiveStatus]:
        sem = asyncio.Semaphore(max_concurrency)

        async def _one(target: ResolvedTarget) -> tuple[str, LiveStatus]:
            async with sem:
                return target.external_username, await self.check_live(target)

        pairs = await asyncio.gather(*(_one(t) for t in targets))
        return dict(pairs)

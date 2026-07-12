"""A trivial second platform used to prove adapter isolation (see ADAPTER_GUIDE.md).

No network required. Any username ending in `_live` is treated as live and served
a public test HLS stream, which lets the whole record->finalize->store pipeline be
exercised end-to-end in local/dev without touching a real platform.
"""
from __future__ import annotations

from packages.adapters.base import (
    BaseAdapter,
    LiveStatus,
    ResolvedTarget,
    StreamRendition,
)

_TEST_HLS = "https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8"


class DummyAdapter(BaseAdapter):
    platform_code = "dummy"

    async def resolve_target(self, username: str) -> ResolvedTarget:
        u = username.lstrip("@")
        return ResolvedTarget(
            platform_code=self.platform_code,
            external_username=u,
            external_user_id=f"dummy-{u}",
            room_id=f"room-{u}",
        )

    async def check_live(self, target: ResolvedTarget) -> LiveStatus:
        live = target.external_username.endswith("_live")
        return LiveStatus(
            is_live=live,
            room_id=target.room_id,
            title="Dummy live" if live else None,
            viewer_count=42 if live else None,
        )

    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        return [StreamRendition(quality="source", protocol="hls", url=_TEST_HLS)]

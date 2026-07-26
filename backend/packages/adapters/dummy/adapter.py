"""A trivial second platform used to prove adapter isolation (see ADAPTER_GUIDE.md).

No network required. Any username ending in `_live` is treated as live and served
a public test HLS stream, which lets the whole record->finalize->store pipeline be
exercised end-to-end in local/dev without touching a real platform.
"""
from __future__ import annotations

from packages.adapters.base import (
    BaseAdapter,
    LiveStatus,
    ProfileSuggestion,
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

    async def search_profiles(self, query: str, limit: int = 8) -> list[ProfileSuggestion]:
        """Deterministic, network-free suggestions so the typeahead UI (and its
        tests) can be exercised end-to-end without touching a real platform.

        The `_live` variant is reported as live by `check_live`, which is what
        the API layer uses to confirm the live ring.
        """
        q = (query or "").strip().lstrip("@")
        if len(q) < 2:
            return []
        handles = [f"{q}_live", q, f"{q}_official"]
        return [
            ProfileSuggestion(
                platform_code=self.platform_code,
                username=handle,
                display_name=handle.replace("_", " ").title(),
                avatar_url=None,
                follower_count=1000 * (index + 1),
                is_live=False,
                room_id=f"room-{handle}",
                profile_url=f"https://example.invalid/@{handle}",
            )
            for index, handle in enumerate(handles[:limit])
        ]

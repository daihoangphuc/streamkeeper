"""Shared stream resolution helper for edge worker claim and refresh endpoints."""
from __future__ import annotations

import asyncio
from typing import Any
from uuid import UUID

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.logging import get_logger
from packages.core.net import is_allowed_tiktok_stream_url
from packages.core.settings import get_settings
from packages.db.models import RecordingSession, Target

log = get_logger("api.nodes")

DEFAULT_STREAM_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Referer": "https://www.tiktok.com/",
}


_SENSITIVE_STREAM_HEADERS = frozenset(
    {"cookie", "authorization", "proxy-authorization", "x-api-key"}
)


def _sanitize_stream_headers(headers: dict[str, str] | None) -> dict[str, str]:
    if not headers:
        return dict(DEFAULT_STREAM_HEADERS)
    cleaned = {
        k: v
        for k, v in headers.items()
        if str(k).strip().lower() not in _SENSITIVE_STREAM_HEADERS
    }
    return cleaned or dict(DEFAULT_STREAM_HEADERS)


def renditions_to_candidates(renditions, *, platform_code: str = "tiktok") -> list[dict[str, Any]]:
    """Map adapter `StreamRendition` objects into edge worker candidate dicts.

    TikTok candidates must pass the CDN host allowlist so a poisoned
    upstream response cannot turn edge nodes into SSRF probes.
    """
    extra = getattr(get_settings(), "tiktok_stream_host_suffixes", "")
    out: list[dict[str, Any]] = []
    for r in renditions:
        if platform_code == "tiktok" and not is_allowed_tiktok_stream_url(
            r.url, extra_suffixes=extra
        ):
            log.warning("nodes.stream_candidate_blocked_host", quality=r.quality)
            continue
        out.append(
            {
                "quality": r.quality,
                "protocol": getattr(r, "protocol", "flv" if ".flv" in r.url else "hls"),
                "url": r.url,
                "headers": _sanitize_stream_headers(r.headers),
            }
        )
    return out


async def resolve_session_stream_candidates(
    db: AsyncSession | None,
    target: Target,
    session_id: UUID,
    room_id: str | None,
    *,
    include_live_check: bool = False,
    resolve_timeout: float = 7.0,
    fallback_timeout: float = 5.0,
    log_prefix: str = "claim_job",
) -> tuple[list[dict[str, Any]], str | None, bool | None]:
    """Resolve candidate stream URLs with fresh-room fallback and safe adapter cleanup.

    Reuses the shared discovery adapter registry when available. If it falls back
    to an ad-hoc `TikTokAdapter`, closes that temporary HTTP pool in `finally:` so
    edge worker polls never leak sockets.
    """
    from packages.adapters.base import ResolvedTarget

    platform_code = target.platform.code if target.platform else "tiktok"
    resolved = ResolvedTarget(
        platform_code=platform_code,
        external_username=target.external_username,
        external_user_id=getattr(target, "external_user_id", None),
        room_id=room_id,
    )

    adapter = None
    owns_adapter = False
    candidates: list[dict[str, Any]] = []
    updated_room_id = room_id
    is_live: bool | None = None

    try:
        if target.platform is not None:
            from apps.api.routers.discovery import get_adapter
            from packages.db.session import session_scope

            if db is not None:
                adapter = await get_adapter(db, target.platform)
            else:
                async with session_scope() as short_db:
                    adapter = await get_adapter(short_db, target.platform)
        if adapter is None:
            from packages.adapters.tiktok.adapter import TikTokAdapter

            adapter = TikTokAdapter()
            owns_adapter = True

        try:
            renditions = await asyncio.wait_for(
                adapter.get_stream_renditions(resolved), timeout=resolve_timeout
            )
            candidates = renditions_to_candidates(renditions, platform_code=platform_code)
        except Exception as exc:
            log.warning(f"{log_prefix}.renditions_resolve_failed", error=str(exc))

        if not candidates and target.external_username:
            try:
                fresh_resolved = ResolvedTarget(
                    platform_code=platform_code,
                    external_username=target.external_username,
                    room_id=None,
                )
                fresh_renditions = await asyncio.wait_for(
                    adapter.get_stream_renditions(fresh_resolved), timeout=fallback_timeout
                )
                candidates = renditions_to_candidates(fresh_renditions, platform_code=platform_code)
                if candidates and fresh_resolved.room_id:
                    updated_room_id = fresh_resolved.room_id
                    if db is not None:
                        await db.execute(
                            update(RecordingSession)
                            .where(RecordingSession.id == session_id)
                            .values(room_external_id=fresh_resolved.room_id)
                        )
                        await db.commit()
                    else:
                        from packages.db.session import session_scope

                        async with session_scope() as short_db:
                            await short_db.execute(
                                update(RecordingSession)
                                .where(RecordingSession.id == session_id)
                                .values(room_external_id=fresh_resolved.room_id)
                            )
                    log.info(
                        f"{log_prefix}.fresh_room_id_recovered",
                        session_id=str(session_id),
                        new_room=fresh_resolved.room_id,
                    )
            except Exception as fb_err:
                log.warning(f"{log_prefix}.fresh_renditions_fallback_failed", error=str(fb_err))

        if include_live_check:
            try:
                live_status = await asyncio.wait_for(adapter.check_live(resolved), timeout=10.0)
                is_live = bool(live_status.is_live)
            except Exception as exc:
                log.info(f"{log_prefix}.live_check_failed", session_id=str(session_id), err=str(exc))
    finally:
        if owns_adapter and adapter is not None:
            close_fn = getattr(adapter, "close", None)
            if callable(close_fn):
                try:
                    await close_fn()
                except Exception:  # noqa: BLE001
                    pass

    return candidates, updated_room_id, is_live

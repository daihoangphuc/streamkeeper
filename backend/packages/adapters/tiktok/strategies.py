"""Resolution/live-check strategies + a per-target circuit breaker."""
from __future__ import annotations

from packages.adapters.base import (
    LiveStatus,
    ResolvedTarget,
    StreamRendition,
    TargetNotFoundError,
)
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.parsers import (
    CircuitBreaker,
    _extract_room_id,
    _parse_live_status,
    _parse_renditions,
    parse_api_live_user_payload,
)
from packages.core.logging import get_logger
from packages.core.net import is_allowed_tiktok_stream_url

log = get_logger("tiktok.strategies")

_WEBCAST_ROOM_INFO = "https://webcast.tiktok.com/webcast/room/info/"
_API_LIVE_ROOM = "https://www.tiktok.com/api-live/user/room/"
_LIVE_PAGE = "https://www.tiktok.com/@{username}/live"

__all__ = [
    "BaseStrategy",
    "CircuitBreaker",
    "ManagedProviderStrategy",
    "WebScraperStrategy",
    "_extract_room_id",
    "_parse_live_status",
    "_parse_renditions",
]


class BaseStrategy:
    name = "base"

    def __init__(self, client: TikTokClient) -> None:
        self.client = client

    async def resolve(self, username: str) -> ResolvedTarget:
        raise NotImplementedError

    async def live_status(self, target: ResolvedTarget) -> LiveStatus:
        raise NotImplementedError

    async def renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        raise NotImplementedError


class WebScraperStrategy(BaseStrategy):
    """Primary, free path: the public web / app-live endpoints."""

    name = "web_scraper"

    async def _fetch_api_live_user_room(
        self, username: str, *, fast: bool
    ) -> tuple[str | None, str | None, str | None, str | None, bool]:
        u = username.lstrip("@")
        fetcher = self.client.get_json_once if fast else self.client.get_json
        payload = await fetcher(
            _API_LIVE_ROOM,
            params={"aid": "1988", "sourceType": "54", "uniqueId": u},
        )
        room_id, user_id, avatar_url, nickname, _fc, _ver, _uname, authoritative = (
            parse_api_live_user_payload(payload, u)
        )
        return room_id, user_id, avatar_url, nickname, authoritative

    async def _resolve_room_id(self, username: str) -> tuple[str | None, str | None]:
        u = username.lstrip("@")
        try:
            worker_data = await self.client.resolve_via_worker(u)
            if worker_data and worker_data.get("room_id"):
                return str(worker_data["room_id"]), None
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.worker_resolver_miss", username=u, err=str(exc))

        try:
            room_id, user_id, _avatar, _nick, authoritative = await self._fetch_api_live_user_room(
                u, fast=False
            )
            if room_id:
                return room_id, user_id
            if authoritative:
                return None, user_id
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.api_live_miss", username=u, err=str(exc))

        try:
            html = await self.client.get_text(_LIVE_PAGE.format(username=u))
            room_id = _extract_room_id(html)
            if room_id:
                return str(room_id), None
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.live_page_miss", username=u, err=str(exc))

        try:
            html = await self.client.get_text(f"https://www.tiktok.com/@{u}")
            room_id = _extract_room_id(html)
            if room_id:
                return str(room_id), None
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.profile_page_miss", username=u, err=str(exc))

        return None, None

    async def resolve(self, username: str) -> ResolvedTarget:
        u = username.lstrip("@")
        room_id, user_id = await self._resolve_room_id(u)
        if room_id is None:
            raise TargetNotFoundError(f"could not resolve room id for @{u}")
        return ResolvedTarget(
            platform_code="tiktok",
            external_username=u,
            external_user_id=user_id,
            room_id=room_id,
        )

    @staticmethod
    def _renditions_from_worker_data(
        worker_data: dict | None, stream_headers: dict[str, str]
    ) -> tuple[list[StreamRendition], bool]:
        """Extract StreamRenditions from Cloudflare Worker v2 (`stream_urls`) or v1 (`stream_url`)."""
        if not isinstance(worker_data, dict):
            return [], False
        out: list[StreamRendition] = []
        seen_urls: set[str] = set()
        has_rich_list = False
        raw_list = worker_data.get("stream_urls")
        if isinstance(raw_list, list):
            for entry in raw_list:
                if not isinstance(entry, dict):
                    continue
                u = str(entry.get("url") or "").strip()
                if not u or u in seen_urls:
                    continue
                seen_urls.add(u)
                proto = str(entry.get("protocol") or ("hls" if ".m3u8" in u else "flv")).lower()
                quality = str(entry.get("quality") or "source")
                out.append(
                    StreamRendition(
                        quality=quality,
                        protocol=proto,
                        url=u,
                        headers=stream_headers,
                    )
                )
            has_rich_list = bool(out)
        direct_url = str(worker_data.get("stream_url") or "").strip()
        if direct_url and direct_url not in seen_urls:
            seen_urls.add(direct_url)
            proto = "hls" if ".m3u8" in direct_url else "flv"
            out.append(
                StreamRendition(
                    quality="source",
                    protocol=proto,
                    url=direct_url,
                    headers=stream_headers,
                )
            )
        return out, has_rich_list

    async def live_status(self, target: ResolvedTarget) -> LiveStatus:
        existing_room_id = target.room_id
        worker_room_id: str | None = None
        worker_checked = False
        worker_room_verified = False
        worker_data: dict | None = None
        try:
            if existing_room_id:
                worker_data = await self.client.resolve_via_worker(
                    target.external_username, room_id=existing_room_id
                )
            else:
                worker_data = await self.client.resolve_via_worker(target.external_username)
            if worker_data and "is_live" in worker_data:
                worker_checked = True
                worker_room_verified = bool(worker_data.get("room_checked"))
                is_live = bool(worker_data.get("is_live"))
                room_id = (
                    str(worker_data.get("room_id"))
                    if worker_data.get("room_id")
                    else None
                )
                has_stream = bool(worker_data.get("stream_url")) or bool(
                    isinstance(worker_data.get("stream_urls"), list)
                    and worker_data.get("stream_urls")
                )
                if is_live and has_stream:
                    return LiveStatus(
                        is_live=True,
                        room_id=room_id or existing_room_id,
                        title=worker_data.get("title") or None,
                        display_name=worker_data.get("nickname") or None,
                        avatar_url=worker_data.get("avatar_url") or None,
                    )
                if room_id:
                    worker_room_id = room_id
        except Exception as exc:  # noqa: BLE001
            log.info(
                "live.worker_resolver_check_failed",
                username=target.external_username,
                err=str(exc),
            )

        check_room_id = worker_room_id or existing_room_id
        if check_room_id and not worker_room_verified:
            try:
                payload = await self.client.get_json(
                    _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": check_room_id}
                )
                status = _parse_live_status(payload, fallback_room_id=check_room_id)
                if status.is_live:
                    return status
            except Exception as exc:  # noqa: BLE001
                log.info("live.check_room_failed", room_id=check_room_id, err=str(exc))

        worker_avatar = worker_data.get("avatar_url") if worker_checked and worker_data else None
        worker_nickname = worker_data.get("nickname") if worker_checked and worker_data else None

        if worker_checked:
            return LiveStatus(is_live=False, avatar_url=worker_avatar, display_name=worker_nickname)

        fresh_room_id: str | None = None
        api_avatar: str | None = None
        api_nickname: str | None = None
        authoritative_offline = False
        try:
            fresh_room_id, _uid, api_avatar, api_nickname, authoritative = (
                await self._fetch_api_live_user_room(target.external_username, fast=False)
            )
            if authoritative and not fresh_room_id:
                authoritative_offline = True
        except Exception as exc:  # noqa: BLE001
            log.info("live.api_live_miss", username=target.external_username, err=str(exc))

        if authoritative_offline:
            return LiveStatus(
                is_live=False,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )

        if not fresh_room_id:
            try:
                html = await self.client.get_text(
                    _LIVE_PAGE.format(username=target.external_username)
                )
                fresh_room_id = _extract_room_id(html)
            except Exception as exc:  # noqa: BLE001
                log.info("live.live_page_miss", username=target.external_username, err=str(exc))

        if not fresh_room_id:
            log.info(
                "live.no_room_id",
                username=target.external_username,
                has_cookie=bool(self.client.settings.tiktok_cookie_session),
            )
            return LiveStatus(
                is_live=False,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )

        try:
            payload = await self.client.get_json(
                _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": fresh_room_id}
            )
            status = _parse_live_status(payload, fallback_room_id=fresh_room_id)
            update: dict[str, object] = {}
            if not status.avatar_url and api_avatar:
                update["avatar_url"] = api_avatar
            if not status.display_name and api_nickname:
                update["display_name"] = api_nickname
            if update:
                status = status.model_copy(update=update)
            return status
        except Exception as exc:  # noqa: BLE001
            log.info("live.check_fresh_room_failed", room_id=fresh_room_id, err=str(exc))
            return LiveStatus(
                is_live=True,
                room_id=fresh_room_id,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )

    async def live_status_fast(self, target: ResolvedTarget) -> LiveStatus:
        """JSON-only live confirmation for typeahead, one or two requests."""
        if target.external_username:
            try:
                worker_data = await self.client.resolve_via_worker(
                    target.external_username, timeout=2.5
                )
                if worker_data and worker_data.get("success"):
                    w_room_id = str(worker_data.get("room_id") or "").strip()
                    if w_room_id in ("0", "None", ""):
                        w_room_id = None
                    return LiveStatus(
                        is_live=bool(worker_data.get("is_live")),
                        room_id=w_room_id or target.room_id,
                        title=worker_data.get("title") or None,
                        avatar_url=worker_data.get("avatar_url"),
                        display_name=worker_data.get("nickname"),
                    )
            except Exception as exc:  # noqa: BLE001
                log.debug(
                    "live_fast.worker_resolver_failed",
                    username=target.external_username,
                    err=str(exc),
                )

        room_id = target.room_id
        api_avatar: str | None = None
        api_nickname: str | None = None
        if not room_id:
            try:
                room_id, _uid, api_avatar, api_nickname, _authoritative = (
                    await self._fetch_api_live_user_room(target.external_username, fast=True)
                )
            except Exception as exc:  # noqa: BLE001 - typeahead must never 500
                log.info(
                    "live_fast.api_live_miss",
                    username=target.external_username,
                    err=str(exc),
                )
                return LiveStatus(is_live=False)
            if not room_id:
                return LiveStatus(
                    is_live=False, avatar_url=api_avatar, display_name=api_nickname
                )
        try:
            payload = await self.client.get_json_once(
                _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": room_id}
            )
        except Exception as exc:  # noqa: BLE001
            log.info("live_fast.room_info_miss", room_id=room_id, err=str(exc))
            return LiveStatus(
                is_live=False,
                room_id=room_id,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )
        status = _parse_live_status(payload, fallback_room_id=room_id)
        update: dict[str, object] = {}
        if not status.avatar_url and api_avatar:
            update["avatar_url"] = api_avatar
        if not status.display_name and api_nickname:
            update["display_name"] = api_nickname
        if update:
            status = status.model_copy(update=update)
        return status

    async def _room_id_for(self, target: ResolvedTarget) -> str | None:
        if target.room_id:
            return target.room_id
        room_id, _ = await self._resolve_room_id(target.external_username)
        return room_id

    def _filter_renditions(
        self, renditions: list[StreamRendition], stream_headers: dict[str, str]
    ) -> list[StreamRendition]:
        """Drop upstream stream URLs outside the TikTok CDN allowlist.

        The resolver/TikTok response is untrusted input: without this, a
        poisoned response could point ffmpeg/ffprobe (with the TikTok
        Cookie header) at internal/metadata hosts. Cookie headers are only
        attached to allowlisted hosts, which is every survivor here.
        """
        extra = getattr(self.client.settings, "tiktok_stream_host_suffixes", "")
        kept: list[StreamRendition] = []
        for rendition in renditions:
            if is_allowed_tiktok_stream_url(rendition.url, extra_suffixes=extra):
                rendition.headers = dict(stream_headers)
                kept.append(rendition)
            else:
                log.warning("renditions.blocked_stream_host", quality=rendition.quality)
        return kept

    async def renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        stream_headers = self.client.stream_headers()
        worker_data: dict | None = None
        worker_renditions: list[StreamRendition] = []
        worker_has_rich_list = False

        try:
            if target.room_id:
                worker_data = await self.client.resolve_via_worker(
                    target.external_username, room_id=target.room_id
                )
            else:
                worker_data = await self.client.resolve_via_worker(target.external_username)
            worker_renditions, worker_has_rich_list = self._renditions_from_worker_data(
                worker_data, stream_headers
            )
            if worker_has_rich_list:
                # Edge Worker v2 already returned full multi-quality FLV/HLS renditions —
                # skip hitting webcast.tiktok.com directly from the VPS IP.
                if not target.room_id and worker_data and worker_data.get("room_id"):
                    target.room_id = str(worker_data["room_id"])
                filtered = self._filter_renditions(worker_renditions, stream_headers)
                if filtered:
                    return filtered
                # All worker URLs were off-allowlist: fall through to the
                # direct webcast path instead of trusting them.
        except Exception as exc:  # noqa: BLE001
            log.info(
                "renditions.worker_check_failed",
                username=target.external_username,
                err=str(exc),
            )

        room_id = target.room_id or (
            str(worker_data["room_id"])
            if isinstance(worker_data, dict) and worker_data.get("room_id")
            else None
        )
        if not room_id:
            room_id = await self._room_id_for(target)

        renditions: list[StreamRendition] = []
        payload: dict = {}

        if room_id:
            try:
                payload = await self.client.get_json(
                    _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": room_id}
                )
                renditions = _parse_renditions(payload)
                if not renditions:
                    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
                    stream = data.get("stream_url", {}) or {}
                    log.warning(
                        "renditions.empty",
                        room_id=room_id,
                        status=data.get("status"),
                        data_keys=sorted(data.keys())[:25],
                        stream_keys=sorted(stream.keys())[:25],
                        has_cookie=bool(self.client.settings.tiktok_cookie_session),
                        has_proxy=bool(self.client.settings.tiktok_proxy_pool_url),
                    )
            except Exception as exc:  # noqa: BLE001
                log.warning("renditions.webcast_fetch_failed", room_id=room_id, err=str(exc))

        seen_urls = {r.url for r in renditions}
        for wr in worker_renditions:
            if wr.url not in seen_urls:
                renditions.append(wr)
                seen_urls.add(wr.url)
        if not renditions:
            data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
            stream = data.get("stream_url", {}) or {}
            log.warning(
                "renditions.no_candidates",
                room_id=room_id,
                status=data.get("status") if payload else "no_room_id",
                data_keys=sorted(data.keys())[:25],
                stream_keys=sorted(stream.keys())[:25],
                has_cookie=bool(self.client.settings.tiktok_cookie_session),
                has_proxy=bool(self.client.settings.tiktok_proxy_pool_url),
            )
        return self._filter_renditions(renditions, stream_headers)


class ManagedProviderStrategy(BaseStrategy):
    """Optional paid fallback (e.g. Euler Stream). Enabled only when TIKTOK_MANAGED_API_PROVIDER is set."""

    name = "managed_provider"

    async def resolve(self, username: str) -> ResolvedTarget:
        return ResolvedTarget(platform_code="tiktok", external_username=username.lstrip("@"))

    async def live_status(self, target: ResolvedTarget) -> LiveStatus:
        raise NotImplementedError("Configure a managed provider integration")

    async def renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        raise NotImplementedError("Configure a managed provider integration")

"""Resolution/live-check strategies + a per-target circuit breaker.

Fallback chain (spec section 6.5), tried in order, first success wins:
  1. own scraper (web variant, primary, free)
  2. an alternate resolution strategy (mobile-API variant)
  3. an optional managed provider (e.g. Euler Stream) -- paid, config-driven,
     wired in as just another internal strategy so switching is a config change.

Real TikTok detection is a two-step dance, both isolated here:
  1. resolve the numeric ``room_id`` for a ``@username`` (the app-live JSON
     endpoint first, then a regex over the public ``/live`` page HTML), and
  2. query the webcast ``room/info`` endpoint by ``room_id`` -- ``status == 2``
     means the account is currently live -- and read the FLV/HLS pull URLs.

All strategies share the same TikTokClient and return the same typed models, so
nothing platform-specific leaks outside this package.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field

from packages.adapters.base import (
    LiveStatus,
    ProfileSuggestion,
    ResolvedTarget,
    StreamRendition,
    TargetNotFoundError,
)
from packages.adapters.tiktok.client import TikTokClient
from packages.core.logging import get_logger

log = get_logger("tiktok.strategies")

_WEBCAST_ROOM_INFO = "https://webcast.tiktok.com/webcast/room/info/"
_API_LIVE_ROOM = "https://www.tiktok.com/api-live/user/room/"
_LIVE_PAGE = "https://www.tiktok.com/@{username}/live"

# room id appears in a few shapes across the live page HTML / embedded JSON.
_ROOM_ID_PATTERNS = (
    re.compile(r'"roomId"\s*:\s*"(\d{6,})"'),
    re.compile(r'"roomId"\s*:\s*(\d{6,})'),
    re.compile(r'"room_id"\s*:\s*"(\d{6,})"'),
    re.compile(r'"room_id"\s*:\s*(\d{6,})'),
    re.compile(r'room_id=(\d{6,})'),
    re.compile(r'roomId=(\d{6,})'),
    re.compile(r'"liveRoomId"\s*:\s*"(\d{6,})"'),
    re.compile(r'"liveRoomId"\s*:\s*(\d{6,})'),
    re.compile(r'/live/(\d{15,})'),
    re.compile(r'live\.tiktok\.com/(\d{15,})'),
)

_QUALITY_MAP = {
    "FULL_HD1": "source",
    "ORIGIN": "source",
    "HD1": "fhd",
    "SD2": "hd",
    "SD1": "sd",
    "AUDIO": "audio_only",
}
_SDK_QUALITY_MAP = {
    "origin": "source",
    "uhd": "source",
    "hd": "fhd",
    "sd": "hd",
    "ld": "sd",
    "ao": "audio_only",
}


@dataclass
class CircuitBreaker:
    """Per-target breaker: after N consecutive failures, pause for a cooldown
    instead of hammering a blocked target."""

    threshold: int = 5
    cooldown_seconds: float = 120.0
    _failures: dict[str, int] = field(default_factory=dict)
    _open_until: dict[str, float] = field(default_factory=dict)

    def is_open(self, key: str) -> bool:
        return time.monotonic() < self._open_until.get(key, 0.0)

    def record_success(self, key: str) -> None:
        self._failures.pop(key, None)
        self._open_until.pop(key, None)

    def record_failure(self, key: str) -> None:
        n = self._failures.get(key, 0) + 1
        self._failures[key] = n
        if n >= self.threshold:
            self._open_until[key] = time.monotonic() + self.cooldown_seconds
            log.warning("circuit.open", key=key, failures=n)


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

    async def search(self, query: str, limit: int = 8) -> list[ProfileSuggestion]:
        raise NotImplementedError


def _extract_room_id(html: str) -> str | None:
    if not html:
        return None
    # 1. Regex patterns across HTML
    for pat in _ROOM_ID_PATTERNS:
        m = pat.search(html)
        if m and m.group(1) not in ("0", ""):
            return m.group(1)

    # 2. Extract from __UNIVERSAL_DATA_FOR_REHYDRATION__ script tag
    try:
        script_m = re.search(
            r'<script\s+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>',
            html,
            re.DOTALL,
        )
        if script_m:
            data = json.loads(script_m.group(1))
            scope = data.get("__DEFAULT_SCOPE__", {}) or {}
            user_detail = scope.get("webapp.user-detail", {}) or {}
            live_info = user_detail.get("liveRoom", {}) or user_detail.get("user", {}) or {}
            room_id = live_info.get("roomId") or live_info.get("room_id")
            if room_id and str(room_id) not in ("0", ""):
                return str(room_id)
            live_detail = scope.get("webapp.live-detail", {}) or {}
            live_room_info = live_detail.get("liveRoomInfo", {}) or {}
            room_id = live_room_info.get("roomId") or live_room_info.get("room_id")
            if room_id and str(room_id) not in ("0", ""):
                return str(room_id)
    except Exception:
        pass

    # 3. Extract from SIGI_STATE script tag
    try:
        sigi_m = re.search(r'<script\s+id="SIGI_STATE"[^>]*>(.*?)</script>', html, re.DOTALL)
        if sigi_m:
            data = json.loads(sigi_m.group(1))
            live_room = data.get("LiveRoom", {}) or {}
            live_info = live_room.get("liveRoomUserInfo", {}) or {}
            room_id = (live_info.get("user") or {}).get("roomId")
            if room_id and str(room_id) not in ("0", ""):
                return str(room_id)
    except Exception:
        pass

    return None


def _parse_live_status(payload: dict, fallback_room_id: str | None = None) -> LiveStatus:
    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
    # TikTok webcast: status == 2 means live, 4 means the room has ended.
    status_code = data.get("status")
    is_live = status_code == 2
    owner = data.get("owner", {}) or {}
    room_id = str(data.get("id")) if data.get("id") else fallback_room_id

    avatar_url = None
    avatar_thumb = owner.get("avatar_thumb", {}) or {}
    if isinstance(avatar_thumb, dict) and avatar_thumb.get("url_list"):
        avatar_url = avatar_thumb["url_list"][0]
    elif isinstance(owner.get("avatar_medium"), dict) and owner["avatar_medium"].get("url_list"):
        avatar_url = owner["avatar_medium"]["url_list"][0]

    return LiveStatus(
        is_live=is_live,
        room_id=room_id,
        title=data.get("title") or None,
        viewer_count=data.get("user_count") or (owner.get("follow_info", {}) or {}).get("follower_count"),
        display_name=owner.get("nickname") or None,
        avatar_url=avatar_url,
    )


def _add(renditions: list[StreamRendition], quality: str, protocol: str, url: object) -> None:
    if isinstance(url, str) and url:
        renditions.append(StreamRendition(quality=quality, protocol=protocol, url=url))


def _parse_renditions(payload: dict) -> list[StreamRendition]:
    """The room-info response embeds per-quality FLV/HLS URLs with short-lived
    signed query params (both a flat ``flv_pull_url`` map and a nested
    ``live_core_sdk_data`` blob). Never cache these beyond a short TTL.
    """
    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
    stream = data.get("stream_url", {}) or {}
    renditions: list[StreamRendition] = []

    # 1) Flat FLV map: {"FULL_HD1": "http...", "HD1": "...", ...}
    for key, url in (stream.get("flv_pull_url", {}) or {}).items():
        _add(renditions, _QUALITY_MAP.get(key, "sd"), "flv", url)

    # 2) Flat top-level HLS.
    _add(renditions, "source", "hls", stream.get("hls_pull_url"))

    # 3) Nested SDK pull data (JSON-encoded string) with per-quality main.flv/hls.
    sdk = (stream.get("live_core_sdk_data", {}) or {}).get("pull_data", {}) or {}
    raw = sdk.get("stream_data")
    if isinstance(raw, str) and raw.strip():
        try:
            blob = json.loads(raw).get("data", {}) or {}
        except (ValueError, TypeError):
            blob = {}
        for qkey, entry in blob.items():
            main = (entry or {}).get("main", {}) or {}
            quality = _SDK_QUALITY_MAP.get(qkey.lower(), "sd")
            _add(renditions, quality, "flv", main.get("flv"))
            _add(renditions, quality, "hls", main.get("hls"))

    # De-dupe by (quality, protocol), keeping first (highest-priority) seen.
    seen: set[tuple[str, str]] = set()
    unique: list[StreamRendition] = []
    for r in renditions:
        sig = (r.quality, r.protocol)
        if sig not in seen:
            seen.add(sig)
            unique.append(r)
    return unique


class WebScraperStrategy(BaseStrategy):
    """Primary, free path: the public web / app-live endpoints."""

    name = "web_scraper"

    async def _fetch_api_live_user_room(
        self, username: str, *, fast: bool
    ) -> tuple[str | None, str | None, str | None, str | None, bool]:
        """Query TikTok app-live JSON once (fast=True) or with retries (fast=False).

        Returns ``(room_id, user_id, avatar_url, nickname, authoritative_user_found)``.
        When ``authoritative_user_found`` is True and ``room_id`` is None, the creator
        is definitively offline, avoiding expensive HTML scrapes on 200+ targets.
        """
        u = username.lstrip("@")
        fetcher = self.client.get_json_once if fast else self.client.get_json
        payload = await fetcher(
            _API_LIVE_ROOM,
            params={"aid": "1988", "sourceType": "54", "uniqueId": u},
        )
        data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
        api_user = data.get("user")
        if not isinstance(api_user, dict):
            api_user = {}
        live_room = data.get("liveRoom")
        if not isinstance(live_room, dict):
            live_room = {}

        raw_room = api_user.get("roomId") or live_room.get("roomId")
        room_id = str(raw_room) if raw_room and str(raw_room) not in ("0", "") else None
        raw_uid = api_user.get("id") or api_user.get("uid")
        user_id = str(raw_uid) if raw_uid else None
        avatar_url = (
            api_user.get("avatarMedium")
            or api_user.get("avatarThumb")
            or api_user.get("avatarLarger")
            or None
        )
        nickname = api_user.get("nickname") or None
        authoritative = bool(
            api_user.get("uniqueId") or api_user.get("id") or api_user.get("secUid") or api_user.get("uid")
        )
        return room_id, user_id, avatar_url, nickname, authoritative

    async def _resolve_room_id(self, username: str) -> tuple[str | None, str | None]:
        """Return (room_id, external_user_id). Tries the Cloudflare Worker resolver
        first (if configured), then the JSON app-live endpoint, and falls back to
        scraping the public /live page HTML."""
        u = username.lstrip("@")
        # Attempt 0: Cloudflare Worker Edge Resolver (if configured)
        try:
            worker_data = await self.client.resolve_via_worker(u)
            if worker_data and worker_data.get("room_id"):
                return str(worker_data["room_id"]), None
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.worker_resolver_miss", username=u, err=str(exc))

        # Attempt 1: app-live user/room JSON endpoint.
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

        # Attempt 2: scrape the live page HTML.
        try:
            html = await self.client.get_text(_LIVE_PAGE.format(username=u))
            room_id = _extract_room_id(html)
            if room_id:
                return str(room_id), None
        except Exception as exc:  # noqa: BLE001
            log.info("resolve.live_page_miss", username=u, err=str(exc))

        # Attempt 3: scrape user profile page HTML.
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
            # Not resolvable right now usually just means "not currently live";
            # keep the target so the poller can retry, but signal upstream.
            raise TargetNotFoundError(f"could not resolve room id for @{u}")
        return ResolvedTarget(
            platform_code="tiktok",
            external_username=u,
            external_user_id=user_id,
            room_id=room_id,
        )

    async def live_status(self, target: ResolvedTarget) -> LiveStatus:
        existing_room_id = target.room_id

        # 0. Check Cloudflare Worker Edge Resolver first (if configured)
        #    Fast path (~200ms) to check live status and obtain fresh room_id
        worker_room_id: str | None = None
        worker_checked = False
        try:
            worker_data = await self.client.resolve_via_worker(target.external_username)
            if worker_data and "is_live" in worker_data:
                worker_checked = True
                is_live = bool(worker_data.get("is_live"))
                room_id = (
                    str(worker_data.get("room_id"))
                    if worker_data.get("room_id")
                    else None
                )
                stream_url = worker_data.get("stream_url")
                if is_live and stream_url:
                    # Worker confirms LIVE with playable stream URL -> trust immediately (fast path ~200ms)
                    return LiveStatus(
                        is_live=True,
                        room_id=room_id or existing_room_id,
                        title=worker_data.get("title") or None,
                        display_name=worker_data.get("nickname") or None,
                        avatar_url=worker_data.get("avatar_url") or None,
                    )
                # If worker has is_live=True but NO stream_url (e.g. stream ended or stale cache),
                # capture room_id and fall through to verify with official webcast room/info API
                if room_id:
                    worker_room_id = room_id
        except Exception as exc:  # noqa: BLE001
            log.info(
                "live.worker_resolver_check_failed",
                username=target.external_username,
                err=str(exc),
            )

        # 1. Check existing_room_id or worker_room_id via webcast room/info API (~200ms)
        #    This is the definitive source of truth for live status if a room_id exists.
        check_room_id = worker_room_id or existing_room_id
        if check_room_id:
            try:
                payload = await self.client.get_json(
                    _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": check_room_id}
                )
                status = _parse_live_status(payload, fallback_room_id=check_room_id)
                if status.is_live:
                    return status
            except Exception as exc:  # noqa: BLE001
                log.info("live.check_room_failed", room_id=check_room_id, err=str(exc))

        # IMPORTANT OPTIMIZATION: If Cloudflare Worker checked and returned is_live=False,
        # and we have no existing room_id to cross-verify with, trust the worker immediately.
        # Do NOT fall through to heavy multi-retry HTML scraping in this case.
        # However, if an existing_room_id was already checked via room/info (above) and still
        # returned not-live, the worker and room/info agree -> safely return offline.
        worker_avatar = worker_data.get("avatar_url") if worker_checked and worker_data else None
        worker_nickname = worker_data.get("nickname") if worker_checked and worker_data else None

        if worker_checked:
            # Either the worker is trusted outright (no prior room_id) or it agrees
            # with room/info checked above (existing room_id): both paths are offline
            # and skip the expensive fresh HTML scrape.
            return LiveStatus(is_live=False, avatar_url=worker_avatar, display_name=worker_nickname)

        # 2. Only if Worker was NOT available do we try JSON app-live fast-path first,
        #    falling back to HTML scraping only when the JSON endpoint failed/blocked.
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
            # JSON endpoint returned empty/WAF-blocked: fall back to HTML scrape.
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
            # If room_info fails due to WAF gating but we resolved a valid fresh room_id, mark live
            return LiveStatus(
                is_live=True,
                room_id=fresh_room_id,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )

    async def live_status_fast(self, target: ResolvedTarget) -> LiveStatus:
        """JSON-only live confirmation for typeahead, one or two requests.

        The full :meth:`live_status` walks a strategy chain that can scrape two
        heavy HTML pages (the /live page and the profile) and then repeats the
        whole walk through the alternate strategy -- per search result. For the
        search dropdown that is seconds of latency to decorate a list the user
        is about to replace by typing. Here: webcast room/info when a room id
        is already known, otherwise one app-live call to find it; anything
        inconclusive answers "not live" (the poller re-checks authoritatively
        once the target is actually added).
        """
        # 0. Ưu tiên Cloudflare Worker edge resolver (không bị TikTok 403 chặn trên GCP/VPS)
        if target.external_username:
            try:
                worker_data = await self.client.resolve_via_worker(target.external_username, timeout=2.5)
                if worker_data and worker_data.get("success"):
                    w_room_id = str(worker_data.get("room_id") or "").strip()
                    if w_room_id in ("0", "None", ""):
                        w_room_id = None
                    return LiveStatus(
                        is_live=bool(worker_data.get("is_live")),
                        room_id=w_room_id or target.room_id,
                        avatar_url=worker_data.get("avatar_url"),
                        display_name=worker_data.get("nickname"),
                    )
            except Exception as exc:  # noqa: BLE001
                log.debug("live_fast.worker_resolver_failed", username=target.external_username, err=str(exc))

        room_id = target.room_id
        # Avatar/display lay tu api-live user block: endpoint nay tra user info
        # ngay ca khi offline (profile HTML bi captcha, search API bi chan).
        # Truoc day 2 nhanh offline ben duoi vut bo het -> ket qua search
        # khong bao gio co avatar khi worker chua cau hinh.
        api_avatar: str | None = None
        api_nickname: str | None = None
        if not room_id:
            try:
                room_id, _uid, api_avatar, api_nickname, _authoritative = (
                    await self._fetch_api_live_user_room(target.external_username, fast=True)
                )
            except Exception as exc:  # noqa: BLE001 - typeahead must never 500
                log.info("live_fast.api_live_miss", username=target.external_username, err=str(exc))
                return LiveStatus(is_live=False)
            if not room_id:
                # No room at all: definitively offline, no second request needed.
                return LiveStatus(
                    is_live=False, avatar_url=api_avatar, display_name=api_nickname
                )
        try:
            payload = await self.client.get_json_once(
                _WEBCAST_ROOM_INFO, params={"aid": "1988", "room_id": room_id}
            )
        except Exception as exc:  # noqa: BLE001
            log.info("live_fast.room_info_miss", room_id=room_id, err=str(exc))
            # Unverifiable room id: report offline rather than gamble on a false
            # LIVE -- is_live here reorders search results, it never starts a recording.
            return LiveStatus(
                is_live=False,
                room_id=room_id,
                avatar_url=api_avatar,
                display_name=api_nickname,
            )
        status = _parse_live_status(payload, fallback_room_id=room_id)
        # room/info on an ended room returns an empty owner: keep the
        # avatar/nickname from api-live. model_copy preserves any fields
        # _parse_live_status may gain in the future (e.g. started_at).
        update: dict[str, object] = {}
        if not status.avatar_url and api_avatar:
            update["avatar_url"] = api_avatar
        if not status.display_name and api_nickname:
            update["display_name"] = api_nickname
        if update:
            status = status.model_copy(update=update)
        return status

    async def _room_id_for(self, target: ResolvedTarget) -> str | None:
        """Return the room_id to use for renditions: prefer cached, fall back to fresh resolve."""
        if target.room_id:
            return target.room_id
        room_id, _ = await self._resolve_room_id(target.external_username)
        return room_id

    async def renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        room_id = await self._room_id_for(target)

        renditions: list[StreamRendition] = []
        stream_headers = self.client.stream_headers()
        payload: dict = {}

        # 1. Query webcast room/info if room_id is available (authoritative source for FLV and HLS)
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

        # 2. Check if worker returned a direct stream URL (candidate or fallback)
        try:
            worker_data = await self.client.resolve_via_worker(target.external_username)
            if worker_data and worker_data.get("stream_url"):
                direct_url = str(worker_data["stream_url"]).strip()
                if direct_url and not any(r.url == direct_url for r in renditions):
                    protocol = "hls" if ".m3u8" in direct_url else "flv"
                    # If we have no renditions, put as primary; if we already have FLV, put worker as candidate
                    worker_rendition = StreamRendition(
                        quality="source",
                        protocol=protocol,
                        url=direct_url,
                        headers=stream_headers,
                    )
                    renditions.append(worker_rendition)
        except Exception as exc:  # noqa: BLE001
            log.info("renditions.worker_check_failed", username=target.external_username, err=str(exc))
        if not renditions:
            # Neither room/info nor the worker resolver returned any playable URL.
            # Log the last payload shape so we can distinguish IP/cookie gating
            # from a parser miss (payload is always a dict, guaranteed by init above).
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
        # Refresh headers once at the end so every returned rendition (including
        # the worker candidate appended above) shares the same final header map.
        for rendition in renditions:
            rendition.headers = stream_headers
        return renditions


class MobileApiStrategy(WebScraperStrategy):
    """Alternate resolution strategy (mobile-API variant). Shares parsing; a real
    implementation would target the app API host/params."""

    name = "mobile_api"


class ManagedProviderStrategy(BaseStrategy):
    """Optional paid fallback (e.g. Euler Stream): signature solving, CAPTCHA
    handling, bulk live-check. Enabled only when TIKTOK_MANAGED_API_PROVIDER is
    set -- switching to it is a config change, not a rewrite."""

    name = "managed_provider"

    async def resolve(self, username: str) -> ResolvedTarget:
        return ResolvedTarget(platform_code="tiktok", external_username=username.lstrip("@"))

    async def live_status(self, target: ResolvedTarget) -> LiveStatus:
        # Placeholder: call the managed provider's REST API with the API key.
        raise NotImplementedError("Configure a managed provider integration")

    async def renditions(self, target: ResolvedTarget) -> list[StreamRendition]:
        raise NotImplementedError("Configure a managed provider integration")

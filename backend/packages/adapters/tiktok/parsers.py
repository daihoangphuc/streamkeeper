"""Shared pure-Python TikTok HTML/JSON parsers & per-target circuit breaker.

Kept free of `packages.db` and `get_settings()` imports so standalone workers
(including `apps.edge_worker`) can reuse rendition/room-id parsing cleanly.
"""
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field

from packages.adapters.base import LiveStatus, ProfileSuggestion, StreamRendition
from packages.core.logging import get_logger

log = get_logger("tiktok.parsers")

_PROFILE_PAGE = "https://www.tiktok.com/@{username}"

# A TikTok handle: letters, digits, underscore and dot, 2-24 chars.
USERNAME_RE = re.compile(r"^[A-Za-z0-9._]{2,24}$")

UNIVERSAL_DATA_RE = re.compile(
    r'<script\s+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>',
    re.DOTALL,
)
SIGI_STATE_RE = re.compile(
    r'<script\s+id="SIGI_STATE"[^>]*>(.*?)</script>',
    re.DOTALL,
)

# room id appears in a few shapes across the live page HTML / embedded JSON.
_ROOM_ID_PATTERNS = (
    re.compile(r'"roomId"\s*:\s*"(\d{6,})"'),
    re.compile(r'"roomId"\s*:\s*(\d{6,})'),
    re.compile(r'"room_id"\s*:\s*"(\d{6,})"'),
    re.compile(r'"room_id"\s*:\s*(\d{6,})'),
    re.compile(r"room_id=(\d{6,})"),
    re.compile(r"roomId=(\d{6,})"),
    re.compile(r'"liveRoomId"\s*:\s*"(\d{6,})"'),
    re.compile(r'"liveRoomId"\s*:\s*(\d{6,})'),
    re.compile(r"/live/(\d{15,})"),
    re.compile(r"live\.tiktok\.com/(\d{15,})"),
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
    max_entries: int = 512
    _failures: dict[str, int] = field(default_factory=dict)
    _open_until: dict[str, float] = field(default_factory=dict)

    def _prune_expired(self, now: float) -> None:
        if len(self._open_until) <= self.max_entries and len(self._failures) <= self.max_entries:
            return
        expired = [k for k, until in self._open_until.items() if now >= until]
        for k in expired:
            self._open_until.pop(k, None)
            self._failures.pop(k, None)
        while len(self._failures) > self.max_entries:
            oldest = next(iter(self._failures))
            self._failures.pop(oldest, None)
            self._open_until.pop(oldest, None)

    def is_open(self, key: str) -> bool:
        now = time.monotonic()
        until = self._open_until.get(key, 0.0)
        if until and now >= until:
            self._open_until.pop(key, None)
            self._failures.pop(key, None)
            return False
        return now < until

    def record_success(self, key: str) -> None:
        self._failures.pop(key, None)
        self._open_until.pop(key, None)

    def record_failure(self, key: str) -> None:
        now = time.monotonic()
        self._prune_expired(now)
        n = self._failures.get(key, 0) + 1
        self._failures[key] = n
        if n >= self.threshold:
            self._open_until[key] = now + self.cooldown_seconds
            log.warning("circuit.open", key=key, failures=n)


def normalize_query(raw: str) -> str:
    """Accept anything a human pastes into the box and return a bare handle."""
    q = (raw or "").strip()
    if not q:
        return ""
    if "tiktok.com" in q.lower():
        match = re.search(r"@([A-Za-z0-9._]{2,24})", q)
        if match:
            return match.group(1)
    q = q.split("?")[0].strip().lstrip("@")
    return q.strip("/ ").strip()


def looks_like_username(query: str) -> bool:
    return bool(USERNAME_RE.match(query or ""))


def first_url(node: object) -> str | None:
    """TikTok returns avatars as {"url_list": [...]} or as a plain string."""
    if isinstance(node, str):
        return node or None
    if isinstance(node, dict):
        urls = node.get("url_list") or node.get("urlList") or []
        for url in urls:
            if isinstance(url, str) and url:
                return url
    return None


def as_int(value: object) -> int | None:
    try:
        if value is None or isinstance(value, bool):
            return None
        return int(value)
    except (TypeError, ValueError):
        return None


def room_id_of(value: object) -> str | None:
    room_id = str(value or "").strip()
    return room_id if room_id and room_id not in ("0", "None") else None


def make_suggestion(
    username: str,
    display_name: str | None = None,
    avatar_url: str | None = None,
    follower_count: int | None = None,
    room_id: str | None = None,
    verified: bool = False,
) -> ProfileSuggestion:
    return ProfileSuggestion(
        platform_code="tiktok",
        username=username,
        display_name=display_name or None,
        avatar_url=avatar_url,
        follower_count=follower_count,
        is_live=False,
        room_id=room_id,
        profile_url=_PROFILE_PAGE.format(username=username),
        verified=verified,
    )


def _extract_embedded_json(html: str, pattern: re.Pattern[str]) -> dict | None:
    match = pattern.search(html or "")
    if not match:
        return None
    try:
        blob = json.loads(match.group(1))
        return blob if isinstance(blob, dict) else None
    except (ValueError, TypeError):
        return None


def _extract_room_id(html: str) -> str | None:
    if not html:
        return None
    for pat in _ROOM_ID_PATTERNS:
        m = pat.search(html)
        if m and m.group(1) not in ("0", ""):
            return m.group(1)

    data = _extract_embedded_json(html, UNIVERSAL_DATA_RE)
    if data:
        scope = data.get("__DEFAULT_SCOPE__", {}) or {}
        user_detail = scope.get("webapp.user-detail", {}) or {}
        live_info = user_detail.get("liveRoom", {}) or user_detail.get("user", {}) or {}
        room_id = room_id_of(live_info.get("roomId") or live_info.get("room_id"))
        if room_id:
            return room_id
        live_detail = scope.get("webapp.live-detail", {}) or {}
        live_room_info = live_detail.get("liveRoomInfo", {}) or {}
        room_id = room_id_of(live_room_info.get("roomId") or live_room_info.get("room_id"))
        if room_id:
            return room_id

    sigi = _extract_embedded_json(html, SIGI_STATE_RE)
    if sigi:
        live_room = sigi.get("LiveRoom", {}) or {}
        live_info = live_room.get("liveRoomUserInfo", {}) or {}
        room_id = room_id_of((live_info.get("user") or {}).get("roomId"))
        if room_id:
            return room_id

    return None


def _parse_live_status(payload: dict, fallback_room_id: str | None = None) -> LiveStatus:
    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
    status_code = data.get("status")
    is_live = status_code == 2
    owner = data.get("owner", {}) or {}
    room_id = str(data.get("id")) if data.get("id") else fallback_room_id

    avatar_url = first_url(owner.get("avatar_thumb")) or first_url(owner.get("avatar_medium"))

    return LiveStatus(
        is_live=is_live,
        room_id=room_id,
        title=data.get("title") or None,
        viewer_count=data.get("user_count")
        or (owner.get("follow_info", {}) or {}).get("follower_count"),
        display_name=owner.get("nickname") or None,
        avatar_url=avatar_url,
    )


def _add_rendition(
    renditions: list[StreamRendition], quality: str, protocol: str, url: object
) -> None:
    if isinstance(url, str) and url:
        renditions.append(StreamRendition(quality=quality, protocol=protocol, url=url))


def _parse_renditions(payload: dict) -> list[StreamRendition]:
    """Parse FLV and HLS stream renditions from webcast room/info JSON."""
    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
    stream = data.get("stream_url", {}) or {}
    renditions: list[StreamRendition] = []

    for key, url in (stream.get("flv_pull_url", {}) or {}).items():
        _add_rendition(renditions, _QUALITY_MAP.get(key, "sd"), "flv", url)

    _add_rendition(renditions, "source", "hls", stream.get("hls_pull_url"))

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
            _add_rendition(renditions, quality, "flv", main.get("flv"))
            _add_rendition(renditions, quality, "hls", main.get("hls"))

    seen: set[tuple[str, str]] = set()
    unique: list[StreamRendition] = []
    for r in renditions:
        sig = (r.quality, r.protocol)
        if sig not in seen:
            seen.add(sig)
            unique.append(r)
    return unique


def parse_api_live_user_payload(
    payload: dict, fallback_username: str = ""
) -> tuple[str | None, str | None, str | None, str | None, int | None, bool, str, bool]:
    """Extract `(room_id, user_id, avatar_url, nickname, follower_count, verified, username, authoritative)`."""
    data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
    api_user = data.get("user")
    if not isinstance(api_user, dict):
        api_user = {}
    live_room = data.get("liveRoom")
    if not isinstance(live_room, dict):
        live_room = {}

    room_id = room_id_of(api_user.get("roomId") or live_room.get("roomId"))
    raw_uid = api_user.get("id") or api_user.get("uid")
    user_id = str(raw_uid) if raw_uid else None
    avatar_url = (
        api_user.get("avatarMedium")
        or api_user.get("avatarThumb")
        or api_user.get("avatarLarger")
        or None
    )
    nickname = api_user.get("nickname") or None
    follower_count = as_int((data.get("stats") or {}).get("followerCount"))
    verified = bool(api_user.get("verified"))
    username = str(api_user.get("uniqueId") or api_user.get("unique_id") or fallback_username)
    authoritative = bool(
        api_user.get("uniqueId")
        or api_user.get("id")
        or api_user.get("secUid")
        or api_user.get("uid")
    )
    return room_id, user_id, avatar_url, nickname, follower_count, verified, username, authoritative


def _build_from_user_stats(user: dict, stats: dict) -> ProfileSuggestion | None:
    username = str(user.get("uniqueId") or user.get("unique_id") or "").strip()
    if not username:
        return None
    return make_suggestion(
        username=username,
        display_name=user.get("nickname"),
        avatar_url=(
            user.get("avatarMedium")
            or user.get("avatarThumb")
            or user.get("avatarLarger")
        ),
        follower_count=as_int((stats or {}).get("followerCount")),
        room_id=room_id_of(user.get("roomId") or user.get("room_id")),
        verified=bool(user.get("verified")),
    )


def _user_from_universal(blob: dict) -> ProfileSuggestion | None:
    scope = (blob or {}).get("__DEFAULT_SCOPE__") or {}
    detail = scope.get("webapp.user-detail") or {}
    info = detail.get("userInfo") or {}
    return _build_from_user_stats(info.get("user") or {}, info.get("stats") or {})


def _user_from_sigi(blob: dict) -> ProfileSuggestion | None:
    module = (blob or {}).get("UserModule") or {}
    users = module.get("users") or {}
    stats = module.get("stats") or {}
    for username, user in users.items():
        built = _build_from_user_stats(user or {}, stats.get(username) or {})
        if built is not None:
            return built
    return None


def _parse_profile_html(html: str) -> ProfileSuggestion | None:
    """Pull the user block out of the profile page's embedded JSON."""
    for pattern, extractor in (
        (UNIVERSAL_DATA_RE, _user_from_universal),
        (SIGI_STATE_RE, _user_from_sigi),
    ):
        blob = _extract_embedded_json(html, pattern)
        if blob is None:
            continue
        found = extractor(blob)
        if found is not None:
            return found
    return None


def _collect_user_nodes(node: object, out: list[dict]) -> None:
    if isinstance(node, dict):
        if isinstance(node.get("user"), dict):
            out.append(node)
        for value in node.values():
            _collect_user_nodes(value, out)
    elif isinstance(node, list):
        for value in node:
            _collect_user_nodes(value, out)


def _parse_search_html(html: str, limit: int) -> list[ProfileSuggestion]:
    """Pull user results out of the embedded JSON on /search/user?q=..."""
    out: list[ProfileSuggestion] = []
    for pattern in (UNIVERSAL_DATA_RE, SIGI_STATE_RE):
        blob = _extract_embedded_json(html, pattern)
        if blob is None:
            continue
        nodes: list[dict] = []
        _collect_user_nodes(blob, nodes)
        for node in nodes:
            built = _build_from_user_stats(node.get("user") or {}, node.get("stats") or {})
            if built is not None:
                out.append(built)
            if len(out) >= limit:
                return out
    return out

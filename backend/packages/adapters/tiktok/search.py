"""TikTok profile search (typeahead for the "Add a target" form).

Why this file exists
--------------------
TikTok has no documented public search API. Everything below is best-effort and
ordered from "cheap and broad" to "narrow but reliable", because the failure mode
we must avoid is an empty dropdown for a username that clearly exists:

  0. the Cloudflare Worker edge resolver (exact handles, when configured) --
     sub-second, and run inside the same parallel batch as everything else;
  1. the web search endpoint (``/api/search/user/full/``) -- returns many
     matches, but is signature-gated and answers 403/empty for a lot of IPs;
  2. the profile page of the *exact* string typed -- one request, works without
     any signature, and is the path that always resolves a real @username;
  3. the general search preview suggestions and, as a last resort, the
     ``/search/user`` HTML page -- already used by the poller; it confirms a
     ``room_id`` (and therefore live status) without the webcast call.

All sources fire in ONE parallel batch with single-shot HTTP calls and a small
per-source breaker, so a blocked/dead source costs one round trip the first
three times and nothing afterwards.

Everything TikTok-shaped stays inside this package: callers only ever see the
platform-neutral ``ProfileSuggestion`` model, so adding YouTube/Twitch later is
a new adapter, not a change here or in the API/UI.
"""
from __future__ import annotations

import asyncio
import json
import re

from packages.adapters.base import ProfileSuggestion
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.strategies import CircuitBreaker
from packages.core.logging import get_logger

log = get_logger("tiktok.search")

_SEARCH_USER_API = "https://www.tiktok.com/api/search/user/full/"
_SEARCH_PREVIEW_API = "https://www.tiktok.com/api/search/general/preview/"
# Trang kết quả tìm kiếm dạng HTML — phục vụ trình duyệt ẩn danh, chứa cùng
# danh sách user trong JSON nhúng, nên là phương án dự phòng khi API JSON bị chặn.
_SEARCH_USER_PAGE = "https://www.tiktok.com/search/user"
_PROFILE_PAGE = "https://www.tiktok.com/@{username}"
_API_LIVE_ROOM = "https://www.tiktok.com/api-live/user/room/"

# A TikTok handle: letters, digits, underscore and dot, 2-24 chars.
_USERNAME_RE = re.compile(r"^[A-Za-z0-9._]{2,24}$")

_UNIVERSAL_DATA_RE = re.compile(
    r'<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>',
    re.DOTALL,
)
_SIGI_STATE_RE = re.compile(
    r'<script id="SIGI_STATE"[^>]*>(.*?)</script>',
    re.DOTALL,
)


def normalize_query(raw: str) -> str:
    """Accept anything a human pastes into the box and return a bare handle.

    Handles ``@name``, ``tiktok.com/@name``, ``.../@name/live`` and stray spaces,
    because users paste profile links far more often than they type handles.
    """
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
    return bool(_USERNAME_RE.match(query or ""))


def _first_url(node: object) -> str | None:
    """TikTok returns avatars as {"url_list": [...]} or as a plain string."""
    if isinstance(node, str):
        return node or None
    if isinstance(node, dict):
        urls = node.get("url_list") or node.get("urlList") or []
        for url in urls:
            if isinstance(url, str) and url:
                return url
    return None


def _as_int(value: object) -> int | None:
    try:
        if value is None or isinstance(value, bool):
            return None
        return int(value)
    except (TypeError, ValueError):
        return None


def _room_id_of(value: object) -> str | None:
    room_id = str(value or "").strip()
    return room_id if room_id and room_id not in ("0", "None") else None


def _suggestion(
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
        # A non-zero room_id is a strong hint, not proof: TikTok keeps the last
        # room id on the profile after the stream ends. The adapter confirms it.
        is_live=False,
        room_id=room_id,
        profile_url=_PROFILE_PAGE.format(username=username),
        verified=verified,
    )


def _parse_search_payload(payload: dict, limit: int) -> list[ProfileSuggestion]:
    out: list[ProfileSuggestion] = []
    if not isinstance(payload, dict):
        return out
    for entry in (payload.get("user_list") or [])[: limit * 2]:
        info = (entry or {}).get("user_info") or {}
        username = str(info.get("unique_id") or info.get("uniqueId") or "").strip()
        if not username:
            continue
        out.append(
            _suggestion(
                username=username,
                display_name=info.get("nickname"),
                avatar_url=_first_url(info.get("avatar_thumb") or info.get("avatarThumb")),
                follower_count=_as_int(info.get("follower_count") or info.get("followerCount")),
                room_id=_room_id_of(info.get("room_id") or info.get("roomId")),
                verified=bool(info.get("custom_verify") or info.get("enterprise_verify_reason")),
            )
        )
        if len(out) >= limit:
            break
    return out


def _parse_profile_html(html: str) -> ProfileSuggestion | None:
    """Pull the user block out of the profile page's embedded JSON.

    Two script shapes exist in the wild (the current
    ``__UNIVERSAL_DATA_FOR_REHYDRATION__`` and the older ``SIGI_STATE``); both
    are tried before giving up so a TikTok front-end rollout does not silently
    break the dropdown.
    """
    for pattern, extractor in (
        (_UNIVERSAL_DATA_RE, _user_from_universal),
        (_SIGI_STATE_RE, _user_from_sigi),
    ):
        match = pattern.search(html or "")
        if not match:
            continue
        try:
            blob = json.loads(match.group(1))
        except (ValueError, TypeError):
            continue
        found = extractor(blob)
        if found is not None:
            return found
    return None


def _build_from_user_stats(user: dict, stats: dict) -> ProfileSuggestion | None:
    username = str(user.get("uniqueId") or user.get("unique_id") or "").strip()
    if not username:
        return None
    return _suggestion(
        username=username,
        display_name=user.get("nickname"),
        avatar_url=(
            user.get("avatarMedium")
            or user.get("avatarThumb")
            or user.get("avatarLarger")
        ),
        follower_count=_as_int((stats or {}).get("followerCount")),
        room_id=_room_id_of(user.get("roomId") or user.get("room_id")),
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


def _collect_user_nodes(node: object, out: list[dict]) -> None:
    """Collect every dict holding a {"user": {...}} pair anywhere in a JSON blob.

    The search page's embedded JSON moves between TikTok front-end rollouts, so
    we walk the whole tree instead of depending on one scope key.
    """
    if isinstance(node, dict):
        if isinstance(node.get("user"), dict):
            out.append(node)
        for value in node.values():
            _collect_user_nodes(value, out)
    elif isinstance(node, list):
        for value in node:
            _collect_user_nodes(value, out)


def _parse_search_html(html: str, limit: int) -> list[ProfileSuggestion]:
    """Pull user results out of the embedded JSON on /search/user?q=...

    Same __UNIVERSAL_DATA_FOR_REHYDRATION__ / SIGI_STATE blocks as the profile
    page; entries carry {user, stats} pairs shaped like the user-detail payload.
    """
    out: list[ProfileSuggestion] = []
    for pattern in (_UNIVERSAL_DATA_RE, _SIGI_STATE_RE):
        match = pattern.search(html or "")
        if not match:
            continue
        try:
            blob = json.loads(match.group(1))
        except (ValueError, TypeError):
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


class TikTokProfileSearch:
    """Search + exact-profile lookup over a shared :class:`TikTokClient`.

    Latency contract (typeahead is latency-bound): every source runs in one
    parallel batch with a per-source ``asyncio.wait_for`` cap and uses the
    client's single-shot methods — the retrying ``get_json``/``get_text`` would
    burn a whole source budget on 403 backoff with nothing to show. A source
    that keeps failing is parked by a small breaker (``_SOURCE_*`` below) so a
    blocked IP stops paying for it on every keystroke batch.
    """

    _SOURCE_BREAKER_THRESHOLD = 3
    _SOURCE_BREAKER_COOLDOWN_SECONDS = 90.0

    def __init__(self, client: TikTokClient) -> None:
        self.client = client
        self._breaker = CircuitBreaker(
            threshold=self._SOURCE_BREAKER_THRESHOLD,
            cooldown_seconds=self._SOURCE_BREAKER_COOLDOWN_SECONDS,
        )

    async def search(self, query: str, limit: int = 8) -> list[ProfileSuggestion]:
        handle = normalize_query(query)
        if not handle:
            return []

        is_exact_handle = looks_like_username(handle)
        # Per-source hit counts for one summary line at the end: an upstream
        # soft-block answers 200 with empty payloads, which logs nothing on its
        # own, so this is the only breadcrumb a total blackout leaves. "skipped"
        # counts sources parked by the breaker.
        counts = {"worker": 0, "api": 0, "profile": 0, "preview": 0, "page": 0, "skipped": 0}

        # One parallel batch: worker edge-resolver (exact handles, when
        # configured), broad search API, exact-profile lookup, preview
        # suggestions. Each branch caps itself and answers []/None on failure,
        # so the batch finishes at the speed of the healthiest source.
        async def _fetch_worker() -> ProfileSuggestion | None:
            if not is_exact_handle:
                return None
            try:
                worker_data = await self.client.resolve_via_worker(handle, timeout=2.5)
            except Exception as exc:  # noqa: BLE001
                log.info("search.worker_resolver_miss", query=handle, err=str(exc))
                return None
            if not (worker_data and worker_data.get("success")):
                return None
            sug = _suggestion(
                username=handle,
                display_name=worker_data.get("nickname") or handle,
                avatar_url=worker_data.get("avatar_url"),
                room_id=_room_id_of(worker_data.get("room_id")),
                follower_count=_as_int(
                    worker_data.get("follower_count") or worker_data.get("followerCount")
                ),
            )
            sug.is_live = bool(worker_data.get("is_live"))
            return sug

        async def _fetch_api() -> list[ProfileSuggestion]:
            if self._breaker.is_open("search_api"):
                counts["skipped"] += 1
                return []
            try:
                payload = await asyncio.wait_for(
                    self.client.get_json_once(
                        _SEARCH_USER_API,
                        params={
                            "aid": "1988",
                            "app_language": "en",
                            "device_platform": "web_pc",
                            "from_page": "search",
                            "keyword": handle,
                            "cursor": "0",
                            "count": str(max(limit, 10)),
                        },
                    ),
                    timeout=2.5,
                )
            except Exception as exc:  # noqa: BLE001
                self._breaker.record_failure("search_api")
                log.info("search.api_miss", query=handle, err=str(exc))
                return []
            items = _parse_search_payload(payload, limit)
            if items:
                self._breaker.record_success("search_api")
            return items

        async def _fetch_profile() -> ProfileSuggestion | None:
            if not is_exact_handle:
                return None
            try:
                return await asyncio.wait_for(self.profile(handle), timeout=2.5)
            except Exception:  # noqa: BLE001
                return None

        async def _fetch_preview() -> list[ProfileSuggestion]:
            if self._breaker.is_open("search_preview"):
                counts["skipped"] += 1
                return []
            try:
                data = await asyncio.wait_for(
                    self.client.get_json_once(
                        _SEARCH_PREVIEW_API,
                        params={"keyword": handle},
                        with_cookie=False,
                    ),
                    timeout=2.5,
                )
            except Exception as exc:  # noqa: BLE001
                self._breaker.record_failure("search_preview")
                log.info("search.preview_miss", query=handle, err=str(exc))
                return []
            items: list[ProfileSuggestion] = []
            seen_candidates: set[str] = set()
            for entry in (data.get("sug_list") or []):
                if len(items) >= limit:
                    break
                raw_content = (entry.get("content") or "").strip()
                if not raw_content:
                    continue
                # Tạo candidate username bỏ khoảng trắng và ký tự đặc biệt
                c1 = re.sub(r"[^A-Za-z0-9._]", "", raw_content.replace(" ", "")).lower()
                if looks_like_username(c1) and c1 not in seen_candidates:
                    seen_candidates.add(c1)
                    items.append(_suggestion(username=c1, display_name=raw_content))
                if len(items) >= limit:
                    break
                words = raw_content.split()
                if len(words) > 1:
                    c2 = re.sub(r"[^A-Za-z0-9._]", "", words[0]).lower()
                    if looks_like_username(c2) and c2 not in seen_candidates:
                        seen_candidates.add(c2)
                        items.append(_suggestion(username=c2, display_name=raw_content))
            if items:
                self._breaker.record_success("search_preview")
            return items

        worker_res, api_res, profile_res, preview_res = await asyncio.gather(
            _fetch_worker(), _fetch_api(), _fetch_profile(), _fetch_preview(),
            return_exceptions=True,
        )

        results: list[ProfileSuggestion] = []
        if isinstance(worker_res, ProfileSuggestion):
            results.append(worker_res)
            counts["worker"] = 1
        if isinstance(api_res, list) and api_res:
            results.extend(api_res)
            counts["api"] = len(api_res)
        if isinstance(profile_res, ProfileSuggestion) and profile_res:
            counts["profile"] = 1
            if results and results[0].username.lower() == profile_res.username.lower():
                if not results[0].avatar_url:
                    results[0].avatar_url = profile_res.avatar_url
                if not results[0].display_name or results[0].display_name == results[0].username:
                    results[0].display_name = profile_res.display_name
                if not results[0].follower_count:
                    results[0].follower_count = profile_res.follower_count
            else:
                results.insert(0, profile_res)
        if isinstance(preview_res, list) and preview_res:
            results.extend(preview_res)
            counts["preview"] = len(preview_res)

        # Fallback to the search HTML page only if we still have nothing (and
        # the page source itself is not parked by the breaker).
        if not results:
            if self._breaker.is_open("search_page"):
                counts["skipped"] += 1
            else:
                try:
                    html = await asyncio.wait_for(
                        self.client.get_text_once(_SEARCH_USER_PAGE, params={"q": handle}),
                        timeout=2.5,
                    )
                    page_items = _parse_search_html(html, limit)
                    if page_items:
                        self._breaker.record_success("search_page")
                    results.extend(page_items)
                    counts["page"] = len(page_items)
                except Exception as exc:  # noqa: BLE001 - best effort by design
                    self._breaker.record_failure("search_page")
                    log.info("search.page_miss", query=handle, err=str(exc))

        # De-dupe (case-insensitively) and cap.
        seen: set[str] = set()
        unique: list[ProfileSuggestion] = []
        for item in results:
            key = item.username.lower()
            if key in seen:
                continue
            seen.add(key)
            unique.append(item)
            if len(unique) >= limit:
                break

        # Always include the exact typed handle if it is a valid username pattern and not already included
        if is_exact_handle and handle.lower() not in seen:
            unique.insert(0, _suggestion(username=handle, display_name=handle))
            seen.add(handle.lower())

        log.info("search.summary", query=handle, total=len(unique), **counts)
        return unique[:limit]

    async def profile(self, username: str) -> ProfileSuggestion | None:
        """Resolve one exact handle to a suggestion, or None if it does not exist."""
        handle = normalize_query(username)
        if not handle:
            return None

        # 1. Cloudflare Worker edge resolver. Many deployments only resolve live
        #    status (is_live/room_id/stream_url) and return NO avatar/nickname.
        #    Only short-circuit when it actually carries an avatar — otherwise
        #    fall through to profile HTML / api-live so /discovery still gets a
        #    real avatar instead of an initial-letter placeholder.
        worker_sug: ProfileSuggestion | None = None
        try:
            worker_data = await self.client.resolve_via_worker(handle, timeout=3.0)
            if worker_data and worker_data.get("success"):
                worker_sug = _suggestion(
                    username=handle,
                    display_name=worker_data.get("nickname") or handle,
                    avatar_url=worker_data.get("avatar_url"),
                    room_id=_room_id_of(worker_data.get("room_id")),
                    follower_count=_as_int(
                        worker_data.get("follower_count") or worker_data.get("followerCount")
                    ),
                )
                worker_sug.is_live = bool(worker_data.get("is_live"))
                if worker_sug.avatar_url:
                    return worker_sug
        except Exception as exc:  # noqa: BLE001
            log.info("search.worker_profile_miss", username=handle, err=str(exc))

        suggestion: ProfileSuggestion | None = None
        if self._breaker.is_open("profile_page"):
            log.debug("search.profile_page_skipped", username=handle)
        else:
            try:
                html = await self.client.get_text_once(_PROFILE_PAGE.format(username=handle))
                suggestion = _parse_profile_html(html)
                if suggestion is not None:
                    self._breaker.record_success("profile_page")
            except Exception as exc:  # noqa: BLE001
                self._breaker.record_failure("profile_page")
                log.info("search.profile_miss", username=handle, err=str(exc))

        # Fall back to the app-live endpoint: it still gives us a nickname,
        # avatar and room id even when the profile HTML is behind a captcha.
        if suggestion is None:
            suggestion = await self._from_api_live(handle)

        # Live-only workers are still useful for live status. Keep their data
        # as the last resort and fill any fields the HTML/API path missed.
        if worker_sug is not None:
            if suggestion is None:
                suggestion = worker_sug
            else:
                if not suggestion.avatar_url and worker_sug.avatar_url:
                    suggestion.avatar_url = worker_sug.avatar_url
                if not suggestion.display_name and worker_sug.display_name:
                    suggestion.display_name = worker_sug.display_name
                if not suggestion.room_id and worker_sug.room_id:
                    suggestion.room_id = worker_sug.room_id
                if not suggestion.follower_count and worker_sug.follower_count:
                    suggestion.follower_count = worker_sug.follower_count
        return suggestion

    async def _from_api_live(self, handle: str) -> ProfileSuggestion | None:
        if self._breaker.is_open("api_live"):
            log.debug("search.api_live_skipped", username=handle)
            return None
        try:
            payload = await self.client.get_json_once(
                _API_LIVE_ROOM,
                params={"aid": "1988", "sourceType": "54", "uniqueId": handle},
            )
        except Exception as exc:  # noqa: BLE001
            self._breaker.record_failure("api_live")
            log.info("search.api_live_miss", username=handle, err=str(exc))
            return None
        data = (payload.get("data") or {}) if isinstance(payload, dict) else {}
        user = data.get("user") or {}
        if not user:
            return None
        self._breaker.record_success("api_live")
        return _suggestion(
            username=str(user.get("uniqueId") or handle),
            display_name=user.get("nickname"),
            avatar_url=(
                user.get("avatarMedium")
                or user.get("avatarThumb")
                or user.get("avatarLarger")
            ),
            follower_count=_as_int((data.get("stats") or {}).get("followerCount")),
            room_id=_room_id_of(user.get("roomId")),
            verified=bool(user.get("verified")),
        )

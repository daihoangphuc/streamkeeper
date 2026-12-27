"""TikTok profile search (typeahead for the "Add a target" form)."""
from __future__ import annotations

import asyncio
import re

from packages.adapters.base import ProfileSuggestion
from packages.adapters.tiktok.client import TikTokClient
from packages.adapters.tiktok.parsers import (
    CircuitBreaker,
    _parse_profile_html,
    _parse_search_html,
    as_int,
    first_url,
    looks_like_username,
    make_suggestion,
    normalize_query,
    parse_api_live_user_payload,
    room_id_of,
)
from packages.core.logging import get_logger

log = get_logger("tiktok.search")

_SEARCH_USER_API = "https://www.tiktok.com/api/search/user/full/"
_SEARCH_PREVIEW_API = "https://www.tiktok.com/api/search/general/preview/"
_SEARCH_USER_PAGE = "https://www.tiktok.com/search/user"
_PROFILE_PAGE = "https://www.tiktok.com/@{username}"
_API_LIVE_ROOM = "https://www.tiktok.com/api-live/user/room/"

__all__ = [
    "TikTokProfileSearch",
    "_parse_profile_html",
    "_parse_search_html",
    "looks_like_username",
    "normalize_query",
]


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
            make_suggestion(
                username=username,
                display_name=info.get("nickname"),
                avatar_url=first_url(info.get("avatar_thumb") or info.get("avatarThumb")),
                follower_count=as_int(info.get("follower_count") or info.get("followerCount")),
                room_id=room_id_of(info.get("room_id") or info.get("roomId")),
                verified=bool(info.get("custom_verify") or info.get("enterprise_verify_reason")),
            )
        )
        if len(out) >= limit:
            break
    return out


class TikTokProfileSearch:
    """Search + exact-profile lookup over a shared :class:`TikTokClient`."""

    _SOURCE_BREAKER_THRESHOLD = 2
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
        counts = {"worker": 0, "api": 0, "profile": 0, "preview": 0, "page": 0, "skipped": 0}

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
            sug = make_suggestion(
                username=handle,
                display_name=worker_data.get("nickname") or handle,
                avatar_url=worker_data.get("avatar_url"),
                room_id=room_id_of(worker_data.get("room_id")),
                follower_count=as_int(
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
            if not is_exact_handle or self.client._resolver_urls():
                return None
            try:
                return await asyncio.wait_for(self.profile(handle), timeout=2.0)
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
            for entry in data.get("sug_list") or []:
                if len(items) >= limit:
                    break
                raw_content = (entry.get("content") or "").strip()
                if not raw_content:
                    continue
                c1 = re.sub(r"[^A-Za-z0-9._]", "", raw_content.replace(" ", "")).lower()
                if looks_like_username(c1) and c1 not in seen_candidates:
                    seen_candidates.add(c1)
                    items.append(make_suggestion(username=c1, display_name=raw_content))
                if len(items) >= limit:
                    break
                words = raw_content.split()
                if len(words) > 1:
                    c2 = re.sub(r"[^A-Za-z0-9._]", "", words[0]).lower()
                    if looks_like_username(c2) and c2 not in seen_candidates:
                        seen_candidates.add(c2)
                        items.append(make_suggestion(username=c2, display_name=raw_content))
            if items:
                self._breaker.record_success("search_preview")
            return items

        # Early-exit: stop waiting for the slowest (often signature-gated/dead)
        # branch once a complete answer is in. Cancelling pending branches is
        # strictly LESS work than the old full gather -- no background tasks and
        # no added request-path concurrency (regression-safe by construction).
        _branch_tasks = {
            "worker": asyncio.create_task(_fetch_worker()),
            "api": asyncio.create_task(_fetch_api()),
            "profile": asyncio.create_task(_fetch_profile()),
            "preview": asyncio.create_task(_fetch_preview()),
        }
        _pending = set(_branch_tasks.values())
        _loop = asyncio.get_running_loop()
        _deadline = _loop.time() + 2.6

        def _branch_result(name):
            t = _branch_tasks[name]
            if t.done() and not t.cancelled():
                try:
                    return t.result()
                except Exception:  # noqa: BLE001
                    return None
            return None

        def _have_enough() -> bool:
            wr = _branch_result("worker")
            if (
                is_exact_handle
                and isinstance(wr, ProfileSuggestion)
                and wr.avatar_url
                and wr.follower_count is not None
            ):
                return True
            n = 0
            for _name in ("api", "preview"):
                r = _branch_result(_name)
                if isinstance(r, list):
                    n += len(r)
            return n >= limit

        while _pending and not _have_enough():
            _done, _pending = await asyncio.wait(
                _pending,
                timeout=max(0.0, _deadline - _loop.time()),
                return_when=asyncio.FIRST_COMPLETED,
            )
            if not _done:
                break
        if _pending:
            _done, _pending = await asyncio.wait(_pending, timeout=0.15)
            for _t in _pending:
                _t.cancel()
            await asyncio.gather(*_pending, return_exceptions=True)

        worker_res = _branch_result("worker")
        api_res = _branch_result("api")
        profile_res = _branch_result("profile")
        preview_res = _branch_result("preview")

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

        if is_exact_handle and handle.lower() not in seen:
            unique.insert(0, make_suggestion(username=handle, display_name=handle))
            seen.add(handle.lower())

        log.info("search.summary", query=handle, total=len(unique), **counts)
        return unique[:limit]

    async def profile(self, username: str) -> ProfileSuggestion | None:
        """Resolve one exact handle to a suggestion, or None if it does not exist."""
        handle = normalize_query(username)
        if not handle:
            return None

        worker_sug: ProfileSuggestion | None = None
        if self.client._resolver_urls():
            try:
                worker_data = await self.client.resolve_via_worker(handle, timeout=2.5)
                if worker_data and worker_data.get("success"):
                    worker_sug = make_suggestion(
                        username=handle,
                        display_name=worker_data.get("nickname") or handle,
                        avatar_url=worker_data.get("avatar_url"),
                        room_id=room_id_of(worker_data.get("room_id")),
                        follower_count=as_int(
                            worker_data.get("follower_count") or worker_data.get("followerCount")
                        ),
                    )
                    worker_sug.is_live = bool(worker_data.get("is_live"))
                    # A Worker live-only result can still be enriched from the
                    # profile page/API for avatar and display name.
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

        if suggestion is None:
            suggestion = await self._from_api_live(handle)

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
        room_id, _uid, avatar_url, nickname, follower_count, verified, uname, authoritative = (
            parse_api_live_user_payload(payload, handle)
        )
        if not authoritative and not avatar_url and not nickname:
            self._breaker.record_failure("api_live")
            return None
        self._breaker.record_success("api_live")
        return make_suggestion(
            username=uname,
            display_name=nickname,
            avatar_url=avatar_url,
            follower_count=follower_count,
            room_id=room_id,
            verified=verified,
        )

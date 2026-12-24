"""Platform discovery: typeahead search used by the "Add a target" form.

GET /api/v1/discovery/search?platform=tiktok&q=char

Design notes
------------
* **Platform-neutral.** The route only talks to ``PlatformAdapter.search_profiles``
  through the adapter registry, so a new platform is a new adapter -- no change
  here and none in the UI.
* **Adapters are optional-capability.** An adapter that cannot search returns an
  empty list, and the endpoint answers 200 with ``supported: false`` instead of an
  error, so the form silently degrades to manual entry.
* **Cheap under typing.** Each keystroke-batch would otherwise be an outbound
  request per user: the answer is cached for ``DISCOVERY_CACHE_TTL_SECONDS`` and
  identical concurrent queries share one in-flight task.
* **Never blocks the form.** Any adapter failure is logged and returned as an
  empty result set; the user can always just type the handle and submit.
"""
from __future__ import annotations

import asyncio
import importlib
import time

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import ensure_not_suspended, get_current_user, is_configured_super_admin
from apps.api.schemas import ProfileSearchOut, ProfileSuggestionOut
from packages.adapters.registry import AdapterRegistry
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import Platform, Target, User, UserTarget
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/discovery", tags=["discovery"])
log = get_logger("api.discovery")

# --- adapter registry (lazily built once per process) ----------------------
# The API is otherwise stateless, but adapters own an httpx pool, so building
# one per request would leak sockets on a 1-core box. Built on first use and
# closed from the app lifespan.
_registry: AdapterRegistry | None = None
_registry_lock = asyncio.Lock()


async def get_adapter(session: AsyncSession, platform_row: Platform):
    """Return the adapter instance for one platform, building it on first use.

    Deliberately per-platform instead of ``AdapterRegistry.from_rows`` over every
    row: the ``platforms`` table can legitimately contain rows this process cannot
    instantiate -- a legacy/placeholder ``adapter_class`` with no module path, a
    class that has since been renamed, or a platform whose optional dependency is
    not installed. Building the whole registry eagerly made one such row raise and
    take typeahead down for *every* platform, including the healthy ones.

    A row we cannot import is logged once and reported as "cannot search" (the
    endpoint then answers 200 with ``supported: false``), never as a 500.
    """
    global _registry
    async with _registry_lock:
        if _registry is None:
            _registry = AdapterRegistry()

        adapter = _registry.get(platform_row.code)
        if adapter is not None:
            return adapter

        dotted = (platform_row.adapter_class or "").strip()
        module_path, _, class_name = dotted.rpartition(".")
        if not module_path or not class_name:
            log.warning(
                "discovery.adapter_class_invalid",
                platform=platform_row.code,
                adapter_class=dotted,
            )
            return None

        try:
            module = importlib.import_module(module_path)
            adapter = getattr(module, class_name)()
        except Exception as exc:  # noqa: BLE001 - a bad row must not 500 the form
            log.warning(
                "discovery.adapter_load_failed",
                platform=platform_row.code,
                adapter_class=dotted,
                err=str(exc),
            )
            return None

        _registry.register(platform_row.code, adapter)
        log.info("discovery.adapter_ready", platform=platform_row.code)
        return adapter


async def close_registry() -> None:
    """Called from the FastAPI lifespan so httpx pools are not leaked."""
    global _registry
    reg = _registry
    _registry = None
    if reg is not None:
        await reg.close()


# --- tiny TTL cache -------------------------------------------------------
_cache: dict[tuple[str, str, int], tuple[float, list[ProfileSuggestionOut]]] = {}
_inflight: dict[tuple[str, str, int], asyncio.Task] = {}
_CACHE_MAX_ENTRIES = 256


def _cache_get(key: tuple[str, str, int], ttl: float) -> list[ProfileSuggestionOut] | None:
    hit = _cache.get(key)
    if hit is None:
        return None
    stored_at, value = hit
    if time.monotonic() - stored_at > ttl:
        _cache.pop(key, None)
        return None
    return value


def _cache_put(key: tuple[str, str, int], value: list[ProfileSuggestionOut]) -> None:
    if len(_cache) >= _CACHE_MAX_ENTRIES:
        # Cheap eviction: drop the oldest quarter. This cache exists to absorb
        # typing bursts, not to be an LRU.
        for stale in sorted(_cache, key=lambda k: _cache[k][0])[: _CACHE_MAX_ENTRIES // 4]:
            _cache.pop(stale, None)
    _cache[key] = (time.monotonic(), value)


def reset_cache() -> None:
    """Test helper: forget every cached answer."""
    _cache.clear()


async def _confirm_live(adapter, suggestions: list, limit: int) -> None:
    """Fill in ``is_live`` + backfill missing avatars for the top suggestions.

    A room id on a profile is stale as often as not (TikTok keeps the last one
    after the stream ends), so it is only used as an ordering hint; the truth
    comes from the adapter's own live check. Adapters may offer a cheaper
    ``check_live_fast`` (JSON-only, no HTML scraping) — for typeahead that is
    exactly the right trade, and it keeps this stage from adding seconds to
    every keystroke batch. Failures leave is_live=False rather than failing
    the request.

    Avatar backfill (root cause of empty avatars on /discovery): the TikTok
    broad search API is signature-gated and answers empty, so multi-result
    lists come from the preview endpoint which only carries text suggestions
    (no avatar). The JSON-only ``check_live_fast`` can only backfill an avatar
    when ``api-live`` answers — under typing bursts TikTok 403s it, or the
    handle is offline with no room. In that case fall back to
    ``adapter.get_profile`` (profile HTML, which stays reachable when the JSON
    endpoints are gated) for items that still miss ``avatar_url``.
    """
    from packages.adapters.base import ResolvedTarget

    check = getattr(adapter, "check_live_fast", None) or adapter.check_live
    get_profile = getattr(adapter, "get_profile", None)
    head = suggestions[: max(0, limit)]
    if not head:
        return

    async def one(item) -> None:
        # If item was already confirmed live and already has avatar, skip.
        # Note: avatar presence alone suppresses the profile fetch below, so
        # an item with avatar but placeholder display_name/followers keeps
        # those as-is — intentional to save one HTML fetch per keystroke batch.
        if item.is_live and item.avatar_url:
            return
        if item.avatar_url and item.follower_count is not None:
            return
        needs_avatar = not item.avatar_url and get_profile is not None

        async def _do_check():
            try:
                return await asyncio.wait_for(
                    check(
                        ResolvedTarget(
                            platform_code=item.platform,
                            external_username=item.username,
                            room_id=item.room_id,
                        )
                    ),
                    timeout=2.5,
                )
            except Exception as exc:  # noqa: BLE001 - typeahead must never 500
                log.info("discovery.live_check_failed", username=item.username, err=str(exc))
                return None

        async def _do_profile():
            if not needs_avatar:
                return None
            try:
                # Shorter than the live check: runs concurrently with it, so
                # per-item wall stays ~max(2.5s, 1.5s) instead of 2.5+2.5s
                # against the 4s outer confirm budget (else no-cache rate
                # climbs during typing bursts).
                return await asyncio.wait_for(get_profile(item.username), timeout=1.5)
            except Exception as exc:  # noqa: BLE001 - best effort only
                log.info("discovery.avatar_backfill_failed", username=item.username, err=str(exc))
                return None

        if needs_avatar:
            status, prof = await asyncio.gather(_do_check(), _do_profile())
        else:
            status = await _do_check()
            prof = None

        if status is not None:
            item.is_live = bool(status.is_live)
            if status.room_id:
                item.room_id = status.room_id
            if status.avatar_url and not item.avatar_url:
                item.avatar_url = status.avatar_url
            if status.display_name and (not item.display_name or item.display_name == item.username):
                item.display_name = status.display_name
        if prof is not None:
            if not item.avatar_url and getattr(prof, "avatar_url", None):
                item.avatar_url = prof.avatar_url
            if (not item.display_name or item.display_name == item.username) and getattr(
                prof, "display_name", None
            ):
                item.display_name = prof.display_name
            if not item.follower_count and getattr(prof, "follower_count", None):
                item.follower_count = prof.follower_count
            # Profile room ids are stale after streams end — only attach when
            # the live check just confirmed the item is actually live.
            if item.is_live and not item.room_id and getattr(prof, "room_id", None):
                item.room_id = prof.room_id

    await asyncio.gather(*(one(i) for i in head), return_exceptions=True)


async def _search(adapter, query: str, limit: int, timeout: float):
    """Search + preliminary sort only. No live confirmation here.

    Confirming (1-2 requests per item, each capped) is cheapest as a single
    pass over the final top-N at the endpoint. Confirming here and again
    there for the same offline avatar-less items would double latency on
    every uncached request (up to +2.5s wasted). Live ordering happens at
    the endpoint after its confirm pass.
    """
    raw = await asyncio.wait_for(adapter.search_profiles(query, limit), timeout=timeout)
    items = [ProfileSuggestionOut.from_model(item) for item in raw][:limit]
    if items:
        # By follower count, then alphabetically for a stable list.
        items.sort(key=lambda i: (-(i.follower_count or 0), i.username.lower()))
    return items


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


async def _search_db(
    session: AsyncSession, user: User, platform: str, query: str, limit: int
) -> list[ProfileSuggestionOut]:
    try:
        needle = f"%{_escape_like(query)}%"
        stmt = (
            select(Target)
            .join(Platform, Target.platform_id == Platform.id)
            .where(
                Platform.code == platform,
                Target.status != "archived",
                or_(
                    Target.external_username.ilike(needle, escape="\\"),
                    Target.display_name.ilike(needle, escape="\\"),
                ),
            )
        )
        if not is_configured_super_admin(user):
            stmt = stmt.join(
                UserTarget,
                (UserTarget.target_id == Target.id) & (UserTarget.user_id == user.id),
            )
        db_targets = (await session.execute(stmt.limit(limit))).scalars().all()

        db_items: list[ProfileSuggestionOut] = []
        for dt in db_targets:
            db_items.append(
                ProfileSuggestionOut(
                    platform=platform,
                    username=dt.external_username,
                    display_name=dt.display_name,
                    avatar_url=dt.avatar_url,
                    follower_count=None,
                    is_live=bool(dt.is_live),
                    room_id=None,
                    profile_url=(
                        f"https://www.tiktok.com/@{dt.external_username}"
                        if platform == "tiktok"
                        else None
                    ),
                    verified=False,
                )
            )
        return db_items
    except Exception as exc:  # noqa: BLE001
        log.warning("discovery.db_search_failed", err=str(exc))
        return []


@router.get("/search", response_model=ProfileSearchOut)
async def search_profiles(
    request: Request,
    q: str = Query(default="", max_length=80, description="Handle, name or profile URL"),
    platform: str = Query(default="tiktok"),
    limit: int | None = Query(default=None, ge=1, le=20),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    lang = request.state.lang
    ensure_not_suspended(user, lang)
    settings = get_settings()
    query = (q or "").strip()
    max_results = min(limit or settings.discovery_max_results, 20)

    if not settings.discovery_enabled:
        return ProfileSearchOut(query=query, platform=platform, supported=False, results=[])
    if len(query) < settings.discovery_min_query_length:
        return ProfileSearchOut(query=query, platform=platform, supported=True, results=[])

    platform_row = (
        await session.execute(select(Platform).where(Platform.code == platform))
    ).scalar_one_or_none()
    if platform_row is None or not platform_row.is_enabled:
        raise HTTPException(
            status_code=404, detail=t("error.platform_not_found", lang, platform=platform)
        )

    adapter = await get_adapter(session, platform_row)
    if adapter is None or not hasattr(adapter, "search_profiles"):
        return ProfileSearchOut(query=query, platform=platform, supported=False, results=[])

    key = (platform, query.lower(), max_results)
    cached = _cache_get(key, settings.discovery_cache_ttl_seconds)
    search_ok = False
    from_cache = False
    adapter_results: list[ProfileSuggestionOut] = []
    db_results: list[ProfileSuggestionOut] = []
    confirm_timed_out = False

    if cached is not None:
        # Cached entries hold ONLY public adapter suggestions (never user-scoped
        # DB rows) so merging the current user's watchlist never leaks across tenants.
        adapter_results = [item.model_copy() for item in cached]
        search_ok = True
        from_cache = True
        db_results = await _search_db(session, user, platform, query, max_results)
    else:
        # Collapse identical concurrent queries (two tabs, or a slow first request
        # still running when the next keystroke batch arrives) into one task.
        task = _inflight.get(key)
        if task is None:
            task = asyncio.create_task(
                _search(
                    adapter,
                    query,
                    max_results,
                    settings.discovery_request_timeout,
                )
            )
            _inflight[key] = task
            # Drop the entry as soon as the search settles. The `finally` below only
            # pops it when task.done() is already true, but a client disconnect
            # leaves the task alive behind asyncio.shield() -> without this callback
            # every aborted, unique typeahead query leaks its Task in the API process.
            task.add_done_callback(
                lambda done, k=key: _inflight.pop(k, None) if _inflight.get(k) is done else None
            )

        # Run adapter search and local DB search concurrently
        try:
            res_adapter, res_db = await asyncio.gather(
                asyncio.shield(task),
                _search_db(session, user, platform, query, max_results),
                return_exceptions=True,
            )
            if isinstance(res_adapter, list):
                adapter_results = res_adapter
                search_ok = True
            elif isinstance(res_adapter, (TimeoutError, asyncio.TimeoutError)):
                log.info("discovery.timeout", platform=platform, query=query)
            elif isinstance(res_adapter, Exception):
                log.warning("discovery.failed", platform=platform, query=query, err=str(res_adapter))

            if isinstance(res_db, list):
                db_results = res_db
        finally:
            if _inflight.get(key) is task and task.done():
                _inflight.pop(key, None)

        # Confirm live status on public adapter results BEFORE caching or merging
        # private watchlist rows so another user's local DB state cannot leak via cache.
        confirm_n = min(len(adapter_results), max(0, settings.discovery_live_check_limit))
        if confirm_n:
            adapter_results.sort(
                key=lambda i: (
                    i.username.lower() != query.lower(),
                    not i.username.lower().startswith(query.lower()),
                    -(i.follower_count or 0),
                    i.username.lower(),
                )
            )
            try:
                await asyncio.wait_for(
                    _confirm_live(adapter, adapter_results, confirm_n),
                    timeout=min(float(settings.discovery_confirm_timeout_seconds), 2.0),
                )
            except (TimeoutError, asyncio.TimeoutError):
                confirm_timed_out = True
                log.info("discovery.confirm_timeout", platform=platform, query=query)

        if search_ok and adapter_results:
            _cache_put(key, [item.model_copy() for item in adapter_results])

    # Combine DB results and adapter results with smart merging
    combined_map: dict[str, ProfileSuggestionOut] = {}

    # Ưu tiên adapter_results trước (chứa avatar, follower_count, room_id thật từ nguồn)
    for item in adapter_results:
        combined_map[item.username.lower()] = item

    # Sau đó merge với db_results (các target đã có trong watchlist)
    for item in db_results:
        u_lower = item.username.lower()
        if u_lower in combined_map:
            existing = combined_map[u_lower]
            # Nếu adapter thiếu avatar/display_name mà DB có thì lấy từ DB
            if not existing.avatar_url and item.avatar_url:
                existing.avatar_url = item.avatar_url
            if not existing.display_name and item.display_name:
                existing.display_name = item.display_name
            # Giữ trạng thái live nếu DB đã xác nhận
            if item.is_live:
                existing.is_live = True
        else:
            combined_map[u_lower] = item

    combined_results = list(combined_map.values())

    # If the adapter returned nothing (cache miss or DB-only match), still confirm
    # live status on the merged DB-only items on uncached requests.
    if not from_cache and not adapter_results and combined_results:
        confirm_n = min(len(combined_results), max(0, settings.discovery_live_check_limit))
        if confirm_n:
            combined_results.sort(
                key=lambda i: (
                    i.username.lower() != query.lower(),
                    not i.username.lower().startswith(query.lower()),
                    -(i.follower_count or 0),
                    i.username.lower(),
                )
            )
            try:
                await asyncio.wait_for(
                    _confirm_live(adapter, combined_results, confirm_n),
                    timeout=settings.discovery_confirm_timeout_seconds,
                )
            except (TimeoutError, asyncio.TimeoutError):
                confirm_timed_out = True
                log.info("discovery.confirm_timeout", platform=platform, query=query)

    # Final sort with confirmed is_live, then cut:
    # 1. live 2. exact match 3. prefix 4. followers 5. alpha.
    combined_results.sort(
        key=lambda i: (
            not i.is_live,
            i.username.lower() != query.lower(),
            not i.username.lower().startswith(query.lower()),
            -(i.follower_count or 0),
            i.username.lower(),
        )
    )
    final_results = combined_results[:max_results]

    # Auto-sync fresh adapter-verified avatar_url / display_name into the DB for
    # non-archived targets that still miss an avatar (source strictly from public adapter).
    try:
        candidates = {r.username: r for r in adapter_results if r.avatar_url}
        if candidates:
            fill_stmt = select(Target).where(
                Target.platform_id == platform_row.id,
                Target.status != "archived",
                Target.external_username.in_(list(candidates.keys())),
                Target.avatar_url.is_(None),
            )
            targets_to_fill = (await session.execute(fill_stmt)).scalars().all()
            if targets_to_fill:
                for tgt in targets_to_fill:
                    sug = candidates.get(tgt.external_username)
                    if sug:
                        tgt.avatar_url = sug.avatar_url
                        if sug.display_name:
                            tgt.display_name = sug.display_name
                await session.commit()
    except Exception as exc:  # noqa: BLE001 - DB sync must never affect the response
        log.warning("discovery.auto_sync_avatar_failed", err=str(exc))

    return ProfileSearchOut(
        query=query,
        platform=platform,
        supported=True,
        cached=from_cache,
        degraded=not search_ok and not db_results,
        results=final_results,
    )

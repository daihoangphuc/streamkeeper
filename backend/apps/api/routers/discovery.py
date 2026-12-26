"""Platform discovery: typeahead search used by the "Add a target" form.

GET /api/v1/discovery/search?platform=tiktok&q=char

Design notes
------------
* **Platform-neutral.** The route only talks to ``PlatformAdapter.search_profiles``
  through the adapter registry, so a new platform is a new adapter -- no change
  here and none in the UI.
* **Adapters are optional-capability.** An adapter that cannot search returns an
  empty list, and the endpoint answers 200 with ``supported: false`` instead of
  an error, so the form silently degrades to manual entry.
* **Cheap under typing.** Each keystroke-batch would otherwise be an outbound
  request per user: the answer is cached for ``DISCOVERY_CACHE_TTL_SECONDS`` and
  identical concurrent queries share one in-flight task.
* **Never blocks the form.** Any adapter failure is logged and returned as an
  empty result set; the user can always just type the handle and submit.
* **Fast first paint (perf fix).** Live confirmation used to run on the critical
  path (up to +2.0s adapter / +4.0s DB-only per cold query, discovery.py:411/460
  at 552271c). It now runs in a bounded background task that fills the cache;
  the endpoint waits at most ``discovery_search_wait_seconds`` for the adapter
  search and ``discovery_confirm_grace_seconds`` for confirmation, then answers.
  The FE refetches until ``cached=true``. Stale cache entries are served
  immediately and refreshed in the background (SWR). The avatar auto-sync
  ``session.commit()`` moved off the read path into the same background task.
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
from packages.db.session import get_session, session_scope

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


def _cache_get_swr(
    key: tuple[str, str, int], fresh_ttl: float, swr_ttl: float
) -> tuple[list[ProfileSuggestionOut] | None, bool]:
    """Return (value, is_fresh). Stale-but-within-SWR entries are kept (not popped)
    so the endpoint can serve them instantly while a background refresh runs."""
    hit = _cache.get(key)
    if hit is None:
        return None, False
    stored_at, value = hit
    age = time.monotonic() - stored_at
    if age <= fresh_ttl:
        return value, True
    if age <= fresh_ttl + max(0.0, swr_ttl):
        return value, False
    _cache.pop(key, None)
    return None, False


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


# --- bounded background confirm/refresh machinery --------------------------
# Confirming live status costs up to 2.0s per cold query (check_live_fast 2.5s +
# get_profile 1.5s per item, outer cap 2.0s). Running it on the request path was
# the root cause of multi-second typeahead. It now runs here: at most 2 concurrent
# confirm batches, deduplicated per query key, strong-referenced until done.
_bg_sem = asyncio.Semaphore(2)
_bg_tasks: set[asyncio.Task] = set()
_bg_key_tasks: dict[tuple, asyncio.Task] = {}


def _spawn_bg(coro) -> asyncio.Task:
    task = asyncio.create_task(coro)
    _bg_tasks.add(task)
    task.add_done_callback(_bg_tasks.discard)
    return task


def _dedup_bg(dedupe_key: tuple, coro_factory) -> asyncio.Task:
    existing = _bg_key_tasks.get(dedupe_key)
    if existing is not None and not existing.done():
        return existing
    task = _spawn_bg(coro_factory())
    _bg_key_tasks[dedupe_key] = task
    task.add_done_callback(
        lambda done, k=dedupe_key: _bg_key_tasks.pop(k, None)
        if _bg_key_tasks.get(k) is done
        else None
    )
    return task


def _priority_sort(items: list[ProfileSuggestionOut], query: str) -> None:
    items.sort(
        key=lambda i: (
            i.username.lower() != query.lower(),
            not i.username.lower().startswith(query.lower()),
            -(i.follower_count or 0),
            i.username.lower(),
        )
    )


async def _confirm_live(adapter, suggestions: list, limit: int) -> None:
    """Fill in ``is_live`` + backfill missing avatars for the top suggestions.

    A room id on a profile is stale as often as not (TikTok keeps the last one
    after the stream ends), so it is only used as an ordering hint; the truth
    comes from the adapter's own live check. Adapters may offer a cheaper
    ``check_live_fast`` (JSON-only, no HTML scraping) ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â for typeahead that is
    exactly the right trade, and it keeps this stage from adding seconds to
    every keystroke batch. Failures leave is_live=False rather than failing
    the request.

    Avatar backfill (root cause of empty avatars on /discovery): the TikTok
    broad search API is signature-gated and answers empty, so multi-result
    lists come from the preview endpoint which only carries text suggestions
    (no avatar). The JSON-only ``check_live_fast`` can only backfill an avatar
    when ``api-live`` answers ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â under typing bursts TikTok 403s it, or the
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
        # those as-is ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â intentional to save one HTML fetch per keystroke batch.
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
            # Profile room ids are stale after streams end ÃƒÂ¢Ã¢â€šÂ¬Ã¢â‚¬Â only attach when
            # the live check just confirmed the item is actually live.
            if item.is_live and not item.room_id and getattr(prof, "room_id", None):
                item.room_id = prof.room_id

    await asyncio.gather(*(one(i) for i in head), return_exceptions=True)


async def _confirm_and_cache(
    adapter,
    items: list[ProfileSuggestionOut],
    confirm_n: int,
    settings,
    platform_id,
    cache_key: tuple[str, str, int] | None,
    query: str,
    platform: str,
) -> None:
    """Background continuation: confirm live -> fill cache -> avatar auto-sync.

    ``cache_key=None`` marks DB-only (user-scoped) items: confirmed in place but
    NEVER cached, so one user's watchlist cannot leak to another via the cache.
    The avatar auto-sync commit runs on its OWN session here, never on the
    read-path request session (was discovery.py:497 at 552271c).
    """
    async with _bg_sem:
        try:
            await asyncio.wait_for(
                _confirm_live(adapter, items, confirm_n),
                timeout=min(float(settings.discovery_confirm_timeout_seconds), 2.0),
            )
        except (TimeoutError, asyncio.TimeoutError):
            log.info("discovery.confirm_timeout", platform=platform, query=query)
        except Exception as exc:  # noqa: BLE001 - background must never crash the loop
            log.info("discovery.confirm_failed", platform=platform, query=query, err=str(exc))

        if cache_key is None:
            return
        _cache_put(cache_key, [item.model_copy() for item in items])

        # Auto-sync fresh adapter-verified avatar_url / display_name into the DB
        # for non-archived targets that still miss an avatar (public adapter only).
        try:
            candidates = {r.username: r for r in items if r.avatar_url}
            if candidates:
                async with session_scope() as bg_session:
                    fill_stmt = select(Target).where(
                        Target.platform_id == platform_id,
                        Target.status != "archived",
                        Target.external_username.in_(list(candidates.keys())),
                        Target.avatar_url.is_(None),
                    )
                    targets_to_fill = (await bg_session.execute(fill_stmt)).scalars().all()
                    if targets_to_fill:
                        for tgt in targets_to_fill:
                            sug = candidates.get(tgt.external_username)
                            if sug:
                                tgt.avatar_url = sug.avatar_url
                                if sug.display_name:
                                    tgt.display_name = sug.display_name
                        await bg_session.commit()
        except Exception as exc:  # noqa: BLE001 - DB sync must never affect anything else
            log.warning("discovery.auto_sync_avatar_failed", err=str(exc))


def _schedule_confirm(
    dedupe_key: tuple,
    adapter,
    items: list[ProfileSuggestionOut],
    confirm_n: int,
    settings,
    platform_id,
    cache_key: tuple[str, str, int] | None,
    query: str,
    platform: str,
) -> asyncio.Task:
    return _dedup_bg(
        dedupe_key,
        lambda: _confirm_and_cache(
            adapter, items, confirm_n, settings, platform_id, cache_key, query, platform
        ),
    )


def _schedule_pending(
    key: tuple[str, str, int],
    search_task: asyncio.Task,
    adapter,
    query: str,
    max_results: int,
    settings,
    platform_id,
    platform: str,
) -> None:
    """Adapter search still running when the first response went out: finish it,
    confirm, and fill the cache so the FE's refetch gets the full answer."""

    async def _run() -> None:
        try:
            res = await asyncio.shield(search_task)
        except (TimeoutError, asyncio.TimeoutError):
            log.info("discovery.timeout", platform=platform, query=query)
            return
        except Exception as exc:  # noqa: BLE001
            log.warning("discovery.failed", platform=platform, query=query, err=str(exc))
            return
        if not res:
            return
        _priority_sort(res, query)
        n = min(len(res), max(0, settings.discovery_live_check_limit))
        await _confirm_and_cache(adapter, res, n, settings, platform_id, key, query, platform)

    _dedup_bg(("pending",) + key, _run)


def _schedule_refresh(
    key: tuple[str, str, int],
    adapter,
    query: str,
    max_results: int,
    settings,
    platform_id,
    platform: str,
) -> None:
    """SWR: a stale cache entry was served instantly; refresh it in background."""

    async def _run() -> None:
        try:
            res = await _search(adapter, query, max_results, settings.discovery_request_timeout)
        except (TimeoutError, asyncio.TimeoutError):
            log.info("discovery.timeout", platform=platform, query=query)
            return
        except Exception as exc:  # noqa: BLE001
            log.warning("discovery.failed", platform=platform, query=query, err=str(exc))
            return
        if not res:
            return
        _priority_sort(res, query)
        n = min(len(res), max(0, settings.discovery_live_check_limit))
        await _confirm_and_cache(adapter, res, n, settings, platform_id, key, query, platform)

    _dedup_bg(("refresh",) + key, _run)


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
    fresh_ttl = float(settings.discovery_cache_ttl_seconds)
    swr_ttl = float(getattr(settings, "discovery_cache_swr_seconds", 120))
    search_wait = max(0.05, float(getattr(settings, "discovery_search_wait_seconds", 0.7)))
    grace = max(0.0, float(getattr(settings, "discovery_confirm_grace_seconds", 0.2)))
    cached, is_fresh = _cache_get_swr(key, fresh_ttl, swr_ttl)
    search_ok = False
    from_cache = False
    search_pending = False
    adapter_results: list[ProfileSuggestionOut] = []
    db_results: list[ProfileSuggestionOut] = []

    if cached is not None:
        # Cached entries hold ONLY public adapter suggestions (never user-scoped
        # DB rows) so merging the current user's watchlist never leaks across tenants.
        adapter_results = [item.model_copy() for item in cached]
        search_ok = True
        from_cache = True
        db_results = await _search_db(session, user, platform, query, max_results)
        if not is_fresh:
            _schedule_refresh(
                key, adapter, query, max_results, settings, platform_row.id, platform
            )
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
            # Drop the entry as soon as the search settles. Without this callback
            # every aborted, unique typeahead query leaks its Task in the API process.
            task.add_done_callback(
                lambda done, k=key: _inflight.pop(k, None) if _inflight.get(k) is done else None
            )

        # Run adapter search and local DB search concurrently, but only wait
        # `search_wait` for the adapter: the first response must paint in <1s.
        db_task = asyncio.create_task(_search_db(session, user, platform, query, max_results))
        try:
            await asyncio.wait({task, db_task}, timeout=search_wait)
            if db_task.done():
                res_db = db_task.result()
            else:
                res_db = await db_task  # 96-row watchlist scan: finishes in ms
            if isinstance(res_db, list):
                db_results = res_db

            if task.done():
                try:
                    res_adapter = task.result()
                except (TimeoutError, asyncio.TimeoutError):
                    log.info("discovery.timeout", platform=platform, query=query)
                    res_adapter = None
                except Exception as exc:  # noqa: BLE001 - typeahead never 500s
                    log.warning("discovery.failed", platform=platform, query=query, err=str(exc))
                    res_adapter = None
                if isinstance(res_adapter, list):
                    adapter_results = res_adapter
                    search_ok = True
            else:
                # Search still running: finish + confirm + cache in background.
                search_pending = True
                _schedule_pending(
                    key, task, adapter, query, max_results, settings, platform_row.id, platform
                )
        finally:
            if _inflight.get(key) is task and task.done():
                _inflight.pop(key, None)

        # Confirm live status on public adapter results BEFORE caching or merging
        # private watchlist rows so another user's local DB state cannot leak via
        # cache. Confirmation runs in the background; a short inline grace lets
        # fast adapters finish before the response (identical data, no added wait
        # beyond `grace` for slow ones).
        confirm_n = min(len(adapter_results), max(0, settings.discovery_live_check_limit))
        if confirm_n:
            _priority_sort(adapter_results, query)
            bg = _schedule_confirm(
                ("confirm",) + key,
                adapter,
                adapter_results,
                confirm_n,
                settings,
                platform_row.id,
                key,
                query,
                platform,
            )
            try:
                await asyncio.wait_for(asyncio.shield(bg), timeout=grace)
            except (TimeoutError, asyncio.TimeoutError):
                pass  # continues in background; FE refetch picks up the cached answer

    # Combine DB results and adapter results with smart merging
    combined_map: dict[str, ProfileSuggestionOut] = {}

    # Ãƒâ€ Ã‚Â¯u tiÃƒÆ’Ã‚Âªn adapter_results trÃƒâ€ Ã‚Â°ÃƒÂ¡Ã‚Â»Ã¢â‚¬Âºc (chÃƒÂ¡Ã‚Â»Ã‚Â©a avatar, follower_count, room_id thÃƒÂ¡Ã‚ÂºÃ‚Â­t tÃƒÂ¡Ã‚Â»Ã‚Â« nguÃƒÂ¡Ã‚Â»Ã¢â‚¬Å“n)
    for item in adapter_results:
        combined_map[item.username.lower()] = item

    # Sau Ãƒâ€žÃ¢â‚¬ËœÃƒÆ’Ã‚Â³ merge vÃƒÂ¡Ã‚Â»Ã¢â‚¬Âºi db_results (cÃƒÆ’Ã‚Â¡c target Ãƒâ€žÃ¢â‚¬ËœÃƒÆ’Ã‚Â£ cÃƒÆ’Ã‚Â³ trong watchlist)
    for item in db_results:
        u_lower = item.username.lower()
        if u_lower in combined_map:
            existing = combined_map[u_lower]
            # NÃƒÂ¡Ã‚ÂºÃ‚Â¿u adapter thiÃƒÂ¡Ã‚ÂºÃ‚Â¿u avatar/display_name mÃƒÆ’Ã‚Â  DB cÃƒÆ’Ã‚Â³ thÃƒÆ’Ã‚Â¬ lÃƒÂ¡Ã‚ÂºÃ‚Â¥y tÃƒÂ¡Ã‚Â»Ã‚Â« DB
            if not existing.avatar_url and item.avatar_url:
                existing.avatar_url = item.avatar_url
            if not existing.display_name and item.display_name:
                existing.display_name = item.display_name
            # GiÃƒÂ¡Ã‚Â»Ã‚Â¯ trÃƒÂ¡Ã‚ÂºÃ‚Â¡ng thÃƒÆ’Ã‚Â¡i live nÃƒÂ¡Ã‚ÂºÃ‚Â¿u DB Ãƒâ€žÃ¢â‚¬ËœÃƒÆ’Ã‚Â£ xÃƒÆ’Ã‚Â¡c nhÃƒÂ¡Ã‚ÂºÃ‚Â­n
            if item.is_live:
                existing.is_live = True
        else:
            combined_map[u_lower] = item

    combined_results = list(combined_map.values())

    # If the adapter returned nothing (DB-only match), still confirm live status
    # on the merged DB-only items -- now with the SAME 2.0s-capped background
    # mechanism as the adapter branch (was an uncapped 4.0s inline wait at
    # discovery.py:460 at 552271c). Never cached: items are user-scoped.
    if not from_cache and not search_pending and not adapter_results and combined_results:
        confirm_n = min(len(combined_results), max(0, settings.discovery_live_check_limit))
        if confirm_n:
            _priority_sort(combined_results, query)
            bg = _schedule_confirm(
                ("db",) + key,
                adapter,
                combined_results,
                confirm_n,
                settings,
                platform_row.id,
                None,
                query,
                platform,
            )
            try:
                await asyncio.wait_for(asyncio.shield(bg), timeout=grace)
            except (TimeoutError, asyncio.TimeoutError):
                pass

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

    return ProfileSearchOut(
        query=query,
        platform=platform,
        supported=True,
        cached=from_cache,
        degraded=not search_ok and not db_results and not search_pending,
        results=final_results,
    )

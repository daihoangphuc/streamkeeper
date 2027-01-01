"""Targets CRUD + per-target sessions (spec FR1, FR9, FR13)."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import and_, delete, exists, func, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import (
    ensure_writer,
    get_current_user,
    is_admin_user,
    is_configured_super_admin,
    is_owner_privileged,
)
from apps.api.schemas import (
    SessionOut,
    TargetBulkCreate,
    TargetBulkCreateOut,
    TargetBulkDeleteIn,
    TargetBulkDeleteOut,
    TargetCreate,
    TargetDeleteOut,
    TargetOut,
    TargetStopOut,
    TargetUpdate,
)
from apps.api.target_service import (
    clean_metadata,
    detach_target,
    enrich_missing_targets_bg,
    enrich_profile,
    get_platform,
    is_target_live,
    live_target_ids,
    mark_unreferenced_recordings_deleting,
    normalize_username,
    owner_exclusive_target_clause,
    owned_target,
    purge_recordings,
    purge_recordings_for_targets,
    request_stop,
    revive_target,
    spawn_bg_task,
    stop_lock,
)
from apps.postprocess_worker.deletion import signal_delete_worker
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.core.plans import is_billing_enabled_for_user, resolve_user_entitlements
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserRecordingWindow,
    UserTarget,
)
from packages.db.recording_windows import (
    close_user_window_for_target,
    open_user_window_if_live,
)
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/targets", tags=["targets"])
log = get_logger("api.targets")

# Per-user async mutex eliminating TOCTOU target-quota race conditions on concurrent requests.
_quota_locks: dict[UUID, asyncio.Lock] = {}
_quota_waiters: dict[UUID, int] = {}


@asynccontextmanager
async def _user_quota_lock(user_id: UUID):
    lock = _quota_locks.setdefault(user_id, asyncio.Lock())
    _quota_waiters[user_id] = _quota_waiters.get(user_id, 0) + 1
    try:
        async with lock:
            yield
    finally:
        rem = _quota_waiters.get(user_id, 1) - 1
        if rem <= 0:
            _quota_waiters.pop(user_id, None)
            if not lock.locked():
                _quota_locks.pop(user_id, None)
        else:
            _quota_waiters[user_id] = rem


async def _lock_user_row_for_quota(session: AsyncSession, user_id: UUID) -> None:
    bind = session.get_bind()
    if bind is not None and bind.dialect.name != "sqlite":
        await session.execute(select(User.id).where(User.id == user_id).with_for_update())

# Re-exported helper aliases for test suites and CLI bootstrap compatibility.
_clean_metadata = clean_metadata
_detach_target = detach_target
_enrich_profile = enrich_profile
_get_platform = get_platform
_live_target_ids = live_target_ids
_normalize_username = normalize_username
_owned_target = owned_target
_purge_recordings = purge_recordings
_request_stop = request_stop
_revive_target = revive_target
_stop_lock = stop_lock


def _ensure_active_subscription(
    entitlements,
    lang: str,
    *,
    billing_enabled: bool = True,
) -> None:
    """Block creating or re-enabling targets once a 7-day trial or paid plan expires."""
    _ = lang
    if entitlements.can_record:
        return
    if not billing_enabled:
        raise HTTPException(
            status_code=403,
            detail=(
                "Your 7-day free trial has expired. Automated channel monitoring is paused; "
                "please contact the administrator if you need an extension."
            ),
        )
    if entitlements.configured_plan_tier == "free":
        detail = (
            "Your 7-day free trial has expired. Please upgrade to Pro or Studio to continue "
            "adding and recording channels."
        )
    else:
        detail = (
            "Your subscription has expired. Please renew Pro or Studio to continue automated recording."
        )
    raise HTTPException(status_code=403, detail=detail)


def _quota_exceeded_detail(
    entitlements,
    quota_limit: int,
    *,
    active_only: bool,
    billing_enabled: bool,
    lang: str = "en",
) -> str:
    _ = lang
    kind = "active channels" if active_only else "channels"
    if not billing_enabled:
        return f"Channel quota exceeded (max {quota_limit} {kind} per user)"
    return f"Channel quota exceeded ({entitlements.plan_tier} plan: max {quota_limit} {kind} per user)"


def _ensure_free_byos_configured(user: User, entitlements, settings, lang: str) -> None:
    """Optionally require Free-trial users to link a personal cloud storage channel."""
    _ = lang
    if (
        settings.require_byos_storage_for_free
        and entitlements.plan_tier == "free"
        and not (user.telegram_chat_id or "").strip()
    ):
        raise HTTPException(
            status_code=400,
            detail=(
                "7-day Free Trial requires linking a personal cloud storage channel before adding targets."
            ),
        )


@router.post("/bulk", response_model=TargetBulkCreateOut, status_code=201)
async def create_targets_bulk(
    body: TargetBulkCreate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Them hang loat target trong 1 transaction; enrich avatar chay ngam co nhip."""
    ensure_writer(user)
    lang = request.state.lang
    platform = await _get_platform(session, body.platform, lang)

    usernames: list[str] = []
    seen: set[str] = set()
    for raw in body.usernames:
        norm = _normalize_username(raw)
        if norm and norm not in seen:
            seen.add(norm)
            usernames.append(norm)
    if not usernames:
        raise HTTPException(status_code=422, detail=t("error.target_username_required", lang))

    settings = get_settings()
    entitlements = resolve_user_entitlements(user, settings)
    quota_limit = entitlements.max_targets
    quality_val = body.quality_pref.value if body.quality_pref else "source"
    interval_val = body.check_interval_seconds or 60
    pairs: list[tuple[Target, UserTarget]] = []
    created_count = 0
    existing_count = 0
    missing_avatar_ids: list[UUID] = []

    async with _user_quota_lock(user.id):
        await _lock_user_row_for_quota(session, user.id)
        existing_targets_list = (
            await session.execute(
                select(Target).where(
                    Target.platform_id == platform.id,
                    Target.external_username.in_(usernames),
                )
            )
        ).scalars().all()
        existing_by_name = {tgt.external_username: tgt for tgt in existing_targets_list}

        existing_links_set: set[UUID] = set()
        existing_links_by_tid: dict[UUID, UserTarget] = {}
        if existing_targets_list:
            existing_links = (
                await session.execute(
                    select(UserTarget).where(
                        UserTarget.user_id == user.id,
                        UserTarget.target_id.in_([tgt.id for tgt in existing_targets_list]),
                    )
                )
            ).scalars().all()
            existing_links_by_tid = {ut.target_id: ut for ut in existing_links}
            existing_links_set = set(existing_links_by_tid.keys())

        new_links_needed = sum(
            1
            for u in usernames
            if u not in existing_by_name or existing_by_name[u].id not in existing_links_set
        )
        reactivations_needed = sum(
            1
            for u in usernames
            if u in existing_by_name
            and existing_by_name[u].id in existing_links_by_tid
            and existing_links_by_tid[existing_by_name[u].id].status != "active"
        )
        billing_enabled = is_billing_enabled_for_user(user, settings)
        if new_links_needed > 0 or reactivations_needed > 0:
            _ensure_active_subscription(entitlements, lang, billing_enabled=billing_enabled)
            _ensure_free_byos_configured(user, entitlements, settings, lang)
        if not entitlements.is_unlimited and (new_links_needed > 0 or reactivations_needed > 0):
            if new_links_needed > 0:
                current_count = int(
                    (
                        await session.execute(
                            select(func.count())
                            .select_from(UserTarget)
                            .where(UserTarget.user_id == user.id)
                        )
                    ).scalar_one()
                    or 0
                )
                if current_count + new_links_needed > quota_limit:
                    raise HTTPException(
                        status_code=400,
                        detail=_quota_exceeded_detail(
                            entitlements,
                            quota_limit,
                            active_only=False,
                            billing_enabled=billing_enabled,
                            lang=lang,
                        ),
                    )
            active_count = int(
                (
                    await session.execute(
                        select(func.count())
                        .select_from(UserTarget)
                        .where(UserTarget.user_id == user.id, UserTarget.status == "active")
                    )
                ).scalar_one()
                or 0
            )
            if active_count + new_links_needed + reactivations_needed > quota_limit:
                raise HTTPException(
                    status_code=400,
                    detail=_quota_exceeded_detail(
                        entitlements,
                        quota_limit,
                        active_only=True,
                        billing_enabled=billing_enabled,
                        lang=lang,
                    ),
                )

        for username in usernames:
            target = existing_by_name.get(username)
            if target is None:
                target = Target(
                    platform_id=platform.id,
                    external_username=username,
                    status="active",
                )
                session.add(target)
                await session.flush()
                existing_by_name[username] = target
            elif target.status != "active":
                await _revive_target(session, target)

            link = existing_links_by_tid.get(target.id)
            if link is None:
                link = UserTarget(
                    user_id=user.id,
                    target_id=target.id,
                    status="active",
                    quality_pref=quality_val,
                    check_interval_seconds=interval_val,
                )
                session.add(link)
                existing_links_by_tid[target.id] = link
                created_count += 1
            else:
                link.status = "active"
                if body.quality_pref is not None:
                    link.quality_pref = body.quality_pref.value
                if body.check_interval_seconds is not None:
                    link.check_interval_seconds = body.check_interval_seconds
                existing_count += 1

            await open_user_window_if_live(session, user.id, target.id)
            if not target.avatar_url or not target.display_name:
                missing_avatar_ids.append(target.id)
            pairs.append((target, link))

        await session.commit()
    if missing_avatar_ids:
        spawn_bg_task(enrich_missing_targets_bg(missing_avatar_ids, _enrich_profile))
    live_ids = await _live_target_ids(session)
    return TargetBulkCreateOut(
        created=[
            TargetOut.from_model(tgt, platform.code, tgt.id in live_ids, user_target=ut)
            for tgt, ut in pairs
        ],
        created_count=created_count,
        existing_count=existing_count,
        quota_limit=quota_limit,
    )


@router.post("", response_model=TargetOut, status_code=201)
async def create_target(
    body: TargetCreate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_writer(user)
    lang = request.state.lang
    platform = await _get_platform(session, body.platform, lang)
    username = _normalize_username(body.username)
    if not username:
        raise HTTPException(status_code=422, detail=t("error.target_username_required", lang))
    allow_client_meta = is_admin_user(user)
    safe_avatar_input = _sanitize_client_avatar_url(body.avatar_url, allow_any_https=allow_client_meta)
    safe_display_name = body.display_name

    async with _user_quota_lock(user.id):
        await _lock_user_row_for_quota(session, user.id)
        target = (
            await session.execute(
                select(Target).where(
                    Target.platform_id == platform.id, Target.external_username == username
                )
            )
        ).scalar_one_or_none()
        if target is None:
            target = Target(
                platform_id=platform.id,
                external_username=username,
                status="active",
                avatar_url=safe_avatar_input,
                display_name=safe_display_name,
            )
            session.add(target)
            await session.flush()
        else:
            if target.status != "active":
                await _revive_target(session, target)
            if allow_client_meta:
                if body.avatar_url:
                    target.avatar_url = body.avatar_url
                if body.display_name:
                    target.display_name = body.display_name

        link = await session.get(UserTarget, {"user_id": user.id, "target_id": target.id})
        if link is None:
            settings = get_settings()
            entitlements = resolve_user_entitlements(user, settings)
            billing_enabled = is_billing_enabled_for_user(user, settings)
            _ensure_active_subscription(entitlements, lang, billing_enabled=billing_enabled)
            _ensure_free_byos_configured(user, entitlements, settings, lang)
            quota_limit = entitlements.max_targets
            if not entitlements.is_unlimited:
                count = (
                    await session.execute(
                        select(func.count())
                        .select_from(UserTarget)
                        .where(UserTarget.user_id == user.id)
                    )
                ).scalar_one()
                if count >= quota_limit:
                    raise HTTPException(
                        status_code=400,
                        detail=_quota_exceeded_detail(
                            entitlements,
                            quota_limit,
                            active_only=False,
                            billing_enabled=billing_enabled,
                            lang=lang,
                        ),
                    )
            link = UserTarget(
                user_id=user.id,
                target_id=target.id,
                status="active",
                quality_pref=body.quality_pref.value if body.quality_pref else "source",
                check_interval_seconds=body.check_interval_seconds or 60,
            )
            session.add(link)
        else:
            if link.status != "active":
                settings = get_settings()
                entitlements = resolve_user_entitlements(user, settings)
                billing_enabled = is_billing_enabled_for_user(user, settings)
                _ensure_active_subscription(entitlements, lang, billing_enabled=billing_enabled)
                _ensure_free_byos_configured(user, entitlements, settings, lang)
                if not entitlements.is_unlimited:
                    active_count = int(
                        (
                            await session.execute(
                                select(func.count())
                                .select_from(UserTarget)
                                .where(
                                    UserTarget.user_id == user.id,
                                    UserTarget.status == "active",
                                )
                            )
                        ).scalar_one()
                        or 0
                    )
                    if active_count >= entitlements.max_targets:
                        raise HTTPException(
                            status_code=400,
                            detail=_quota_exceeded_detail(
                                entitlements,
                                entitlements.max_targets,
                                active_only=True,
                                billing_enabled=billing_enabled,
                                lang=lang,
                            ),
                        )
            link.status = "active"
            if body.quality_pref is not None:
                link.quality_pref = body.quality_pref.value
            if body.check_interval_seconds is not None:
                link.check_interval_seconds = body.check_interval_seconds

        await open_user_window_if_live(session, user.id, target.id)
        await session.commit()

    # Run external network profile enrichment AFTER releasing the quota lock and committing
    # UserTarget so slow external lookups cannot create an async quota TOCTOU window.
    if not target.avatar_url or not target.display_name:
        if await _enrich_profile(session, target, platform):
            await session.commit()
    is_live = await is_target_live(session, target)
    return TargetOut.from_model(target, platform.code, is_live, user_target=link)


@router.post("/{target_id}/refresh-profile", response_model=TargetOut)
async def refresh_target_profile(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Lay lai avatar/ten hien thi cho mot target da co san."""
    ensure_writer(user)
    target, user_target = await _owned_target(session, user, target_id, request.state.lang)
    changed = await _enrich_profile(session, target, target.platform)
    if changed:
        await session.commit()
    is_live = await is_target_live(session, target)
    return TargetOut.from_model(target, target.platform.code, is_live, user_target=user_target)


_TRUSTED_AVATAR_HOST_SUFFIXES = (
    ".tiktokcdn.com",
    ".tiktokcdn-us.com",
    ".tiktokcdn-eu.com",
    ".tiktokv.com",
    ".muscdn.com",
    ".ibytedtos.com",
    ".byteimg.com",
)


def _sanitize_client_avatar_url(
    raw_url: str | None, *, allow_any_https: bool
) -> str | None:
    """Prevent non-admin users from poisoning shared Target.avatar_url with
    arbitrary third-party tracking pixel URLs while preserving TikTok CDN avatars
    forwarded by the Discovery UI."""
    if not raw_url:
        return None
    if allow_any_https:
        return raw_url
    try:
        parsed = urlsplit(raw_url)
    except ValueError:
        return None
    if parsed.scheme != "https" or not parsed.hostname:
        return None
    host = parsed.hostname.lower().rstrip(".")
    if any(host.endswith(suffix) for suffix in _TRUSTED_AVATAR_HOST_SUFFIXES):
        return raw_url
    return None


@router.get("", response_model=list[TargetOut])
async def list_targets(
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
    scope: str = Query("mine", pattern="^(mine|all)$"),
    user_id: UUID | None = Query(None),
):
    scope_val = scope if isinstance(scope, str) else "mine"
    inspect_uid = user_id if isinstance(user_id, UUID) else None
    if inspect_uid is not None:
        if not is_admin_user(user):
            raise HTTPException(status_code=403, detail="Forbidden: insufficient role")
        inspected_user = await session.get(User, inspect_uid)
        if inspected_user is None:
            raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")
        if (
            (inspected_user.role == "owner" or is_configured_super_admin(inspected_user))
            and inspected_user.id != user.id
            and not is_owner_privileged(user)
        ):
            raise HTTPException(
                status_code=403,
                detail="Chỉ owner mới có quyền xem không gian của tài khoản owner khác.",
            )
        stmt = (
            select(Target, UserTarget)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == inspected_user.id, Target.status != "archived")
            .order_by(Target.created_at)
        )
    elif is_admin_user(user):
        if scope_val == "all":
            stmt = (
                select(Target, UserTarget)
                .outerjoin(
                    UserTarget,
                    and_(UserTarget.target_id == Target.id, UserTarget.user_id == user.id),
                )
                .where(Target.status != "archived")
                .order_by(Target.created_at)
            )
            if not is_owner_privileged(user):
                stmt = stmt.where(~owner_exclusive_target_clause(user))
        else:
            from sqlalchemy.orm import aliased

            ut_any = aliased(UserTarget)
            has_any_watcher = (
                select(literal(1))
                .select_from(ut_any)
                .where(ut_any.target_id == Target.id)
                .correlate(Target)
                .exists()
            )
            stmt = (
                select(Target, UserTarget)
                .outerjoin(
                    UserTarget,
                    and_(UserTarget.target_id == Target.id, UserTarget.user_id == user.id),
                )
                .where(
                    Target.status != "archived",
                    or_(UserTarget.user_id.isnot(None), ~has_any_watcher),
                )
                .order_by(Target.created_at)
            )
    else:
        stmt = (
            select(Target, UserTarget)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user.id)
            .order_by(Target.created_at)
        )
    rows = (await session.execute(stmt)).all()
    live_ids = await _live_target_ids(session)

    missing_ids = [tgt.id for tgt, _ in rows if not tgt.avatar_url][:3]
    if missing_ids:
        spawn_bg_task(enrich_missing_targets_bg(missing_ids, _enrich_profile))

    return [
        TargetOut.from_model(tgt, tgt.platform.code, tgt.id in live_ids, user_target=ut)
        for tgt, ut in rows
    ]


@router.get("/{target_id}", response_model=TargetOut)
async def get_target(
    target_id: UUID,
    request: Request,
    user_id: UUID | None = Query(None),
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    inspect_uid = user_id if isinstance(user_id, UUID) else None
    if inspect_uid is not None:
        if not is_admin_user(user):
            raise HTTPException(status_code=403, detail="Forbidden: insufficient role")
        inspected_user = await session.get(User, inspect_uid)
        if inspected_user is None:
            raise HTTPException(status_code=404, detail="Người dùng không tồn tại.")
        if (
            (inspected_user.role == "owner" or is_configured_super_admin(inspected_user))
            and inspected_user.id != user.id
            and not is_owner_privileged(user)
        ):
            raise HTTPException(
                status_code=403,
                detail="Chỉ owner mới có quyền xem không gian của tài khoản owner khác.",
            )
        row = (
            await session.execute(
                select(Target, UserTarget)
                .join(UserTarget, UserTarget.target_id == Target.id)
                .where(Target.id == target_id, UserTarget.user_id == inspected_user.id)
            )
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail=t("error.target_not_found", request.state.lang))
        target, user_target = row[0], row[1]
    else:
        target, user_target = await _owned_target(session, user, target_id, request.state.lang)
    is_live = await is_target_live(session, target)
    return TargetOut.from_model(target, target.platform.code, is_live, user_target=user_target)


@router.patch("/{target_id}", response_model=TargetOut)
async def update_target(
    target_id: UUID,
    body: TargetUpdate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)
    if user_target is None:
        other_watcher_count = int(
            (
                await session.execute(
                    select(func.count())
                    .select_from(UserTarget)
                    .where(UserTarget.target_id == target.id)
                )
            ).scalar_one()
            or 0
        )
        # Never subscribe an admin's personal watchlist to another member's target implicitly.
        # Only create a UserTarget link when migrating an unowned legacy Target row.
        if other_watcher_count == 0:
            user_target = UserTarget(
                user_id=user.id,
                target_id=target.id,
                status=target.status if target.status != "archived" else "active",
                quality_pref="source",
                check_interval_seconds=60,
            )
            session.add(user_target)
            await session.flush()
    if user_target is None and body.is_favorite is not None:
        # Admins inspecting another member's target have no personal watchlist row;
        # favorite is a per-user preference, so refuse instead of silently enrolling them.
        raise HTTPException(status_code=400, detail=t("error.target_not_in_watchlist", lang))

    if body.enabled is not None:
        if user_target is not None:
            was_active_before = user_target.status == "active"
            if body.enabled and not was_active_before:
                async with _user_quota_lock(user.id):
                    await _lock_user_row_for_quota(session, user.id)
                    settings = get_settings()
                    entitlements = resolve_user_entitlements(user, settings)
                    billing_enabled = is_billing_enabled_for_user(user, settings)
                    _ensure_active_subscription(entitlements, lang, billing_enabled=billing_enabled)
                    _ensure_free_byos_configured(user, entitlements, settings, lang)
                    if not entitlements.is_unlimited:
                        user_active_count = int(
                            (
                                await session.execute(
                                    select(func.count())
                                    .select_from(UserTarget)
                                    .where(
                                        UserTarget.user_id == user.id,
                                        UserTarget.status == "active",
                                    )
                                )
                            ).scalar_one()
                            or 0
                        )
                        if user_active_count >= entitlements.max_targets:
                            raise HTTPException(
                                status_code=400,
                                detail=_quota_exceeded_detail(
                                    entitlements,
                                    entitlements.max_targets,
                                    active_only=True,
                                    billing_enabled=billing_enabled,
                                    lang=lang,
                                ),
                            )
                    user_target.status = "active"
                    await session.flush()
                    if target.status != "active":
                        target.status = "active"
                        target.consecutive_failures = 0
                        target.metadata_json = _clean_metadata(target)
                        target.last_checked_at = None
                    await open_user_window_if_live(session, user.id, target.id)
            elif not body.enabled:
                user_target.status = "paused"
                await session.flush()
                active_count = (
                    await session.execute(
                        select(func.count())
                        .select_from(UserTarget)
                        .where(UserTarget.target_id == target.id, UserTarget.status == "active")
                    )
                ).scalar_one()
                stop_session_too = active_count == 0
                if was_active_before:
                    await close_user_window_for_target(
                        session,
                        user.id,
                        target.id,
                        stop_session_too=stop_session_too,
                        allow_legacy_synth=True,
                    )
                if stop_session_too:
                    target.status = "paused"
                    await _request_stop(session, target.id)
            else:
                if target.status != "active":
                    target.status = "active"
                    target.consecutive_failures = 0
                    target.metadata_json = _clean_metadata(target)
                    target.last_checked_at = None
                await open_user_window_if_live(session, user.id, target.id)
        else:
            # Admin toggling a member-only target from admin view: operate globally without
            # enrolling Admin into UserTarget.
            if not body.enabled:
                target.status = "paused"
                await _request_stop(session, target.id)
            else:
                target.status = "active"
                target.consecutive_failures = 0
                target.metadata_json = _clean_metadata(target)
                target.last_checked_at = None
    if user_target is not None:
        if body.quality_pref is not None:
            user_target.quality_pref = body.quality_pref.value
        if body.check_interval_seconds is not None:
            user_target.check_interval_seconds = body.check_interval_seconds
        if body.is_favorite is not None:
            user_target.is_favorite = bool(body.is_favorite)
    await session.commit()
    is_live = await is_target_live(session, target)
    return TargetOut.from_model(target, target.platform.code, is_live, user_target=user_target)


@router.post("/bulk-delete", response_model=TargetBulkDeleteOut)
async def bulk_delete_targets(
    body: TargetBulkDeleteIn,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Stop watching and delete up to 200 targets in ONE DB transaction."""
    ensure_writer(user)
    lang = request.state.lang
    requested_ids = list(dict.fromkeys(body.target_ids))

    if is_configured_super_admin(user):
        stmt = (
            select(Target, UserTarget)
            .outerjoin(
                UserTarget,
                (UserTarget.target_id == Target.id) & (UserTarget.user_id == user.id),
            )
            .where(Target.id.in_(requested_ids), Target.status != "archived")
        )
    else:
        stmt = (
            select(Target, UserTarget)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(Target.id.in_(requested_ids), UserTarget.user_id == user.id)
        )

    matched_rows = (await session.execute(stmt)).all()
    if not matched_rows:
        return TargetBulkDeleteOut(
            detail=t("target.deleted", lang),
            deleted_count=0,
            purged_count=0,
            archived_count=0,
            not_found_count=len(requested_ids),
            stopped_sessions=[],
            deleting_recordings=[],
        )

    targets_by_id = {tgt.id: (tgt, ut) for tgt, ut in matched_rows}
    found_ids = [tid for tid in requested_ids if tid in targets_by_id]
    not_found_count = len(requested_ids) - len(found_ids)

    # Remove user's target links in one bulk DELETE.
    await session.execute(
        delete(UserTarget).where(
            UserTarget.user_id == user.id,
            UserTarget.target_id.in_(found_ids),
        )
    )

    # Collect user's recordings & personal clips across all deleted targets in 2 queries.
    user_rec_ids = list(
        (
            await session.execute(
                select(UserRecording.recording_file_id)
                .join(RecordingFile, RecordingFile.id == UserRecording.recording_file_id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .where(
                    RecordingSession.target_id.in_(found_ids),
                    UserRecording.user_id == user.id,
                )
            )
        )
        .scalars()
        .all()
    )
    owned_clip_ids = list(
        (
            await session.execute(
                select(RecordingFile.id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .where(
                    RecordingSession.target_id.in_(found_ids),
                    RecordingFile.owner_user_id == user.id,
                    RecordingFile.state != "deleted",
                )
            )
        )
        .scalars()
        .all()
    )
    if user_rec_ids:
        for start in range(0, len(user_rec_ids), 500):
            chunk = user_rec_ids[start : start + 500]
            await session.execute(
                delete(UserRecording).where(
                    UserRecording.user_id == user.id,
                    UserRecording.recording_file_id.in_(chunk),
                )
            )
    await session.flush()

    purged_count = 0
    archived_count = 0
    all_stopped: list[UUID] = []
    detached_target_ids: list[UUID] = []

    for tid in found_ids:
        tgt, _ = targets_by_id[tid]
        purged, archived = await _detach_target(session, tgt)
        stopped_this: list[UUID] = []
        if purged or archived:
            if purged:
                purged_count += 1
            if archived:
                archived_count += 1
            stopped_this = await _request_stop(session, tid)
            detached_target_ids.append(tid)
        else:
            active_count = (
                await session.execute(
                    select(func.count())
                    .select_from(UserTarget)
                    .where(UserTarget.target_id == tid, UserTarget.status == "active")
                )
            ).scalar_one()
            if active_count == 0:
                tgt.status = "paused"
                stopped_this = await _request_stop(session, tid)
        all_stopped.extend(stopped_this)
        await close_user_window_for_target(
            session,
            user.id,
            tid,
            stop_session_too=bool(stopped_this),
            cancel_without_clip=True,
        )

    recording_ids: list[str] = []
    if detached_target_ids:
        recording_ids.extend(
            await purge_recordings_for_targets(session, detached_target_ids)
        )
    candidate_file_ids = list(dict.fromkeys([*user_rec_ids, *owned_clip_ids]))
    if candidate_file_ids:
        extra_ids, _ = await mark_unreferenced_recordings_deleting(
            session, candidate_file_ids, fallback_owner_id=user.id
        )
        recording_ids.extend(extra_ids)

    recording_ids = list(dict.fromkeys(recording_ids))
    await session.commit()

    if recording_ids:
        signal_delete_worker()

    log.info(
        "targets.bulk_deleted",
        user_id=str(user.id),
        deleted_count=len(found_ids),
        purged_count=purged_count,
        archived_count=archived_count,
        stopped_sessions=len(all_stopped),
        deleting_recordings=len(recording_ids),
    )
    return TargetBulkDeleteOut(
        detail=t("target.deleted", lang),
        deleted_count=len(found_ids),
        purged_count=purged_count,
        archived_count=archived_count,
        not_found_count=not_found_count,
        stopped_sessions=[str(s) for s in all_stopped],
        deleting_recordings=recording_ids,
    )


@router.delete("/{target_id}", response_model=TargetDeleteOut)
async def delete_target(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Stop watching a target -- and really remove it."""
    ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)

    if user_target is not None:
        await session.delete(user_target)
        await session.flush()

    user_rec_ids = list(
        (
            await session.execute(
                select(UserRecording.recording_file_id)
                .join(RecordingFile, RecordingFile.id == UserRecording.recording_file_id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .where(
                    RecordingSession.target_id == target_id,
                    UserRecording.user_id == user.id,
                )
            )
        )
        .scalars()
        .all()
    )
    owned_clip_ids = list(
        (
            await session.execute(
                select(RecordingFile.id)
                .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
                .where(
                    RecordingSession.target_id == target_id,
                    RecordingFile.owner_user_id == user.id,
                    RecordingFile.state != "deleted",
                )
            )
        )
        .scalars()
        .all()
    )
    if user_rec_ids:
        for start in range(0, len(user_rec_ids), 500):
            chunk = user_rec_ids[start : start + 500]
            await session.execute(
                delete(UserRecording).where(
                    UserRecording.user_id == user.id,
                    UserRecording.recording_file_id.in_(chunk),
                )
            )
        await session.flush()

    purged, archived = await _detach_target(session, target)

    stopped = []
    recording_ids: list[str] = []
    if purged or archived:
        stopped = await _request_stop(session, target.id)
        recording_ids = await _purge_recordings(session, target_id)
    else:
        active_count = (
            await session.execute(
                select(func.count())
                .select_from(UserTarget)
                .where(UserTarget.target_id == target.id, UserTarget.status == "active")
            )
        ).scalar_one()
        if active_count == 0:
            target.status = "paused"
            stopped = await _request_stop(session, target.id)

        # Even while other watchers remain on a shared target, bulk-mark any unlinked
        # RecordingFile / personal clip that now has ZERO remaining holders.
        candidate_file_ids = list(dict.fromkeys([*user_rec_ids, *owned_clip_ids]))
        if candidate_file_ids:
            recording_ids, _ = await mark_unreferenced_recordings_deleting(
                session, candidate_file_ids, fallback_owner_id=user.id
            )

    await close_user_window_for_target(
        session,
        user.id,
        target.id,
        stop_session_too=bool(stopped),
        cancel_without_clip=True,
    )
    await session.commit()

    if recording_ids:
        signal_delete_worker()
        from apps.worker.queue import finalize_queue

        for rec_id in recording_ids:
            if not await finalize_queue.put_unique("delete_recording", rec_id):
                log.info("target.delete_enqueue_skipped", recording_id=rec_id)

    log.info(
        "target.deleted",
        target_id=str(target_id),
        purged=purged,
        archived=archived,
        stopped_sessions=len(stopped),
        deleting_recordings=len(recording_ids),
    )
    return TargetDeleteOut(
        detail=t("target.deleted", lang),
        purged=purged,
        archived=archived,
        stopped_sessions=[str(s) for s in stopped],
        deleting_recordings=recording_ids,
    )


@router.get("/{target_id}/sessions", response_model=list[SessionOut])
async def list_target_sessions(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    target, ut = await _owned_target(session, user, target_id, request.state.lang)
    stmt = select(RecordingSession).where(RecordingSession.target_id == target.id)
    if not is_admin_user(user) and ut is not None:
        cutoff = utc_now() - timedelta(minutes=1)
        added_floor = (ut.added_at - timedelta(seconds=60)) if ut.added_at is not None else cutoff
        has_my_window = exists(
            select(literal(1))
            .select_from(UserRecordingWindow)
            .where(
                UserRecordingWindow.session_id == RecordingSession.id,
                UserRecordingWindow.user_id == user.id,
                UserRecordingWindow.status != "empty",
            )
        )
        has_my_file = exists(
            select(literal(1))
            .select_from(UserRecording)
            .join(RecordingFile, RecordingFile.id == UserRecording.recording_file_id)
            .where(
                RecordingFile.session_id == RecordingSession.id,
                UserRecording.user_id == user.id,
            )
        )
        stmt = stmt.where(
            or_(
                has_my_window,
                has_my_file,
                and_(
                    UserTarget.status == "active" if False else literal(ut.status == "active"),
                    RecordingSession.created_at >= added_floor,
                ),
            )
        )
    rows = (
        await session.execute(stmt.order_by(RecordingSession.created_at.desc()))
    ).scalars().all()
    include_internal = is_admin_user(user)
    return [SessionOut.from_model(s, include_internal=include_internal) for s in rows]


@router.post("/{target_id}/stop", response_model=TargetStopOut)
async def stop_target_recording(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Manually stop any in-progress recording for this target now for this user."""
    ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)
    async with _stop_lock(target_id):
        was_active_before = user_target is not None and user_target.status == "active"
        if user_target is not None:
            user_target.status = "paused"
            await session.flush()
        active_count = (
            await session.execute(
                select(func.count())
                .select_from(UserTarget)
                .where(UserTarget.target_id == target.id, UserTarget.status == "active")
            )
        ).scalar_one()
        stop_session_too = active_count == 0
        if was_active_before or (user_target is None and target.status == "active"):
            await close_user_window_for_target(
                session,
                user.id,
                target.id,
                stop_session_too=stop_session_too,
                allow_legacy_synth=was_active_before,
            )
        if stop_session_too:
            target.status = "paused"
            active_ids = await _request_stop(session, target.id)
        else:
            active_ids = []
        await session.commit()
    log.info(
        "target.stop_requested",
        target_id=str(target_id),
        sessions=len(active_ids),
    )
    return {
        "detail": t("target.stop_requested", lang),
        "stopped_sessions": [str(s) for s in active_ids],
        "already_stopping": len(active_ids) == 0,
    }

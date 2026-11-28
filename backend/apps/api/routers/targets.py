"""Targets CRUD + per-target sessions (spec FR1, FR9, FR13)."""
from __future__ import annotations

import asyncio
import re
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import and_, delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from apps.api.auth import get_current_user
from apps.api.schemas import (
    SessionOut,
    TargetBulkCreate,
    TargetBulkCreateOut,
    TargetCreate,
    TargetDeleteOut,
    TargetOut,
    TargetStopOut,
    TargetUpdate,
)
from packages.core.i18n import t
from packages.core.logging import get_logger
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserRecording,
    UserTarget,
)
from packages.db.session import get_session

router = APIRouter(prefix="/api/v1/targets", tags=["targets"])
log = get_logger("api.targets")

_ACTIVE_SESSION_STATES = ["pending", "claimed", "recording", "finalizing"]

# Mot khoa cho moi target, tuan tu hoa cac yeu cau dung chong len nhau.
#
# Vi sao can: FastAPI chay cac request dong thoi tren CUNG mot event loop, va
# backend nay dung SQLite. Bam Stop cho ba target trong vong mot giay tao ra ba
# transaction ghi chong nhau, cong them cac luot ghi cua worker (heartbeat,
# progress, cap nhat trang thai). SQLite chi cho MOT nguoi ghi tai mot thoi
# diem: nhung nguoi con lai doi den busy_timeout (5s) roi nem "database is
# locked", va request Stop do that bai am tham -- co stop_requested khong bao gio
# duoc ghi, recorder khong bao gio thay yeu cau dung, phien do ket lai.
#
# Tuan tu hoa o day khien ba cu bam thanh ba transaction NOI TIEP nhau, moi cai
# chi mat vai mili giay.
# Dict thường thay WeakValueDictionary: asyncio.Lock không đảm bảo
# weak-referenceable trên mọi phiên bản Python, WeakValueDictionary có thể
# ném TypeError. Refcount trong _stop_waiters đảm bảo key được xóa khi không
# còn ai chờ/giữ — dict không phình trong đời process API.
_stop_locks: dict[UUID, asyncio.Lock] = {}
_stop_waiters: dict[UUID, int] = {}


@asynccontextmanager
async def _stop_lock(target_id: UUID):
    """Mutex theo target + tự dọn key khi hết người dùng.

    setdefault là atomic trên cùng event loop (không có await xen giữa) nên
    2 request đồng thời cùng target không tạo ra 2 Lock khác nhau (race cũ).
    Đếm waiter được tăng synchronously trước await đầu tiên nên không bao giờ
    xóa lock khi vẫn còn coroutine đang chờ nó.
    """
    lock = _stop_locks.setdefault(target_id, asyncio.Lock())
    _stop_waiters[target_id] = _stop_waiters.get(target_id, 0) + 1
    try:
        async with lock:
            yield
    finally:
        remaining = _stop_waiters.get(target_id, 1) - 1
        if remaining <= 0:
            _stop_waiters.pop(target_id, None)
            # Chúng ta vừa release nên lock đang unlocked: xóa an toàn.
            if not lock.locked():
                _stop_locks.pop(target_id, None)
        else:
            _stop_waiters[target_id] = remaining

# A target row is shared by every user watching the same @username, so one user's
# delete can only remove *their* link. What used to leak was the row's *state*:
# "Stop recording" sets status=paused, delete removed only the link, and adding
# the same username reused the row -- so a freshly added target showed up Paused.
# Delete now also removes/wipes the row (_detach_target) and add always revives it
# into a clean, active state (_revive_target).
_TARGET_STATE_RESET = {
    "status": "active",
    "consecutive_failures": 0,
    "last_checked_at": None,
    "last_live_at": None,
}


def _clean_metadata(target: Target) -> dict:
    """Drop per-run scratch keys (stale room id, last error) from metadata.

    A stale room_id is not harmless: the poller passes it to the adapter as a
    resolution shortcut, so a dead room id can make a live creator look offline.
    """
    meta = dict(target.metadata_json or {})
    for key in ("room_id", "last_error"):
        meta.pop(key, None)
    return meta


# Trang thai lam target hien vong "LIVE" tren UI. Mot session "finalizing"
# nghia la stream DA TAT va footage dang upload len archive — khong duoc tinh
# nhu live: truoc day 3 target co session ket "finalizing" (bot bi Telegram
# flood) van sang vong LIVE ca dem trong khi TikTok khong con live.
_LIVE_DISPLAY_STATES = ["pending", "claimed", "recording"]


async def _live_target_ids(session: AsyncSession) -> set[UUID]:
    """Tap hop target_id dang live: co is_live=True trong bang targets HOAC dang co phien ghi hinh hoat dong."""
    session_target_ids = (
        await session.execute(
            select(RecordingSession.target_id).where(
                RecordingSession.status.in_(_LIVE_DISPLAY_STATES)
            )
        )
    ).scalars().all()
    db_live_ids = (
        await session.execute(
            select(Target.id).where(Target.is_live.is_(True))
        )
    ).scalars().all()
    return set(session_target_ids) | set(db_live_ids)


async def _get_platform(session: AsyncSession, code: str, lang: str) -> Platform:
    platform = (
        await session.execute(select(Platform).where(Platform.code == code))
    ).scalar_one_or_none()
    if platform is None or not platform.is_enabled:
        raise HTTPException(status_code=404, detail=t("error.platform_not_found", lang, platform=code))
    return platform


async def _owned_target(
    session: AsyncSession, user: User, target_id: UUID, lang: str
) -> tuple[Target, UserTarget | None]:
    if user.role in ("owner", "admin"):
        stmt = (
            select(Target, UserTarget)
            .outerjoin(
                UserTarget,
                and_(UserTarget.target_id == Target.id, UserTarget.user_id == user.id),
            )
            .where(Target.id == target_id)
        )
        row = (await session.execute(stmt)).first()
        if row is None:
            raise HTTPException(status_code=404, detail=t("error.target_not_found", lang))
        return row[0], row[1]

    stmt = (
        select(Target, UserTarget)
        .join(UserTarget, UserTarget.target_id == Target.id)
        .where(Target.id == target_id, UserTarget.user_id == user.id)
    )
    row = (await session.execute(stmt)).first()
    if row is None:
        raise HTTPException(status_code=404, detail=t("error.target_not_found", lang))
    return row[0], row[1]


async def _request_stop(session: AsyncSession, target_id: UUID) -> list[UUID]:
    """Ask the recorder to wrap up any in-flight session for this target.

    Deleting a target mid-recording must not leave an ffmpeg running for a target
    nobody watches -- and must not throw away the footage taken so far either, so
    this is the same cooperative stop the Stop button uses.
    """
    active_ids = (
        await session.execute(
            select(RecordingSession.id).where(
                RecordingSession.target_id == target_id,
                RecordingSession.status.in_(_ACTIVE_SESSION_STATES),
            )
        )
    ).scalars().all()
    if active_ids:
        now = datetime.now(UTC)
        # Neu session dang finalizing (stream da tat, chi con upload dang kẹt),
        # Stop lap tuc giai phong session de target duoc phep ghi hinh lai.
        await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(active_ids),
                RecordingSession.status == "finalizing",
            )
            .values(
                status="failed",
                phase="failed",
                error_message="stopped by user while finalizing",
                ended_at=now,
            )
        )
        # Voi cac session dang chay (pending, claimed, recording), bao stop hop tac:
        await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id.in_(active_ids),
                RecordingSession.status != "finalizing",
                RecordingSession.stop_requested.is_(False),
            )
            .values(stop_requested=True)
        )
    return list(active_ids)


async def _revive_target(session: AsyncSession, target: Target) -> None:
    """Bring an existing row back to a clean, watched state.

    Adding a target is an explicit "watch this now" intent, so it always wins over
    whatever the row was left in: paused by Stop recording, error after a failure
    streak, or archived by a previous delete.
    """
    for field, value in _TARGET_STATE_RESET.items():
        setattr(target, field, value)
    target.metadata_json = _clean_metadata(target)


async def _detach_target(session: AsyncSession, target: Target) -> tuple[bool, bool]:
    """Remove the target row itself once no user watches it any more.

    Returns ``(purged, archived)``:

    * ``purged`` -- the row was deleted outright. Only possible when nothing
      references it (no recording sessions), because ``recording_sessions.target_id``
      is a NOT NULL foreign key: hard-deleting a target that still has history
      would either fail or orphan the user's recordings.
    * ``archived`` -- it kept recording history, so the row survives for those
      recordings but is wiped of state and moved to the ``archived`` status, which
      the API hides and the poller skips. Re-adding the same username revives it
      as active (see ``_revive_target``).
    """
    remaining = (
        await session.execute(
            select(func.count())
            .select_from(UserTarget)
            .where(UserTarget.target_id == target.id)
        )
    ).scalar_one()
    if remaining:
        return False, False

    session_count = (
        await session.execute(
            select(func.count())
            .select_from(RecordingSession)
            .where(RecordingSession.target_id == target.id)
        )
    ).scalar_one()

    if not session_count:
        await session.delete(target)
        return True, False

    target.status = "archived"
    target.consecutive_failures = 0
    target.last_checked_at = None
    target.last_live_at = None
    target.external_user_id = None
    target.metadata_json = _clean_metadata(target)
    return False, True


async def _purge_recordings(session: AsyncSession, target_id: UUID) -> list[str]:
    """Mark every recording of this target for deletion, Telegram objects included.

    The footage does not live in the database -- the .ts segments sit in the
    Telegram chat -- so dropping rows here would leak storage nobody can reach
    from the UI any more. Rather than duplicating that cleanup, this reuses the
    exact contract of ``DELETE /recordings/{id}``: flip ``recording_files.state``
    to ``"deleting"`` and let the worker delete sweeper do the Telegram work.

    Using the DB row as the trigger is what makes it work in production, where the
    API and the worker are separate containers with separate in-memory queues.

    Rows already ``deleted`` are skipped; rows stuck in ``deleting`` are reset so a
    previously failed attempt becomes eligible again (the sweeper skips rows that
    still carry ``delete_error``).
    """
    ids = (
        await session.execute(
            select(RecordingFile.id)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .where(
                RecordingSession.target_id == target_id,
                RecordingFile.state != "deleted",
            )
        )
    ).scalars().all()
    if not ids:
        return []
    await session.execute(
        update(RecordingFile)
        .where(RecordingFile.id.in_(ids))
        .values(state="deleting", delete_progress_done=0, delete_error=None)
    )
    return [str(i) for i in ids]


async def _enrich_profile(session: AsyncSession, target: Target, platform_row: Platform) -> bool:
    """Dien display_name/avatar_url cho target tu adapter cua platform.

    Best-effort tuyet doi: neu adapter khong ho tro search, mang loi, hay qua
    8 giay thi target van duoc tao binh thuong, chi la khong co avatar. Khong
    bao gio de viec lam dep UI lam hong duoc thao tac chinh.
    """
    try:
        # Import cuc bo de tranh vong lap import giua hai router.
        from apps.api.routers.discovery import get_adapter

        adapter = await get_adapter(session, platform_row)
        if adapter is None:
            return False

        match = None
        # 1. Thu get_profile truc tiep de lay profile nhanh nhat (co the qua worker edge resolver)
        get_prof = getattr(adapter, "get_profile", None)
        if callable(get_prof):
            try:
                match = await asyncio.wait_for(get_prof(target.external_username), timeout=4.0)
            except Exception:
                match = None

        # 2. Neu chua co avatar_url, thu search_profiles
        if match is None or not match.avatar_url:
            try:
                suggestions = await asyncio.wait_for(
                    adapter.search_profiles(target.external_username, 8), timeout=6.0
                )
                wanted = target.external_username.lower()
                found = next(
                    (s for s in suggestions if (s.username or "").lower() == wanted),
                    None,
                )
                if found is not None:
                    if match is None:
                        match = found
                    else:
                        if not match.avatar_url and found.avatar_url:
                            match.avatar_url = found.avatar_url
                        if not match.display_name and found.display_name:
                            match.display_name = found.display_name
            except Exception:
                pass

        if match is None:
            return False
        changed = False
        if match.avatar_url and match.avatar_url != target.avatar_url:
            target.avatar_url = match.avatar_url
            changed = True
        if match.display_name and match.display_name != target.display_name:
            target.display_name = match.display_name
            changed = True
        return changed
    except Exception as exc:  # noqa: BLE001 - co tinh nuot loi
        log.info(
            "target.profile_enrich_failed",
            username=target.external_username,
            err=str(exc),
        )
        return False


_HANDLE_FROM_URL_RE = re.compile(r"/@([A-Za-z0-9_.-]+)")


def _normalize_username(raw: str) -> str:
    """Chuan hoa handle tu @username, username hoac link tiktok.com/@username."""
    val = (raw or "").strip()
    if not val:
        return ""
    m = _HANDLE_FROM_URL_RE.search(val)
    if m:
        val = m.group(1)
    return val.lstrip("@").strip()


async def _enrich_missing_targets_bg(target_ids: list[UUID]) -> None:
    """Chay ngam de nap avatar va display_name cho cac target cu chua co avatar."""
    from packages.db.session import session_scope
    try:
        async with session_scope() as session:
            for idx, tid in enumerate(target_ids):
                if idx > 0:
                    await asyncio.sleep(0.25)
                target = await session.get(Target, tid)
                if target and not target.avatar_url:
                    platform_row = await session.get(Platform, target.platform_id)
                    if platform_row:
                        changed = await _enrich_profile(session, target, platform_row)
                        if changed:
                            await session.commit()
    except Exception as exc:  # noqa: BLE001
        log.warning("targets.bg_enrich_failed", err=str(exc))


def _ensure_writer(user: User) -> User:
    if (getattr(user, "role", None) or "").lower() == "viewer":
        from packages.core.settings import get_settings

        email = (getattr(user, "email", None) or "").strip().lower()
        if email not in get_settings().admin_emails_set:
            raise HTTPException(status_code=403, detail="Forbidden: read-only viewer role")
    return user


@router.post("/bulk", response_model=TargetBulkCreateOut, status_code=201)
async def create_targets_bulk(
    body: TargetBulkCreate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Them hang loat target trong 1 transaction; enrich avatar chay ngam co nhip."""
    _ensure_writer(user)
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

    from packages.core.settings import get_settings

    settings = get_settings()
    quota_limit = int(settings.max_targets_per_user)

    existing_targets_list = (
        await session.execute(
            select(Target).where(
                Target.platform_id == platform.id,
                Target.external_username.in_(usernames),
            )
        )
    ).scalars().all()
    existing_by_name = {t.external_username: t for t in existing_targets_list}

    existing_links_set: set[UUID] = set()
    existing_links_by_tid: dict[UUID, UserTarget] = {}
    if existing_targets_list:
        existing_links = (
            await session.execute(
                select(UserTarget).where(
                    UserTarget.user_id == user.id,
                    UserTarget.target_id.in_([t.id for t in existing_targets_list]),
                )
            )
        ).scalars().all()
        existing_links_by_tid = {ut.target_id: ut for ut in existing_links}
        existing_links_set = set(existing_links_by_tid.keys())

    new_links_needed = sum(
        1 for u in usernames if u not in existing_by_name or existing_by_name[u].id not in existing_links_set
    )
    if quota_limit > 0 and new_links_needed > 0:
        current_count = (
            await session.execute(
                select(func.count()).select_from(UserTarget).where(UserTarget.user_id == user.id)
            )
        ).scalar_one()
        if current_count + new_links_needed > quota_limit:
            raise HTTPException(
                status_code=400,
                detail=f"Target quota exceeded (max {quota_limit} targets per user)",
            )

    quality_val = body.quality_pref.value if body.quality_pref else "source"
    interval_val = body.check_interval_seconds or 60
    pairs: list[tuple[Target, UserTarget]] = []
    created_count = 0
    existing_count = 0
    missing_avatar_ids: list[UUID] = []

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
        else:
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

        if not target.avatar_url or not target.display_name:
            missing_avatar_ids.append(target.id)
        pairs.append((target, link))

    await session.commit()
    if missing_avatar_ids:
        asyncio.create_task(_enrich_missing_targets_bg(missing_avatar_ids))
    live_ids = await _live_target_ids(session)
    return TargetBulkCreateOut(
        created=[
            TargetOut.from_model(t, platform.code, t.id in live_ids, user_target=ut)
            for t, ut in pairs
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
    _ensure_writer(user)
    lang = request.state.lang
    platform = await _get_platform(session, body.platform, lang)
    username = _normalize_username(body.username)
    if not username:
        raise HTTPException(status_code=422, detail=t("error.target_username_required", lang))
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
            avatar_url=body.avatar_url,
            display_name=body.display_name,
        )
        session.add(target)
        await session.flush()
    else:
        # Reusing an existing row must never inherit its old state
        await _revive_target(session, target)
        if body.avatar_url:
            target.avatar_url = body.avatar_url
        if body.display_name:
            target.display_name = body.display_name

    link = await session.get(UserTarget, {"user_id": user.id, "target_id": target.id})
    if link is None:
        from packages.core.settings import get_settings
        settings = get_settings()
        if settings.max_targets_per_user > 0:
            count = (
                await session.execute(
                    select(func.count()).select_from(UserTarget).where(UserTarget.user_id == user.id)
                )
            ).scalar_one()
            if count >= settings.max_targets_per_user:
                raise HTTPException(
                    status_code=400,
                    detail=f"Target quota exceeded (max {settings.max_targets_per_user} targets per user)",
                )
        link = UserTarget(
            user_id=user.id,
            target_id=target.id,
            status="active",
            quality_pref=body.quality_pref.value if body.quality_pref else "best",
            check_interval_seconds=body.check_interval_seconds or 60,
        )
        session.add(link)
    else:
        link.status = "active"
        if body.quality_pref is not None:
            link.quality_pref = body.quality_pref.value
        if body.check_interval_seconds is not None:
            link.check_interval_seconds = body.check_interval_seconds

    if not target.avatar_url or not target.display_name:
        await _enrich_profile(session, target, platform)
    await session.commit()
    live_ids = await _live_target_ids(session)
    return TargetOut.from_model(target, platform.code, target.id in live_ids, user_target=link)


@router.post("/{target_id}/refresh-profile", response_model=TargetOut)
async def refresh_target_profile(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Lay lai avatar/ten hien thi cho mot target da co san."""
    target, user_target = await _owned_target(session, user, target_id, request.state.lang)
    changed = await _enrich_profile(session, target, target.platform)
    if changed:
        await session.commit()
    live_ids = await _live_target_ids(session)
    return TargetOut.from_model(target, target.platform.code, target.id in live_ids, user_target=user_target)


@router.get("", response_model=list[TargetOut])
async def list_targets(
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    if user.role in ("owner", "admin"):
        stmt = (
            select(Target, UserTarget)
            .outerjoin(
                UserTarget,
                and_(UserTarget.target_id == Target.id, UserTarget.user_id == user.id),
            )
            .where(Target.status != "archived")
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

    # Neu co target cu chua co avatar, kich hoat enrich ngam de cap nhat cho lan xem sau
    missing_ids = [t.id for t, _ in rows if not t.avatar_url][:3]
    if missing_ids:
        asyncio.create_task(_enrich_missing_targets_bg(missing_ids))

    return [
        TargetOut.from_model(t, t.platform.code, t.id in live_ids, user_target=ut)
        for t, ut in rows
    ]


@router.get("/{target_id}", response_model=TargetOut)
async def get_target(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    target, user_target = await _owned_target(session, user, target_id, request.state.lang)
    live_ids = await _live_target_ids(session)
    return TargetOut.from_model(target, target.platform.code, target.id in live_ids, user_target=user_target)


@router.patch("/{target_id}", response_model=TargetOut)
async def update_target(
    target_id: UUID,
    body: TargetUpdate,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    _ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)
    if user_target is None:
        user_target = UserTarget(
            user_id=user.id,
            target_id=target.id,
            status=target.status if target.status != "archived" else "active",
            quality_pref="best",
            check_interval_seconds=30,
        )
        session.add(user_target)
        await session.flush()

    if body.enabled is not None:
        user_target.status = "active" if body.enabled else "paused"
        await session.flush()
        if not body.enabled:
            active_count = (
                await session.execute(
                    select(func.count())
                    .select_from(UserTarget)
                    .where(UserTarget.target_id == target.id, UserTarget.status == "active")
                )
            ).scalar_one()
            if active_count == 0:
                target.status = "paused"
                await _request_stop(session, target.id)
        else:
            target.status = "active"
            target.consecutive_failures = 0
            target.metadata_json = _clean_metadata(target)
            target.last_checked_at = None
    if body.quality_pref is not None:
        user_target.quality_pref = body.quality_pref.value
    if body.check_interval_seconds is not None:
        user_target.check_interval_seconds = body.check_interval_seconds
    await session.commit()
    live_ids = await _live_target_ids(session)
    return TargetOut.from_model(target, target.platform.code, target.id in live_ids, user_target=user_target)


@router.delete("/{target_id}", response_model=TargetDeleteOut)
async def delete_target(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Stop watching a target -- and really remove it.

    Multi-tenant isolation:
    1. Removes this user's link to the target (UserTarget).
    2. Removes this user's links to recordings of this target (UserRecording).
    3. Only if nobody else watches it, stops recording and purges files.
    """
    _ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)

    if user_target is not None:
        await session.delete(user_target)
        await session.flush()

    user_rec_ids = (
        await session.execute(
            select(UserRecording.recording_file_id)
            .join(RecordingFile, RecordingFile.id == UserRecording.recording_file_id)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .where(
                RecordingSession.target_id == target_id,
                UserRecording.user_id == user.id,
            )
        )
    ).scalars().all()
    if user_rec_ids:
        await session.execute(
            delete(UserRecording).where(
                UserRecording.user_id == user.id,
                UserRecording.recording_file_id.in_(user_rec_ids),
            )
        )
        await session.flush()

    purged, archived = await _detach_target(session, target)

    stopped = []
    recording_ids = []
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

    await session.commit()

    if recording_ids:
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
    target, _ = await _owned_target(session, user, target_id, request.state.lang)
    rows = (
        await session.execute(
            select(RecordingSession)
            .where(RecordingSession.target_id == target.id)
            .order_by(RecordingSession.created_at.desc())
        )
    ).scalars().all()
    return [SessionOut.from_model(s) for s in rows]


@router.post("/{target_id}/stop", response_model=TargetStopOut)
async def stop_target_recording(
    target_id: UUID,
    request: Request,
    session: AsyncSession = Depends(get_session),
    user: User = Depends(get_current_user),
):
    """Manually stop any in-progress recording for this target *now* for this user.

    In multi-tenant mode, this user's UserTarget is paused. If no other watchers
    remain active, the shared recording session is stopped cleanly.
    """
    _ensure_writer(user)
    lang = request.state.lang
    target, user_target = await _owned_target(session, user, target_id, lang)
    async with _stop_lock(target_id):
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
        if active_count == 0:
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

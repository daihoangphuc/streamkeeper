"""Live poller: walks enabled targets with bounded concurrency, calls each
adapter's check_live, and on an offline->live transition inserts a pending
recording_sessions row. Per-target failure counting drives a circuit breaker.
"""
from __future__ import annotations

import asyncio
import random
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import and_, case, exists, func, or_, select, update
from sqlalchemy.exc import IntegrityError

from packages.adapters.base import ResolvedTarget
from packages.adapters.registry import AdapterRegistry
from packages.core.alerts import record_error
from packages.core.logging import configure_logging, get_logger
from packages.core.metrics import live_checks_total
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc
from packages.db.models import (
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    User,
    UserTarget,
)
from packages.db.session import session_scope

log = get_logger("poller")

_ACTIVE_SESSION_STATES = ["pending", "claimed", "recording", "finalizing"]


def _now() -> datetime:
    return datetime.now(UTC)


_as_utc = as_utc


def _apply_failure_backoff(base: int, failures: int) -> int:
    if failures <= 0:
        return base
    return min(300, base * (2 ** min(failures, 4)))


def _poll_interval_seconds(target: Target, interval_seconds: int | None = None) -> int:
    """Back off per target after adapter failures, capped at five minutes."""
    base = max(1, int(interval_seconds or target.check_interval_seconds))
    failures = max(0, int(getattr(target, "consecutive_failures", 0) or 0))
    return _apply_failure_backoff(base, failures)


def _effective_poll_interval(
    target: Target,
    now: datetime,
    interval_seconds: int | None = None,
    settings=None,
    *,
    has_active_watcher: bool = True,
) -> int | None:
    """Compute effective check interval (seconds), or None to skip polling.

    Applies:
    - Paused throttling (`poller_paused_interval_seconds`, <= 0 skips after first check)
    - Hot/Warm/Cold tiering (`poller_tiered_enabled`) based on `last_live_at`
      when using default intervals so 200+ targets stay responsive without WAF bursts.
    """
    base = max(1, int(interval_seconds or target.check_interval_seconds))
    failures = max(0, int(getattr(target, "consecutive_failures", 0) or 0))
    if settings is None:
        return _poll_interval_seconds(target, interval_seconds)

    default_iv = max(1, int(getattr(settings, "poller_default_interval_seconds", 60)))
    checked_before = target.last_checked_at is not None

    if (target.status == "paused" or not has_active_watcher) and checked_before and base >= default_iv:
        paused_iv = int(getattr(settings, "poller_paused_interval_seconds", 300))
        if paused_iv <= 0:
            return None
        base = max(base, paused_iv)
    elif (
        bool(getattr(settings, "poller_tiered_enabled", True))
        and target.status == "active"
        and failures == 0
        and checked_before
        and base >= default_iv
    ):
        last_live = getattr(target, "last_live_at", None)
        if last_live is not None:
            age_seconds = (now - _as_utc(last_live)).total_seconds()
            if age_seconds <= 86400:
                pass  # Hot: lived within 24h -> keep base (60s)
            elif age_seconds <= 7 * 86400:
                base = max(base, 120)  # Warm: lived within 7d
            else:
                base = max(base, 240)  # Cold: silent > 7d
        else:
            base = max(base, 180)  # Never observed live after initial probe

    return _apply_failure_backoff(base, failures)


def _is_due(
    target: Target,
    now: datetime,
    interval_seconds: int | None = None,
    settings=None,
    *,
    has_active_watcher: bool = True,
) -> bool:
    effective = _effective_poll_interval(
        target, now, interval_seconds, settings, has_active_watcher=has_active_watcher
    )
    if effective is None:
        return False
    return target.last_checked_at is None or (
        now - _as_utc(target.last_checked_at)
    ).total_seconds() >= effective


def _poll_jitter_seconds(interval: int) -> float:
    """Spread a cycle's requests over time without delaying checks by much."""
    return min(5.0, max(0.0, interval * 0.1))


def _check_live_timeout_seconds(settings) -> float:
    """Per-target check_live deadline; a hung adapter must not stall a cycle."""
    try:
        timeout = float(getattr(settings, "poller_check_live_timeout_seconds", 30))
    except (TypeError, ValueError):
        timeout = 30.0
    return max(1.0, min(300.0, timeout))


def _check_live_error_message(exc: BaseException, timeout_seconds: float) -> str:
    if isinstance(exc, TimeoutError):
        return f"check_live timed out after {timeout_seconds:g}s"
    return str(exc) or type(exc).__name__


def _due_cutoff_seconds(user_interval_values, min_target_interval) -> int:
    """Lower bound (seconds) on every target's effective poll interval.

    SQL pre-filter ``last_checked_at IS NULL OR last_checked_at <= now - LB``
    is a superset of the true due set iff LB <= effective interval of every
    target. Proof sketch from _effective_poll_interval:
    - base_i = max(1, user_interval_i or target_interval_i); paused/tiered
      rules only raise base (or skip, which a superset may still include).
    - failure backoff: failures == 0 -> effective = base_after >= base_i;
      failures > 0 -> effective = min(300, base_after * 2^k) >= min(300, base_i).
      So effective_i >= min(300, base_i) in all cases.
    - base_i is either its user interval (when truthy) or its target interval,
      hence base_i >= min(all truthy user intervals, min target interval);
      non-positive values are kept in the min (or fall back to a base of 1),
      which only lowers LB. Clamping LB to [1, 300] preserves LB <= effective.
    Exact due filtering still happens in Python via _is_due.
    """
    candidates: list[float] = []
    for value in user_interval_values or ():
        if value:  # 0/None fall back to the target's own interval
            candidates.append(value)
    if min_target_interval is not None:
        candidates.append(min_target_interval)
    if not candidates:
        return 1
    return max(1, min(300, int(min(candidates))))


async def _reset_target_due(target_id) -> None:
    """Make a target due on the very next tick (after a failed session open)."""
    async with session_scope() as session:
        await session.execute(
            update(Target).where(Target.id == target_id).values(last_checked_at=None)
        )


async def build_registry() -> AdapterRegistry:
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(Platform.code, Platform.adapter_class).where(Platform.is_enabled.is_(True))
            )
        ).all()
    return AdapterRegistry.from_rows([(r[0], r[1]) for r in rows])


async def _flush_checks(results: list[tuple]) -> None:
    """Ghi ket qua check cua CA CHU KY trong mot transaction duy nhat.

    Khi check thanh cong (du live hay offline), neu target truoc do bi loi tam
    thoi (status == 'error') thi tu dong hoi sinh (self-heal) ve 'active'.
    Dong thoi tu dong bo sung avatar_url va display_name neu adapter tra ve
    (dac biet giup cap nhat avatar cho cac target da ton tai tu truoc).

    Each item is ``(id, is_live, avatar_url, display_name)`` or, preferably,
    ``(id, is_live, avatar_url, display_name, previous_is_live)``. The 5th
    element lets the caller pass the value it already loaded, removing one
    SELECT per target per cycle (N+1). The 4-element form is still accepted
    for backwards compatibility (e.g. existing tests) and falls back to a
    single query.
    """
    if not results:
        return
    now = _now()
    unchanged_offline_ids: list[Any] = []
    mutated_items: list[tuple] = []
    for item in results:
        tid, is_live, avatar_url, display_name = item[:4]
        if len(item) >= 9:
            before, prev_status, prev_failures, prev_avatar, prev_display = item[4:9]
            same_avatar = not avatar_url or avatar_url == prev_avatar
            same_name = not display_name or display_name == prev_display
            if (
                not is_live
                and not bool(before)
                and prev_status == "active"
                and int(prev_failures or 0) == 0
                and same_avatar
                and same_name
            ):
                unchanged_offline_ids.append(tid)
                continue
        mutated_items.append(item)

    async with session_scope() as session:
        # 1 single bulk UPDATE per tick for targets that stayed offline with no metadata change.
        for start in range(0, len(unchanged_offline_ids), 500):
            chunk = unchanged_offline_ids[start : start + 500]
            await session.execute(
                update(Target)
                .where(Target.id.in_(chunk))
                .values(last_checked_at=now)
            )

        for item in mutated_items:
            tid, is_live, avatar_url, display_name = item[:4]
            if len(item) > 4:
                before = item[4]
            else:
                before = (await session.execute(select(Target.is_live).where(Target.id == tid))).scalar_one_or_none()
            values: dict[str, Any] = {
                "is_live": is_live,
                "last_checked_at": now,
                "consecutive_failures": 0,
                "status": case((Target.status == "error", "active"), else_=Target.status),
            }
            if is_live:
                values["last_live_at"] = now
            if avatar_url:
                values["avatar_url"] = avatar_url
            if display_name:
                values["display_name"] = display_name

            await session.execute(
                update(Target)
                .where(Target.id == tid)
                .values(**values)
            )
            if before is not None and bool(before) != bool(is_live):
                log.info("target.live_transition", target_id=str(tid), is_live_before=bool(before),
                         is_live_after=bool(is_live), at=now.isoformat())


async def _record_failure(target_id, message: str, threshold: int) -> None:
    async with session_scope() as session:
        target = await session.get(Target, target_id)
        if target is None:
            return
        target.consecutive_failures += 1
        target.last_checked_at = _now()
        target.metadata_json = {**(target.metadata_json or {}), "last_error": message}
        if target.consecutive_failures >= threshold and target.status != "paused":
            target.status = "error"


async def _open_session(target_id, room_id: str | None, title: str | None = None) -> bool:
    """Atomically create a pending session; the partial unique index deduplicates pollers."""
    from packages.db.recording_windows import open_windows_for_session
    from packages.db.storage_routing import pin_session_storage_routing

    clean_title = (title or "").strip()[:300] or None
    try:
        async with session_scope() as session:
            rec_sess = RecordingSession(
                target_id=target_id,
                status="pending",
                room_external_id=room_id,
                title=clean_title,
            )
            session.add(rec_sess)
            await session.flush()
            await open_windows_for_session(session, rec_sess)
            await pin_session_storage_routing(session, rec_sess)
    except IntegrityError as exc:
        async with session_scope() as session:
            existing = (
                await session.execute(
                    select(RecordingSession.id).where(
                        RecordingSession.target_id == target_id,
                        RecordingSession.status.in_(_ACTIVE_SESSION_STATES),
                    )
                )
            ).scalar_one_or_none()
        if existing is not None:
            log.info("session.already_active", target_id=str(target_id))
            return False
        raise exc
    log.info("session.opened", target_id=str(target_id))
    from apps.worker.queue import notify_session_opened
    from apps.worker.smol_autowake import notify_smol_wake_needed

    # A-R2: recorder claim loop shares this process/event loop; wake it now
    # instead of letting it sleep out the 8s idle poll.
    notify_session_opened()
    notify_smol_wake_needed()
    return True


async def poll_cycle(registry: AdapterRegistry, settings) -> None:
    now = _now()
    async with session_scope() as session:
        # Only poll targets somebody with an active, non-expired plan actually watches.
        # Expired 7-day trials and expired paid plans immediately stop triggering
        # live checks & recordings while keeping shared targets running for any
        # other entitled user watching the same channel.
        admin_emails = getattr(settings, "admin_emails_set", frozenset())
        is_privileged_user = (
            or_(
                func.lower(User.role).in_(("owner", "admin")),
                func.lower(User.email).in_(admin_emails),
            )
            if admin_emails
            else func.lower(User.role).in_(("owner", "admin"))
        )
        trial_enforced = bool(getattr(settings, "free_trial_enforced", True))
        entitled_clauses = [
            is_privileged_user,
            func.lower(User.plan_tier) == "unlimited",
            User.plan_expires_at.is_(None),
            User.plan_expires_at > now,
        ]
        if not trial_enforced:
            entitled_clauses.append(
                or_(User.plan_tier.is_(None), func.lower(User.plan_tier) == "free")
            )
        entitled_user = and_(
            or_(User.is_suspended.is_(False), is_privileged_user),
            or_(*entitled_clauses),
        )
        watched = exists(
            select(1)
            .select_from(UserTarget)
            .join(User, User.id == UserTarget.user_id)
            .where(UserTarget.target_id == Target.id, entitled_user)
        )

        active_watcher_subq = exists(
            select(1)
            .select_from(UserTarget)
            .join(User, User.id == UserTarget.user_id)
            .where(
                UserTarget.target_id == Target.id,
                or_(UserTarget.status == "active", UserTarget.status.is_(None)),
                entitled_user,
            )
        )
        active_watched_target_ids = set(
            (
                await session.execute(
                    select(Target.id).where(active_watcher_subq)
                )
            ).scalars().all()
        )
        # check_interval_seconds is stored on UserTarget. A target can be
        # shared across users, so use the shortest requested interval while
        # polling once for everyone. Aggregate in one query instead of doing
        # a per-target lookup in the cycle.
        user_intervals = dict(
            (
                await session.execute(
                    select(
                        UserTarget.target_id,
                        func.min(UserTarget.check_interval_seconds),
                    )
                    .join(User, User.id == UserTarget.user_id)
                    .where(
                        or_(UserTarget.status == "active", UserTarget.status.is_(None)),
                        entitled_user,
                    )
                    .group_by(UserTarget.target_id)
                )
            ).all()
        )
        # SQL due pre-filter (superset, xem _due_cutoff_seconds): chi nap
        # target co the due, thay vi toan bo target moi tick. Loc chinh xac
        # van o _is_due ben duoi. metadata_json van duoc nap vi handle can
        # room_id tu do; defer cot se gay lazy-load loi trong async session
        # sau khi session dong, nen khong defer -- so dong nap gio da gioi
        # han boi pre-filter + max_batch o tang Python.
        min_target_interval = (
            await session.execute(
                select(func.min(Target.check_interval_seconds)).where(
                    Target.status.in_(("active", "paused", "error")), watched
                )
            )
        ).scalar_one_or_none()
        due_lb_seconds = _due_cutoff_seconds(
            user_intervals.values(), min_target_interval
        )
        due_cutoff = now - timedelta(seconds=due_lb_seconds)
        targets = (
            await session.execute(
                select(Target).where(
                    Target.status.in_(("active", "paused", "error")),
                    watched,
                    or_(
                        Target.last_checked_at.is_(None),
                        Target.last_checked_at <= due_cutoff,
                    ),
                )
            )
        ).scalars().all()
        # Tu dong giai phong phien stale truoc khi doc active_ids:
        # Nguong phai >= 2x recorder_orphan_stale_seconds (toi thieu 180s) de khong
        # chay dua voi recover_orphans (mac dinh 90s) khi recorder restart binh thuong.
        stale_secs = max(
            180, int(getattr(settings, "recorder_orphan_stale_seconds", 90)) * 2
        )
        stale_cutoff = now - timedelta(seconds=stale_secs)
        # A session that already has a master RecordingFile must never be
        # reaped to failed (terminal CAS may have been lost; salvage/
        # finalize close it out). finishing/salvaging phases are owned by
        # finish-job/salvage leases, not by these reapers.
        has_recording_file = exists(
            select(RecordingFile.id).where(
                RecordingFile.session_id == RecordingSession.id,
                or_(
                    RecordingFile.storage_key.like("%/index.m3u8"),
                    RecordingFile.format == "mp4",
                ),
            )
        )
        stale_conds = [
            RecordingSession.status.in_(("claimed", "recording")),
            ~has_recording_file,
            or_(
                RecordingSession.phase.is_(None),
                RecordingSession.phase.not_in(("finishing", "salvaging")),
            ),
            or_(
                RecordingSession.heartbeat_at.is_(None),
                RecordingSession.heartbeat_at < stale_cutoff,
            ),
        ]
        # Skip the write entirely when nothing matches. With stable 1-3 targets
        # this is 0 rows on every 60s cycle, but an UPDATE still opens a write
        # transaction + WAL entry on SQLite (~2880 no-op writes/day avoided).
        if (
            await session.execute(
                select(RecordingSession.id).where(*stale_conds).limit(1)
            )
        ).first() is not None:
            stale_res = await session.execute(
                update(RecordingSession)
                .where(*stale_conds)
                .values(
                    status="failed",
                    phase="failed",
                    error_message=f"stale worker timeout: no heartbeat in {stale_secs}s",
                    ended_at=now,
                )
            )
            if stale_res.rowcount:
                log.warning("poller.reaped_stale_sessions", count=stale_res.rowcount)

        # Tu dong giai phong phien 'finalizing' bi ket (khong co cap nhat tien do > 15 phut):
        # Do Telegram flood wait hoac worker bi kill giua chung, phien ket o 'finalizing'
        # se khoa target vinh vien khien target khong the ghi hinh buoi live moi.
        # NGOẠI LỆ: phase="retrying" hoặc error flood-wait là pause có chủ đích
        # của finalize (retry tới 12h). Poller giật thành failed ở đây sẽ bắn
        # webhook RECORDING_FAILED sớm + resurrect state machine rối.
        finalizing_cutoff = now - timedelta(minutes=15)
        finalizing_conds = [
            RecordingSession.status == "finalizing",
            # NULL-safe: phase/error_message đều nullable; `NULL != x`
            # trong SQL cho ra NULL (= FALSE ở WHERE) nên phải OR thêm
            # IS NULL, nếu không reaper không bao giờ match session thường.
            or_(
                RecordingSession.phase.is_(None),
                RecordingSession.phase.not_in(("retrying", "finishing", "salvaging")),
            ),
            ~has_recording_file,
            or_(
                RecordingSession.error_message.is_(None),
                ~RecordingSession.error_message.ilike("%flood wait%"),
            ),
            or_(
                RecordingSession.ended_at.is_(None),
                RecordingSession.ended_at < finalizing_cutoff,
            ),
            or_(
                RecordingSession.progress_updated_at.is_(None),
                RecordingSession.progress_updated_at < finalizing_cutoff,
            ),
        ]
        # Same no-op-write guard as the stale reaper above.
        if (
            await session.execute(
                select(RecordingSession.id).where(*finalizing_conds).limit(1)
            )
        ).first() is not None:
            stale_fin = await session.execute(
                update(RecordingSession)
                .where(*finalizing_conds)
                .values(
                    status="failed",
                    phase="failed",
                    error_message="stale finalizing timeout (>15m): freed for active live streams",
                    ended_at=now,
                )
            )
            if stale_fin.rowcount:
                log.warning("poller.reaped_stale_finalizing_sessions", count=stale_fin.rowcount)

        # Hard cap 24h cho ca phien finalizing dang phase="retrying"/flood-wait
        # (khop RETAINED_MAX_AGE_SECONDS=24h cua edge worker) de mot node chet han
        # khong bao gio khoa target vinh vien.
        retrying_hard_cutoff = now - timedelta(hours=24)
        retrying_hard_conds = [
            RecordingSession.status == "finalizing",
            ~has_recording_file,
            RecordingSession.ended_at.is_not(None),
            RecordingSession.ended_at < retrying_hard_cutoff,
            or_(
                RecordingSession.progress_updated_at.is_(None),
                RecordingSession.progress_updated_at < retrying_hard_cutoff,
            ),
        ]
        if (
            await session.execute(
                select(RecordingSession.id).where(*retrying_hard_conds).limit(1)
            )
        ).first() is not None:
            hard_fin = await session.execute(
                update(RecordingSession)
                .where(*retrying_hard_conds)
                .values(
                    status="failed",
                    phase="failed",
                    error_message="abandoned retrying finalizing session (>24h): freed for active live streams",
                    ended_at=now,
                )
            )
            if hard_fin.rowcount:
                log.warning("poller.reaped_abandoned_retrying_sessions", count=hard_fin.rowcount)

        active_ids = set(
            (
                await session.execute(
                    select(RecordingSession.target_id).where(
                        RecordingSession.status.in_(_ACTIVE_SESSION_STATES)
                    )
                )
            ).scalars().all()
        )
        recording_ids = set(
            (
                await session.execute(
                    select(RecordingSession.target_id).where(
                        RecordingSession.status.in_(("claimed", "recording"))
                    )
                )
            ).scalars().all()
        )

    sem = asyncio.Semaphore(settings.poller_max_concurrency)
    checks: list[tuple] = []
    # active_ids duoc nhieu handle dung chung: danh dau "dang mo" duoi lock
    # truoc khi mo de hai handle cung cycle khong mo trung mot target.
    # Partial unique index + IntegrityError trong _open_session la luoi cuoi.
    open_lock = asyncio.Lock()
    check_timeout = _check_live_timeout_seconds(settings)

    async def _record_failure_isolated(target_id, message: str) -> None:
        try:
            await _record_failure(
                target_id, message, settings.poller_circuit_breaker_threshold
            )
        except Exception as exc:  # noqa: BLE001
            log.error(
                "poller.record_failure_failed", target_id=str(target_id), err=str(exc)
            )

    async def handle(target: Target) -> None:
        # Moi loi cua mot target phai dung o target do: khong duoc lam hong
        # ca cycle hay chan cac target khac (gather return_exceptions la
        # luoi thu hai).
        try:
            # Jitter phai nam NGOAI semaphore. Truoc day no o ben trong, nghia la
            # mot slot concurrency bi giu suot thoi gian ngu ma khong lam gi ca --
            # voi poller_max_concurrency=3 thi trung binh ~25% nang luc bi dot bo.
            interval = user_intervals.get(target.id, target.check_interval_seconds)
            await asyncio.sleep(
                random.uniform(0, _poll_jitter_seconds(_poll_interval_seconds(target, interval)))
            )  # spread requests and avoid a synchronized burst
            async with sem:
                platform_code = target.platform.code
                adapter = registry.get(platform_code)
                if adapter is None:
                    # Ghi failure de last_checked_at/backoff tien len, tranh
                    # target khong adapter due moi tick chiem batch vinh vien.
                    log.warning(
                        "poller.no_adapter",
                        target_id=str(target.id),
                        platform=platform_code,
                    )
                    await _record_failure_isolated(
                        target.id, f"no adapter for platform {platform_code}"
                    )
                    return
                resolved = ResolvedTarget(
                    platform_code=platform_code,
                    external_username=target.external_username,
                    external_user_id=target.external_user_id,
                    room_id=(target.metadata_json or {}).get("room_id"),
                )
                try:
                    status = await asyncio.wait_for(
                        adapter.check_live(resolved), timeout=check_timeout
                    )
                except Exception as exc:  # noqa: BLE001 -- AdapterError + timeout: identical handling
                    live_checks_total.labels(platform=platform_code, result="error").inc()
                    await _record_failure_isolated(
                        target.id, _check_live_error_message(exc, check_timeout)
                    )
                    return
                live_checks_total.labels(
                    platform=platform_code, result="live" if status.is_live else "offline"
                ).inc()
                # Pass existing fields so _flush_checks can batch unchanged offline checks in 1 UPDATE.
                check_result = (
                    target.id,
                    status.is_live,
                    status.avatar_url,
                    status.display_name,
                    target.is_live,
                    target.status,
                    target.consecutive_failures,
                    target.avatar_url,
                    target.display_name,
                )
                # Chi tu dong mo recording session khi target dang "active" hoac "error"
                # (vi sau chu ky nay target "error" da check thanh cong se duoc tu phuc hoi ve "active").
                # Neu target dang "paused" (nguoi dung tam dung), he thong van theo doi
                # dung trang thai live thuc te nhung khong tu y mo session ghi hinh.
                should_open = (
                    status.is_live
                    and target.status in ("active", "error")
                    and target.id in active_watched_target_ids
                )
                if should_open:
                    async with open_lock:
                        if target.id in active_ids:
                            should_open = False
                        else:
                            active_ids.add(target.id)
                if not should_open:
                    checks.append(check_result)
                    return
                # Mo session ngay khi thay live (khong doi ca cycle xong):
                # flush check cua chinh target nay truoc, roi mo trong
                # transaction rieng cua _open_session. Loi o day khong chan
                # target khac; neu mo that bai thi reset last_checked_at de
                # tick sau thu lai ngay, khong mat luot live.
                try:
                    await _flush_checks([check_result])
                except Exception as exc:  # noqa: BLE001
                    # Van thu mo session: ghi hinh quan trong hon viec cap
                    # nhat last_checked_at; neu DB hong thi _open_session se
                    # loi va duong reset ben duoi xu ly.
                    log.error(
                        "poller.flush_before_open_failed",
                        target_id=str(target.id),
                        err=str(exc),
                    )
                try:
                    await _open_session(target.id, status.room_id, status.title)
                except Exception as exc:  # noqa: BLE001
                    log.error(
                        "poller.open_session_failed",
                        target_id=str(target.id),
                        err=str(exc),
                    )
                    try:
                        await _reset_target_due(target.id)
                    except Exception as reset_exc:  # noqa: BLE001
                        log.error(
                            "poller.reset_due_failed",
                            target_id=str(target.id),
                            err=str(reset_exc),
                        )
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.error(
                "poller.handle_error", target_id=str(target.id), err=str(exc)
            )

    skip_active = bool(getattr(settings, "poller_skip_active_sessions", True))
    due = [
        t for t in targets
        if not (skip_active and t.id in recording_ids)
        and _is_due(
            t,
            now,
            user_intervals.get(t.id, t.check_interval_seconds),
            settings,
            has_active_watcher=t.id in active_watched_target_ids,
        )
    ]
    due.sort(
        key=lambda t: (
            t.last_checked_at is not None,
            _as_utc(t.last_checked_at) if t.last_checked_at is not None else now,
        )
    )
    max_batch = int(getattr(settings, "poller_max_batch_per_tick", 40))
    if max_batch > 0 and len(due) > max_batch:
        due = due[:max_batch]
    results = await asyncio.gather(
        *(handle(t) for t in due), return_exceptions=True
    )
    for result in results:
        if isinstance(result, BaseException) and not isinstance(
            result, asyncio.CancelledError
        ):
            log.error("poller.handle_unhandled", err=str(result))
    # Mot transaction cho phan con lai cua chu ky; cac target live da mo
    # session duoc flush rieng trong handle. Flush loi khong duoc lam hong
    # cycle: last_checked_at chua cap nhat thi tick sau check lai la an toan.
    try:
        await _flush_checks(checks)
    except Exception as exc:  # noqa: BLE001
        log.error("poller.flush_checks_failed", err=str(exc), count=len(checks))


async def run() -> None:
    configure_logging()
    settings = get_settings()
    registry = await build_registry()
    log.info("poller.start", platforms=registry.codes())
    try:
        while True:
            try:
                await poll_cycle(registry, settings)
            except Exception as exc:  # noqa: BLE001
                record_error("poller", exc)
                log.error("poller.cycle_error", err=str(exc))
            tick = max(
                1.0,
                float(
                    getattr(
                        settings,
                        "poller_tick_seconds",
                        getattr(settings, "poller_default_interval_seconds", 60),
                    )
                ),
            )
            await asyncio.sleep(tick)
    finally:
        await registry.close()


if __name__ == "__main__":
    from packages.core.signals import run_with_graceful_shutdown

    asyncio.run(run_with_graceful_shutdown(run))

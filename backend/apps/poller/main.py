"""Live poller: walks enabled targets with bounded concurrency, calls each
adapter's check_live, and on an offline->live transition inserts a pending
recording_sessions row. Per-target failure counting drives a circuit breaker.
"""
from __future__ import annotations

import asyncio
import random
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import case, exists, func, or_, select, update
from sqlalchemy.exc import IntegrityError

from packages.adapters.base import ResolvedTarget
from packages.adapters.registry import AdapterRegistry
from packages.core.logging import configure_logging, get_logger
from packages.core.metrics import live_checks_total
from packages.core.settings import get_settings
from packages.db.models import Platform, RecordingSession, Target, UserTarget
from packages.db.session import session_scope

log = get_logger("poller")

_ACTIVE_SESSION_STATES = ["pending", "claimed", "recording", "finalizing"]


def _now() -> datetime:
    return datetime.now(UTC)


def _as_utc(value: datetime) -> datetime:
    """Normalize SQLite's naive values and PostgreSQL TIMESTAMPTZ to UTC."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _is_due(target: Target, now: datetime, interval_seconds: int | None = None) -> bool:
    return target.last_checked_at is None or (
        now - _as_utc(target.last_checked_at)
    ).total_seconds() >= _poll_interval_seconds(target, interval_seconds)


def _poll_interval_seconds(target: Target, interval_seconds: int | None = None) -> int:
    """Back off per target after adapter failures, capped at five minutes."""
    base = max(1, int(interval_seconds or target.check_interval_seconds))
    failures = max(0, int(getattr(target, "consecutive_failures", 0) or 0))
    if failures == 0:
        return base
    return min(300, base * (2 ** min(failures, 4)))


def _poll_jitter_seconds(interval: int) -> float:
    """Spread a cycle's requests over time without delaying checks by much."""
    return min(5.0, max(0.0, interval * 0.1))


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
    async with session_scope() as session:
        for item in results:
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


async def _open_session(target_id, room_id: str | None) -> bool:
    """Atomically create a pending session; the partial unique index deduplicates pollers."""
    try:
        async with session_scope() as session:
            session.add(
                RecordingSession(target_id=target_id, status="pending", room_external_id=room_id)
            )
            await session.flush()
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
    return True


async def poll_cycle(registry: AdapterRegistry, settings) -> None:
    now = _now()
    async with session_scope() as session:
        # Only poll targets somebody actually watches. Without the EXISTS a
        # target that every user removed (but which keeps recording history, so
        # the row survives) would still be polled -- and would still open new
        # recording sessions for a stream nobody asked for.
        watched = exists().where(UserTarget.target_id == Target.id)
        targets = (
            await session.execute(
                select(Target).where(Target.status.in_(("active", "paused", "error")), watched)
            )
        ).scalars().all()

        active_watcher_subq = exists().where(
            UserTarget.target_id == Target.id,
            or_(UserTarget.status == "active", UserTarget.status.is_(None)),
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
                    ).group_by(UserTarget.target_id)
                )
            ).all()
        )
        # Tu dong giai phong phien stale (khong co heartbeat > 60s) truoc khi doc active_ids:
        # Neu mot worker (master hoac edge) bi killed ma khong bao cao finish, phien se bi ket
        # o 'claimed' hoac 'recording' khien poller tu choi ghi tiep du streamer van dang live.
        stale_cutoff = now - timedelta(seconds=60)
        stale_conds = [
            RecordingSession.status.in_(("claimed", "recording")),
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
                    error_message="stale worker timeout: no heartbeat in 60s",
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
                RecordingSession.phase != "retrying",
            ),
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

        active_ids = set(
            (
                await session.execute(
                    select(RecordingSession.target_id).where(
                        RecordingSession.status.in_(_ACTIVE_SESSION_STATES)
                    )
                )
            ).scalars().all()
        )

    sem = asyncio.Semaphore(settings.poller_max_concurrency)
    checks: list[tuple] = []
    to_open: list[tuple[object, str | None]] = []

    async def handle(target: Target) -> None:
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
                return
            resolved = ResolvedTarget(
                platform_code=platform_code,
                external_username=target.external_username,
                external_user_id=target.external_user_id,
                room_id=(target.metadata_json or {}).get("room_id"),
            )
            try:
                status = await adapter.check_live(resolved)
            except Exception as exc:  # noqa: BLE001 -- includes AdapterError; identical handling
                live_checks_total.labels(platform=platform_code, result="error").inc()
                await _record_failure(target.id, str(exc), settings.poller_circuit_breaker_threshold)
                return
            live_checks_total.labels(
                platform=platform_code, result="live" if status.is_live else "offline"
            ).inc()
            # Pass the is_live value already loaded on `target` so _flush_checks
            # does not re-query it for every target (N+1 removed).
            checks.append((target.id, status.is_live, status.avatar_url, status.display_name, target.is_live))
            # Chi tu dong mo recording session khi target dang "active" hoac "error"
            # (vi sau chu ky nay target "error" da check thanh cong se duoc tu phuc hoi ve "active").
            # Neu target dang "paused" (nguoi dung tam dung), he thong van theo doi
            # dung trang thai live thuc te nhung khong tu y mo session ghi hinh.
            if (
                status.is_live
                and target.status in ("active", "error")
                and target.id in active_watched_target_ids
                and target.id not in active_ids
            ):
                to_open.append((target.id, status.room_id))

    due = [
        t for t in targets
        if _is_due(t, now, user_intervals.get(t.id, t.check_interval_seconds))
    ]
    await asyncio.gather(*(handle(t) for t in due))
    # Mot transaction cho ca chu ky thay vi mot transaction moi target.
    await _flush_checks(checks)
    # Mo session van phai tach rieng: _open_session dua vao IntegrityError cua
    # partial unique index de chong trung, nen no can transaction cua rieng no.
    for target_id, room_id in to_open:
        await _open_session(target_id, room_id)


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
                log.error("poller.cycle_error", err=str(exc))
            await asyncio.sleep(settings.poller_default_interval_seconds)
    finally:
        await registry.close()


if __name__ == "__main__":
    asyncio.run(run())

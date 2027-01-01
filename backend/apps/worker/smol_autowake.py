"""On-demand Auto-Wake, Active-Recording Keepalive, and Idle Auto-Stop for Smol Machines.

Solves Smol Cloud Standard plan's ~30-minute inactivity auto-stop for outbound-only
Edge Worker containers:
  1. Sleep at $0/hr when Tier 1 (VPS) & Tier 2 (free PaaS) handle all traffic.
  2. Auto-wake (< 1s via `POST /v1/machines/{id}/start`) immediately when overflow
     pending jobs exceed online Tier 1+2 free capacity (or remain unclaimed > 8s).
  3. Active-recording keepalive (`POST /v1/machines/{id}/exec` `["true"]` every 15m)
     only while the Smol node holds `claimed`/`recording`/`finalizing` sessions so
     long livestreams are NEVER interrupted at the 30-minute inactivity mark.
  4. Early idle auto-stop (`POST /v1/machines/{id}/stop`) after 10 minutes of zero
     active sessions and zero pending jobs to save ~66% of idle base charges.
  5. HTTP 402 credit-depleted circuit breaker disables wake delays immediately so
     the Main VPS local recorder falls back with zero latency once credits hit $0.
"""
from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import func, select

from apps.api.routers._node_scheduler import (
    TIER_SMOL_CLOUD,
    classify_node_tier,
    is_smol_worker_node,
)
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.core.timeutil import as_utc, utc_now
from packages.db.models import RecordingSession, WorkerNode
from packages.db.session import session_scope

log = get_logger("smol_autowake")

SMOL_STANDBY_WAKE_GRACE_SECONDS = 15
_MACHINE_CACHE_TTL_SECONDS = 60.0
_IDLE_LOOP_SLEEP_SECONDS = 15.0
_ACTIVE_LOOP_SLEEP_SECONDS = 5.0
_SLUG_NON_ALNUM_RE = re.compile(r"[^a-z0-9-]+")


def sanitize_smol_machine_name(raw_name: str) -> str:
    slug = _SLUG_NON_ALNUM_RE.sub("-", (raw_name or "").strip().lower()).strip("-")[:63].strip("-")
    return slug or "streamkeeper-edge"


def _is_allowed_smol_api_url(raw_url: str) -> bool:
    parsed = urlparse((raw_url or "").strip())
    if parsed.scheme == "https" and parsed.hostname:
        return True
    if parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1"):
        return True
    return False


def _parse_machine_list_payload(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        for key in ("machines", "data", "items"):
            nested = payload.get(key)
            if isinstance(nested, list):
                return [item for item in nested if isinstance(item, dict)]
    return []


class SmolCreditDepletedError(RuntimeError):
    """Raised when Smol Cloud returns HTTP 402 Payment Required (credit balance exhausted)."""


@dataclass(frozen=True, slots=True)
class SmolMachineRecord:
    machine_id: str
    name: str
    state: str


class SmolCloudClient:
    """Minimal async REST client for Smol Cloud (`https://api.smolmachines.com`)."""

    def __init__(
        self,
        api_key: str,
        base_url: str = "https://api.smolmachines.com",
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        clean_base = (base_url or "https://api.smolmachines.com").strip().rstrip("/")
        if not _is_allowed_smol_api_url(clean_base):
            raise ValueError(f"Unsafe SMOL_CLOUD_API_URL: {clean_base!r}")
        self._api_key = api_key.strip()
        self._base_url = clean_base
        self._client = httpx.AsyncClient(
            base_url=clean_base,
            headers={
                "Authorization": f"Bearer {self._api_key}",
                "Accept": "application/json",
            },
            timeout=httpx.Timeout(15.0, connect=8.0),
            follow_redirects=False,
            transport=transport,
        )
        self._cache: dict[str, SmolMachineRecord] = {}
        self._cache_at: float = 0.0

    async def close(self) -> None:
        await self._client.aclose()

    def invalidate_cache(self) -> None:
        self._cache_at = 0.0

    def _raise_if_credit_depleted(self, resp: httpx.Response) -> None:
        if resp.status_code == 402:
            raise SmolCreditDepletedError("Smol Cloud credit balance exhausted (HTTP 402)")

    async def list_machines(self, *, force_refresh: bool = False) -> dict[str, SmolMachineRecord]:
        now_mono = time.monotonic()
        if (
            not force_refresh
            and self._cache
            and (now_mono - self._cache_at) < _MACHINE_CACHE_TTL_SECONDS
        ):
            return dict(self._cache)

        resp = await self._client.get("/v1/machines")
        self._raise_if_credit_depleted(resp)
        resp.raise_for_status()
        items = _parse_machine_list_payload(resp.json())
        mapping: dict[str, SmolMachineRecord] = {}
        for item in items:
            mid = str(item.get("id") or "").strip()
            name = str(item.get("name") or "").strip().lower()
            state = str(item.get("state") or item.get("status") or "").strip().lower()
            if mid and name:
                mapping[name] = SmolMachineRecord(machine_id=mid, name=name, state=state)
        self._cache = mapping
        self._cache_at = now_mono
        return dict(mapping)

    async def _resolve_machine(
        self, machine_name: str, *, force_refresh: bool = False
    ) -> SmolMachineRecord | None:
        slug = sanitize_smol_machine_name(machine_name)
        machines = await self.list_machines(force_refresh=force_refresh)
        rec = machines.get(slug)
        if rec is None and not force_refresh:
            machines = await self.list_machines(force_refresh=True)
            rec = machines.get(slug)
        return rec

    async def _post_machine_action(
        self,
        machine_name: str,
        action_suffix: str,
        payload: dict[str, Any] | None = None,
    ) -> bool:
        for attempt in range(2):
            rec = await self._resolve_machine(machine_name, force_refresh=(attempt > 0))
            if rec is None:
                log.debug("smol_autowake.machine_not_found", machine_name=machine_name)
                return False
            resp = await self._client.post(
                f"/v1/machines/{rec.machine_id}/{action_suffix}",
                json=payload if payload is not None else {},
            )
            self._raise_if_credit_depleted(resp)
            if resp.status_code == 404 and attempt == 0:
                # Machine ID rotated (e.g. GitHub Actions redeployed with a new mach-* ID).
                self.invalidate_cache()
                continue
            if 200 <= resp.status_code < 300 or resp.status_code == 409:
                return True
            log.warning(
                "smol_autowake.action_http_error",
                machine_name=machine_name,
                action=action_suffix,
                status_code=resp.status_code,
            )
            return False
        return False

    async def start_machine(self, machine_name: str) -> bool:
        ok = await self._post_machine_action(machine_name, "start")
        if ok:
            self.invalidate_cache()
        return ok

    async def stop_machine(self, machine_name: str) -> bool:
        ok = await self._post_machine_action(machine_name, "stop")
        if ok:
            self.invalidate_cache()
        return ok

    async def exec_keepalive(self, machine_name: str) -> bool:
        return await self._post_machine_action(
            machine_name,
            "exec",
            payload={"command": ["true"]},
        )


@dataclass(slots=True)
class SmolTickResult:
    woken: list[str]
    keepalived: list[str]
    stopped_idle: list[str]
    credit_depleted: bool = False
    has_standby_nodes: bool = False


class SmolAutoWakeController:
    """Stateful coordinator for Smol overflow wake, active keepalive, and idle auto-stop."""

    def __init__(self) -> None:
        self._last_wake_at: dict[str, float] = {}
        self._last_keepalive_at: dict[str, float] = {}
        self._idle_since: dict[str, float] = {}
        self._credit_backoff_until: float = 0.0
        self._has_known_smol_nodes: bool = False
        self._wake_event: asyncio.Event | None = None

    def reset_state(self) -> None:
        self._last_wake_at.clear()
        self._last_keepalive_at.clear()
        self._idle_since.clear()
        self._credit_backoff_until = 0.0
        self._has_known_smol_nodes = False
        self._wake_event = None

    def _get_or_create_event(self) -> asyncio.Event:
        if self._wake_event is None:
            self._wake_event = asyncio.Event()
        return self._wake_event

    def notify_wake_needed(self) -> None:
        if self._wake_event is not None:
            self._wake_event.set()

    def is_credit_depleted(self, now_mono: float | None = None) -> bool:
        ts = time.monotonic() if now_mono is None else now_mono
        return self._credit_backoff_until > ts

    def has_standby_capacity(self, now_mono: float | None = None) -> bool:
        settings = get_settings()
        if not (settings.smol_cloud_api_key or "").strip():
            return False
        if self.is_credit_depleted(now_mono=now_mono):
            return False
        explicit_names = [
            m.strip() for m in (settings.smol_cloud_machines or "").split(",") if m.strip()
        ]
        return bool(explicit_names) or self._has_known_smol_nodes

    async def run_tick(
        self,
        client: SmolCloudClient,
        *,
        now_mono: float | None = None,
    ) -> SmolTickResult:
        settings = get_settings()
        ts = time.monotonic() if now_mono is None else now_mono
        now_utc = utc_now()
        timeout_s = max(10, int(settings.edge_node_heartbeat_timeout_seconds or 45))
        online_cutoff = now_utc - timedelta(seconds=timeout_s)

        woken: list[str] = []
        keepalived: list[str] = []
        stopped_idle: list[str] = []

        if self.is_credit_depleted(now_mono=ts):
            return SmolTickResult(
                woken=woken,
                keepalived=keepalived,
                stopped_idle=stopped_idle,
                credit_depleted=True,
                has_standby_nodes=False,
            )

        explicit_machines = [
            sanitize_smol_machine_name(m)
            for m in (settings.smol_cloud_machines or "").split(",")
            if m.strip()
        ]

        async with session_scope() as db:
            all_nodes = (await db.execute(select(WorkerNode))).scalars().all()
            pending_rows = (
                await db.execute(
                    select(RecordingSession.created_at)
                    .where(
                        RecordingSession.status == "pending",
                        RecordingSession.stop_requested.is_(False),
                    )
                    .order_by(RecordingSession.created_at)
                )
            ).all()
            active_rows = (
                await db.execute(
                    select(RecordingSession.worker_id, func.count(RecordingSession.id))
                    .where(
                        RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                        RecordingSession.worker_id.is_not(None),
                    )
                    .group_by(RecordingSession.worker_id)
                )
            ).all()

        active_by_worker: dict[str, int] = {
            str(wid): int(cnt) for wid, cnt in active_rows if wid
        }
        pending_count = len(pending_rows)
        oldest_pending_age = 0.0
        if pending_rows and pending_rows[0][0] is not None:
            created = as_utc(pending_rows[0][0])
            if created is not None:
                oldest_pending_age = max(0.0, (now_utc - created).total_seconds())

        free_higher_tier_slots = 0
        free_online_smol_slots = 0
        online_smol_nodes: list[tuple[str, str, int, int]] = []  # (node_name, slug, max_slots, active)
        standby_smol_nodes: list[tuple[str, str, int]] = []  # (node_name, slug, max_slots)
        known_slugs: set[str] = set()

        for node in all_nodes:
            last_hb = as_utc(node.last_heartbeat_at)
            is_online = bool(last_hb and last_hb >= online_cutoff)
            tier = classify_node_tier(node.node_name, node.hostname, node.system_info, admin_tier=getattr(node, "admin_tier", None))
            max_slots = max(1, int(node.max_slots or 1))
            active_cnt = active_by_worker.get(node.node_name, 0)
            is_smol = tier == TIER_SMOL_CLOUD or is_smol_worker_node(
                node.node_name, node.hostname, node.system_info
            )
            slug = sanitize_smol_machine_name(node.node_name)

            if is_smol:
                if node.status in ("paused", "draining"):
                    continue
                if explicit_machines and slug not in explicit_machines:
                    continue
                known_slugs.add(slug)
                if is_online and node.status == "online":
                    online_smol_nodes.append((node.node_name, slug, max_slots, active_cnt))
                    free_online_smol_slots += max(0, max_slots - active_cnt)
                else:
                    standby_smol_nodes.append((node.node_name, slug, max_slots))
            elif is_online and node.status == "online":
                free_higher_tier_slots += max(0, max_slots - active_cnt)

        # Include explicitly configured machine names not yet registered in WorkerNode.
        for slug in explicit_machines:
            if slug not in known_slugs:
                known_slugs.add(slug)
                standby_smol_nodes.append((slug, slug, 8))

        self._has_known_smol_nodes = bool(known_slugs)
        if not known_slugs:
            return SmolTickResult(
                woken=woken,
                keepalived=keepalived,
                stopped_idle=stopped_idle,
                has_standby_nodes=False,
            )

        keepalive_interval = max(60.0, float(settings.smol_keepalive_interval_seconds or 900.0))
        idle_stop_after = max(0.0, float(settings.smol_idle_stop_seconds or 0.0))
        wake_cooldown = max(15.0, float(settings.smol_wake_cooldown_seconds or 60.0))
        overflow_age = max(1.0, float(settings.smol_wake_overflow_age_seconds or 8.0))
        credit_backoff = max(60.0, float(settings.smol_credit_backoff_seconds or 3600.0))

        try:
            # 1) Keepalive for actively recording/finalizing Smol nodes & idle-stop tracking.
            for node_name, slug, _max_slots, active_cnt in online_smol_nodes:
                if active_cnt > 0:
                    self._idle_since.pop(slug, None)
                    last_ka = self._last_keepalive_at.get(slug, 0.0)
                    if (ts - last_ka) >= keepalive_interval:
                        if await client.exec_keepalive(slug):
                            self._last_keepalive_at[slug] = ts
                            keepalived.append(slug)
                            log.info(
                                "smol_autowake.keepalive_sent",
                                node_name=node_name,
                                machine=slug,
                                active_sessions=active_cnt,
                            )
                elif pending_count > 0:
                    # Pending queue active — don't start counting idle stop yet.
                    self._idle_since.pop(slug, None)
                elif idle_stop_after > 0.0:
                    idle_start = self._idle_since.setdefault(slug, ts)
                    last_wake = self._last_wake_at.get(slug, 0.0)
                    if (ts - idle_start) >= idle_stop_after and (ts - last_wake) >= idle_stop_after:
                        if await client.stop_machine(slug):
                            self._idle_since.pop(slug, None)
                            self._last_keepalive_at.pop(slug, None)
                            stopped_idle.append(slug)
                            log.info(
                                "smol_autowake.idle_stopped",
                                node_name=node_name,
                                machine=slug,
                                idle_seconds=round(ts - idle_start, 1),
                            )

            # 2) Overflow Auto-Wake when Tier 1+2 cannot absorb pending sessions.
            total_online_free = free_higher_tier_slots + free_online_smol_slots
            needs_overflow_wake = pending_count > 0 and (
                pending_count > total_online_free
                or (oldest_pending_age >= overflow_age and free_online_smol_slots == 0)
            )
            if needs_overflow_wake and standby_smol_nodes:
                needed_slots = max(1, pending_count - total_online_free)
                for node_name, slug, max_slots in standby_smol_nodes:
                    if needed_slots <= 0:
                        break
                    last_wake = self._last_wake_at.get(slug, 0.0)
                    if (ts - last_wake) < wake_cooldown:
                        needed_slots -= max_slots
                        continue
                    if await client.start_machine(slug):
                        self._last_wake_at[slug] = ts
                        self._last_keepalive_at[slug] = ts
                        self._idle_since.pop(slug, None)
                        woken.append(slug)
                        needed_slots -= max_slots
                        log.info(
                            "smol_autowake.machine_started",
                            node_name=node_name,
                            machine=slug,
                            pending_count=pending_count,
                            free_higher_tier_slots=free_higher_tier_slots,
                            oldest_pending_age=round(oldest_pending_age, 1),
                        )
        except SmolCreditDepletedError:
            self._credit_backoff_until = ts + credit_backoff
            log.warning(
                "smol_autowake.credit_depleted",
                backoff_seconds=int(credit_backoff),
            )
            return SmolTickResult(
                woken=woken,
                keepalived=keepalived,
                stopped_idle=stopped_idle,
                credit_depleted=True,
                has_standby_nodes=False,
            )

        return SmolTickResult(
            woken=woken,
            keepalived=keepalived,
            stopped_idle=stopped_idle,
            credit_depleted=False,
            has_standby_nodes=True,
        )


_controller = SmolAutoWakeController()


def has_standby_smol_capacity() -> bool:
    """True when Smol auto-wake is enabled, funded, and has at least one managed node."""
    return _controller.has_standby_capacity()


def notify_smol_wake_needed() -> None:
    """Wake the Smol auto-wake background loop immediately (0ms latency on overflow)."""
    _controller.notify_wake_needed()


def reset_smol_autowake_state() -> None:
    """Reset module-level controller state (intended for unit tests)."""
    _controller.reset_state()


async def smol_autowake_loop() -> None:
    """Supervised background loop for Smol Machines auto-wake & active keepalive."""
    settings = get_settings()
    api_key = (settings.smol_cloud_api_key or "").strip()
    if not api_key:
        log.info("smol_autowake.disabled", reason="SMOL_CLOUD_API_KEY not configured")
        # Stay idle until cancellation so `_supervised_loop` does not spin-restart it.
        await asyncio.Event().wait()
        return

    client = SmolCloudClient(
        api_key=api_key,
        base_url=settings.smol_cloud_api_url,
    )
    wake_event = _controller._get_or_create_event()
    try:
        while True:
            wake_event.clear()
            sleep_s = _IDLE_LOOP_SLEEP_SECONDS
            try:
                res = await _controller.run_tick(client)
                if res.woken or res.keepalived:
                    sleep_s = _ACTIVE_LOOP_SLEEP_SECONDS
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("smol_autowake.tick_failed", err=str(exc))

            try:
                await asyncio.wait_for(wake_event.wait(), timeout=sleep_s)
            except TimeoutError:
                pass
    finally:
        await client.close()

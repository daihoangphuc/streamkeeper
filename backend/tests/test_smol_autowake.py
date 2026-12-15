"""Tests for Smol Machines Auto-Wake, Active-Recording Keepalive, and Idle Auto-Stop."""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import select, update

from apps.recorder_worker import main as recorder_main
from apps.worker import smol_autowake
from apps.worker.smol_autowake import (
    SmolAutoWakeController,
    SmolCloudClient,
    SmolCreditDepletedError,
)
from packages.core.settings import get_settings
from packages.core.timeutil import utc_now
from packages.db.models import Platform, RecordingSession, Target, WorkerNode
from packages.db.session import session_scope
from tests.test_edge_nodes_api import setup_db  # noqa: F401


@pytest.fixture(autouse=True)
def _clean_smol_test_state(setup_db, monkeypatch: pytest.MonkeyPatch):  # noqa: F811
    """Isolate WorkerNode/RecordingSession rows and reset settings/controller per test."""
    smol_autowake.reset_smol_autowake_state()
    recorder_main._edge_count_cache = None

    async def _isolate():
        async with session_scope() as db:
            await db.execute(
                update(RecordingSession)
                .where(RecordingSession.status.in_(("pending", "claimed", "recording", "finalizing")))
                .values(status="finished")
            )
            await db.execute(
                update(WorkerNode).values(status="paused", last_heartbeat_at=None)
            )

    asyncio.run(_isolate())
    yield
    smol_autowake.reset_smol_autowake_state()
    recorder_main._edge_count_cache = None
    get_settings.cache_clear()


def _configure_smol_env(
    monkeypatch: pytest.MonkeyPatch,
    *,
    api_key: str = "smk_test_key_0123456789",
    machines: str = "",
    idle_stop: str = "600",
    keepalive: str = "900",
    overflow_age: str = "8",
) -> None:
    monkeypatch.setenv("SMOL_CLOUD_API_KEY", api_key)
    monkeypatch.setenv("SMOL_CLOUD_MACHINES", machines)
    monkeypatch.setenv("SMOL_IDLE_STOP_SECONDS", idle_stop)
    monkeypatch.setenv("SMOL_KEEPALIVE_INTERVAL_SECONDS", keepalive)
    monkeypatch.setenv("SMOL_WAKE_OVERFLOW_AGE_SECONDS", overflow_age)
    get_settings.cache_clear()


async def _seed_target_and_session(
    *,
    status: str = "pending",
    worker_id: str | None = None,
    age_seconds: float = 1.0,
) -> uuid.UUID:
    now = utc_now()
    async with session_scope() as db:
        plat = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
        t = Target(
            platform_id=plat.id,
            external_username=f"smol_test_{uuid.uuid4().hex[:8]}",
            status="active",
            quality_pref="source",
        )
        db.add(t)
        await db.flush()
        sess = RecordingSession(
            target_id=t.id,
            status=status,
            worker_id=worker_id,
            created_at=now - timedelta(seconds=age_seconds),
        )
        db.add(sess)
        await db.flush()
        return sess.id


async def _seed_node(
    name: str,
    *,
    hostname: str,
    max_slots: int = 8,
    active_slots: int = 0,
    status: str = "online",
    online: bool = True,
) -> None:
    now = utc_now()
    hb = now if online else now - timedelta(minutes=30)
    async with session_scope() as db:
        existing = (
            await db.execute(select(WorkerNode).where(WorkerNode.node_name == name))
        ).scalar_one_or_none()
        if existing is not None:
            existing.hostname = hostname
            existing.region = "default"
            existing.max_slots = max_slots
            existing.active_slots = active_slots
            existing.status = status
            existing.last_heartbeat_at = hb
        else:
            db.add(
                WorkerNode(
                    node_name=name,
                    hostname=hostname,
                    region="default",
                    max_slots=max_slots,
                    active_slots=active_slots,
                    status=status,
                    last_heartbeat_at=hb,
                )
            )


def test_smol_client_resolves_id_refreshes_on_404_and_raises_on_402():
    calls: list[tuple[str, str, dict | None]] = []
    machine_id_box = {"id": "mach-old-id"}

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode()) if request.content else None
        calls.append((request.method, request.url.path, body))
        assert request.headers.get("Authorization") == "Bearer smk_test_key"

        if request.method == "GET" and request.url.path == "/v1/machines":
            return httpx.Response(
                200,
                json=[{"id": machine_id_box["id"], "name": "edge-smol-01", "state": "stopped"}],
            )
        if request.url.path == "/v1/machines/mach-old-id/start":
            # Simulate CI redeploy having replaced mach-old-id with mach-new-id
            machine_id_box["id"] = "mach-new-id"
            return httpx.Response(404, json={"error": "machine not found"})
        if request.url.path == "/v1/machines/mach-new-id/start":
            return httpx.Response(200, json={"state": "started"})
        if request.url.path == "/v1/machines/mach-new-id/exec":
            assert body == {"command": ["true"]}
            return httpx.Response(200, json={"exitCode": 0})
        if request.url.path == "/v1/machines/mach-new-id/stop":
            return httpx.Response(402, json={"error": "insufficient credit"})
        return httpx.Response(500)

    async def _run():
        client = SmolCloudClient(
            "smk_test_key",
            "https://api.smolmachines.com",
            transport=httpx.MockTransport(handler),
        )
        try:
            assert await client.start_machine("edge-smol-01") is True
            assert await client.exec_keepalive("edge-smol-01") is True
            with pytest.raises(SmolCreditDepletedError):
                await client.stop_machine("edge-smol-01")
        finally:
            await client.close()

    asyncio.run(_run())
    paths = [(m, p) for m, p, _ in calls]
    assert ("POST", "/v1/machines/mach-old-id/start") in paths
    assert ("POST", "/v1/machines/mach-new-id/start") in paths
    assert ("POST", "/v1/machines/mach-new-id/exec") in paths

    # Non-HTTPS remote URL must be rejected
    with pytest.raises(ValueError):
        SmolCloudClient("smk_test_key", "http://api.smolmachines.com")


def test_autowake_keeps_smol_asleep_when_vps_has_capacity_and_wakes_on_overflow(
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_smol_env(monkeypatch)
    api_calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        api_calls.append((request.method, request.url.path))
        if request.method == "GET" and request.url.path == "/v1/machines":
            return httpx.Response(
                200,
                json=[
                    {"id": "mach-smol-1", "name": "edge-smol-01", "state": "stopped"},
                    {"id": "mach-smol-2", "name": "edge-smol-02", "state": "stopped"},
                ],
            )
        return httpx.Response(200, json={"ok": True})

    async def _run():
        await _seed_node("edge-vps-01", hostname="vps-1.example.com", max_slots=5, online=True)
        await _seed_node(
            "edge-smol-01",
            hostname=f"machine-{uuid.uuid4().hex}",
            max_slots=8,
            online=False,
        )
        await _seed_node(
            "edge-smol-02",
            hostname=f"machine-{uuid.uuid4().hex}",
            max_slots=8,
            online=False,
        )
        # 1) Fresh pending job while Tier-1 VPS has 5 free slots -> DO NOT wake Smol!
        await _seed_target_and_session(status="pending", age_seconds=2.0)

        ctrl = SmolAutoWakeController()
        client = SmolCloudClient(
            "smk_test_key",
            transport=httpx.MockTransport(handler),
        )
        try:
            r1 = await ctrl.run_tick(client, now_mono=100.0)
            assert r1.woken == []
            assert api_calls == []

            # 2) Fill Tier-1 VPS (5 recording sessions) -> pending job now overflows!
            for _ in range(5):
                await _seed_target_and_session(status="recording", worker_id="edge-vps-01")

            r2 = await ctrl.run_tick(client, now_mono=105.0)
            # Only 1 Smol node (8 slots) is needed to cover the 1 overflow job, NOT both!
            assert r2.woken == ["edge-smol-01"]
            assert ("POST", "/v1/machines/mach-smol-1/start") in api_calls
            assert ("POST", "/v1/machines/mach-smol-2/start") not in api_calls

            # 3) Within wake cooldown (60s), tick does not spam /start again
            api_calls.clear()
            r3 = await ctrl.run_tick(client, now_mono=120.0)
            assert r3.woken == []
            assert api_calls == []
        finally:
            await client.close()

    asyncio.run(_run())


def test_active_recording_keepalive_and_early_idle_auto_stop(
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_smol_env(monkeypatch, idle_stop="600", keepalive="900")
    api_calls: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        api_calls.append((request.method, request.url.path))
        if request.method == "GET" and request.url.path == "/v1/machines":
            return httpx.Response(
                200,
                json=[{"id": "mach-smol-1", "name": "edge-smol-01", "state": "started"}],
            )
        return httpx.Response(200, json={"ok": True})

    async def _run():
        await _seed_node(
            "edge-smol-01",
            hostname=f"machine-{uuid.uuid4().hex}",
            max_slots=8,
            online=True,
        )
        # Seed a finalizing (FloodWait retry) session -> must count as active!
        sess_id = await _seed_target_and_session(status="finalizing", worker_id="edge-smol-01")

        ctrl = SmolAutoWakeController()
        client = SmolCloudClient("smk_test_key", transport=httpx.MockTransport(handler))
        try:
            # First active tick sends exec keepalive (ts=1000 >= 900) and never stops VM
            r1 = await ctrl.run_tick(client, now_mono=1000.0)
            assert r1.keepalived == ["edge-smol-01"]
            assert r1.stopped_idle == []

            # 5 minutes later (1300 < 1000+900): no duplicate keepalive
            api_calls.clear()
            r2 = await ctrl.run_tick(client, now_mono=1300.0)
            assert r2.keepalived == []
            assert r2.stopped_idle == []

            # 16 minutes later (1960 >= 1000+900): next keepalive fires to reset 30m Smol timer!
            r3 = await ctrl.run_tick(client, now_mono=1960.0)
            assert r3.keepalived == ["edge-smol-01"]
            assert r3.stopped_idle == []

            # Session finishes -> idle timer starts at t=2000
            async with session_scope() as db:
                row = await db.get(RecordingSession, sess_id)
                assert row is not None
                row.status = "finished"

            r4 = await ctrl.run_tick(client, now_mono=2000.0)
            assert r4.stopped_idle == []

            # Still below 10m idle threshold (t=2500)
            r5 = await ctrl.run_tick(client, now_mono=2500.0)
            assert r5.stopped_idle == []

            # After 10m continuously idle (t=2605 >= 2000+600) -> early stop saves base fee!
            r6 = await ctrl.run_tick(client, now_mono=2605.0)
            assert r6.stopped_idle == ["edge-smol-01"]
            assert ("POST", "/v1/machines/mach-smol-1/stop") in api_calls
        finally:
            await client.close()

    asyncio.run(_run())


def test_402_credit_depleted_circuit_breaker_and_recorder_wake_grace(
    monkeypatch: pytest.MonkeyPatch,
):
    _configure_smol_env(monkeypatch, machines="edge-smol-01")

    def handler_402(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/v1/machines":
            return httpx.Response(
                200,
                json=[{"id": "mach-smol-1", "name": "edge-smol-01", "state": "stopped"}],
            )
        return httpx.Response(402, json={"error": "credit exhausted"})

    async def _run():
        # 1) With SMOL_CLOUD_API_KEY + standby machine configured, Main VPS holds back
        #    a 2-second-old pending session for the 15s wake grace window so Smol claims first.
        assert smol_autowake.has_standby_smol_capacity() is True
        fresh_id = await _seed_target_and_session(status="pending", age_seconds=2.0)
        async with session_scope() as db:
            claimed = await recorder_main.claim_session(db)
            assert claimed is None

        # 2) Once 402 hits during wake attempt, circuit breaker trips immediately:
        client = SmolCloudClient("smk_test_key", transport=httpx.MockTransport(handler_402))
        try:
            res = await smol_autowake._controller.run_tick(client, now_mono=500.0)
            assert res.credit_depleted is True
        finally:
            await client.close()

        assert smol_autowake._controller.has_standby_capacity(now_mono=505.0) is False

        # 3) Main VPS recorder now immediately falls back with 0s grace and claims fresh_id!
        recorder_main._edge_count_cache = None
        smol_autowake._controller._credit_backoff_until = 1e12  # active backoff in real clock
        async with session_scope() as db:
            claimed_after_402 = await recorder_main.claim_session(db)
            assert claimed_after_402 == fresh_id

    asyncio.run(_run())

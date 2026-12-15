"""Unit and API integration tests for hardware-aware weighted fair node scheduling."""
from __future__ import annotations

import asyncio
import uuid
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select

from apps.api.main import app
from apps.api.routers._node_scheduler import (
    TIER_FREE_PAAS,
    TIER_PRIMARY_VPS,
    TIER_SMOL_CLOUD,
    NodeSchedulingState,
    build_node_scheduling_state,
    compute_hardware_weight,
    compute_health_multiplier,
    compute_tier_share_map,
    evaluate_claim_fairness,
    is_region_compatible,
    reset_claim_poll_tracker,
)
from packages.db.models import Platform, RecordingSession, Target
from packages.db.session import session_scope
from tests.test_edge_nodes_api import NodeAuthTestClient, setup_db  # noqa: F401


def _make_state(
    name: str,
    *,
    cores: float = 2.0,
    quota_cores: float | None = None,
    ram_gb: float = 2.0,
    max_slots: int = 10,
    assigned: int = 0,
    cpu_pct: float = 10.0,
    ram_pct: float = 20.0,
    disk_free_gb: float = 20.0,
    hostname: str | None = None,
    region: str = "default",
) -> NodeSchedulingState:
    cpu_dict: dict[str, object] = {"cores": cores}
    if quota_cores is not None:
        cpu_dict["quota_cores"] = quota_cores
    return build_node_scheduling_state(
        node_id=name,
        node_name=name,
        hostname=hostname or f"{name}.example.com",
        region=region,
        max_slots=max_slots,
        assigned_slots=assigned,
        cpu_usage_pct=cpu_pct,
        memory_usage_pct=ram_pct,
        disk_free_gb=disk_free_gb,
        system_info={
            "cpu": cpu_dict,
            "memory": {"total_gb": ram_gb},
            "disk": {"total_gb": 20.0, "free_gb": disk_free_gb},
        },
    )


def _simulate_distribution(
    nodes: list[NodeSchedulingState],
    total_jobs: int,
    poll_order: list[int],
    *,
    job_age_seconds: float = 1.0,
) -> dict[str, int]:
    """Simulate pull-based claiming under arbitrary (even adversarial) poll ordering."""
    counts = {n.node_name: n.assigned_slots for n in nodes}
    pending = total_jobs
    max_rounds = total_jobs * len(nodes) * 4
    rounds = 0
    while pending > 0 and rounds < max_rounds:
        rounds += 1
        progress = False
        for idx in poll_order:
            if pending <= 0:
                break
            current_states = [
                NodeSchedulingState(
                    node_id=n.node_id,
                    node_name=n.node_name,
                    tier=n.tier,
                    region=n.region,
                    max_slots=n.max_slots,
                    assigned_slots=counts[n.node_name],
                    hardware_weight=n.hardware_weight,
                    health_multiplier=n.health_multiplier,
                    effective_weight=n.effective_weight,
                    disk_critically_low=n.disk_critically_low,
                )
                for n in nodes
            ]
            req = current_states[idx]
            peers = [s for i, s in enumerate(current_states) if i != idx]
            decision = evaluate_claim_fairness(
                requester=req,
                eligible_peers=peers,
                pending_count=pending,
                job_age_seconds=job_age_seconds,
            )
            if decision.allowed:
                counts[req.node_name] += 1
                pending -= 1
                progress = True
        if not progress:
            break
    assert pending == 0, f"unassigned jobs remained: {pending}, counts={counts}"
    return counts


def test_equal_nodes_split_jobs_evenly_even_under_skewed_polling():
    # 4 identical 2C/2G nodes, 12 jobs, adversarial poll order favoring node-0 heavily
    nodes = [_make_state(f"vps-{i}", cores=2, ram_gb=2.0, max_slots=10) for i in range(4)]
    poll_order = [0, 0, 0, 0, 1, 0, 2, 0, 3]
    dist = _simulate_distribution(nodes, total_jobs=12, poll_order=poll_order)
    assert dist == {"vps-0": 3, "vps-1": 3, "vps-2": 3, "vps-3": 3}

    # 3 identical nodes, 12 jobs -> exact 4, 4, 4
    nodes3 = [_make_state(f"vps-{i}", cores=2, ram_gb=2.0, max_slots=10) for i in range(3)]
    dist3 = _simulate_distribution(nodes3, total_jobs=12, poll_order=[0, 0, 0, 1, 2])
    assert dist3 == {"vps-0": 4, "vps-1": 4, "vps-2": 4}


def test_heterogeneous_fleet_protects_weak_node_proportionally():
    # 3 strong nodes (2C/2G, max_slots=10 -> W=8) + 1 weak node (1C/1G, even with max_slots=10 -> W=4)
    nodes = [
        _make_state("strong-1", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("strong-2", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("strong-3", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("weak-1c1g", cores=1, ram_gb=1.0, max_slots=10),
    ]
    # Even when weak node polls aggressively ahead of strong nodes, it only gets its 2/12 fair share
    dist = _simulate_distribution(nodes, total_jobs=12, poll_order=[3, 3, 3, 3, 0, 1, 2])
    assert dist["weak-1c1g"] == 2
    assert sorted([dist["strong-1"], dist["strong-2"], dist["strong-3"]]) == [3, 3, 4]
    assert sum(dist.values()) == 12

    # Very weak container (0.5 vCPU quota / 512 MiB RAM -> W=2) vs 3 strong (W=8)
    nodes_tiny = [
        _make_state("strong-1", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("strong-2", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("strong-3", cores=2, ram_gb=2.0, max_slots=10),
        _make_state("weak-container", cores=16, quota_cores=0.5, ram_gb=0.5, max_slots=6),
    ]
    dist_tiny = _simulate_distribution(nodes_tiny, total_jobs=12, poll_order=[3, 3, 3, 0, 1, 2])
    assert dist_tiny["weak-container"] == 1
    assert sorted([dist_tiny["strong-1"], dist_tiny["strong-2"], dist_tiny["strong-3"]]) == [3, 4, 4]


def test_health_throttling_and_disk_protection():
    # High CPU/RAM drops health multiplier smoothly; healthy nodes stay at 1.0
    h_ok, crit_ok = compute_health_multiplier(30.0, 40.0, 15.0)
    assert h_ok == 1.0 and crit_ok is False

    h_hot, crit_hot = compute_health_multiplier(90.0, 40.0, 15.0)
    assert 0.25 <= h_hot <= 0.45 and crit_hot is False

    h_disk, crit_disk = compute_health_multiplier(10.0, 20.0, 0.3)
    assert h_disk == 0.15 and crit_disk is True

    # Newly registered node with default disk_free_gb=0.0 and no disk system_info is NOT penalized
    h_new, crit_new = compute_health_multiplier(0.0, 0.0, 0.0, system_info=None)
    assert h_new == 1.0 and crit_new is False

    # Hot node yields single new job to cool peer
    hot = _make_state("vps-hot", cores=2, ram_gb=2.0, cpu_pct=92.0)
    cool = _make_state("vps-cool", cores=2, ram_gb=2.0, cpu_pct=15.0)
    d_hot = evaluate_claim_fairness(requester=hot, eligible_peers=[cool], pending_count=1, job_age_seconds=1.0)
    d_cool = evaluate_claim_fairness(requester=cool, eligible_peers=[hot], pending_count=1, job_age_seconds=1.0)
    assert d_hot.allowed is False
    assert d_hot.reason == "yielded_for_load_balance"
    assert d_cool.allowed is True

    # Healthy node never yields to a disk-starved peer even if disk-starved peer has 0 jobs
    disk_full = _make_state("vps-diskfull", cores=4, ram_gb=8.0, disk_free_gb=0.2)
    healthy = _make_state("vps-ok", cores=1, ram_gb=1.0, assigned=2, disk_free_gb=20.0)
    d_healthy = evaluate_claim_fairness(
        requester=healthy,
        eligible_peers=[disk_full],
        pending_count=1,
        job_age_seconds=0.5,
    )
    assert d_healthy.allowed is True
    shares = compute_tier_share_map([healthy, disk_full])
    assert shares["vps-diskfull"] == 0.0
    assert shares["vps-ok"] == 100.0


def test_cross_tier_overflow_and_anti_starvation():
    vps = _make_state("edge-vps-01", cores=2, ram_gb=2.0, max_slots=5, assigned=2)
    paas = _make_state("edge-nf-01", cores=1, quota_cores=0.2, ram_gb=0.5, max_slots=6, assigned=0)
    smol = _make_state(
        "edge-smol-01",
        hostname=f"machine-{uuid.uuid4().hex}",
        cores=2,
        ram_gb=2.0,
        max_slots=8,
        assigned=0,
    )
    assert vps.tier == TIER_PRIMARY_VPS
    assert paas.tier == TIER_FREE_PAAS
    assert smol.tier == TIER_SMOL_CLOUD

    # 1) VPS has 3 free slots -> Smol yields when pending <= 3 (protects $0.05/GB egress!)
    d_smol_yield = evaluate_claim_fairness(
        requester=smol,
        eligible_peers=[vps, paas],
        pending_count=2,
        job_age_seconds=3.0,
    )
    assert d_smol_yield.allowed is False
    assert d_smol_yield.reason == "yielded_for_load_balance"

    # 2) Burst exceeds VPS (3 free) + PaaS (6 free) = 9 -> 10th job lets Smol claim immediately!
    d_smol_burst = evaluate_claim_fairness(
        requester=smol,
        eligible_peers=[vps, paas],
        pending_count=10,
        job_age_seconds=1.0,
    )
    assert d_smol_burst.allowed is True
    assert d_smol_burst.reason == "burst_surplus"

    # 3) Anti-starvation: if VPS freezes silently, Smol takes job once grace window elapses
    d_smol_grace = evaluate_claim_fairness(
        requester=smol,
        eligible_peers=[vps],
        pending_count=1,
        job_age_seconds=9.0,
    )
    assert d_smol_grace.allowed is True
    assert d_smol_grace.reason == "anti_starvation_grace_elapsed"

    # 4) Server-side max_slots enforcement & pinned session override
    full_vps = _make_state("edge-vps-full", max_slots=5, assigned=5)
    assert (
        evaluate_claim_fairness(
            requester=full_vps, eligible_peers=[], pending_count=1, job_age_seconds=100.0
        ).reason
        == "node_at_capacity"
    )
    d_pinned = evaluate_claim_fairness(
        requester=smol,
        eligible_peers=[vps],
        pending_count=1,
        job_age_seconds=0.1,
        is_pinned_to_requester=True,
    )
    assert d_pinned.allowed is True
    assert d_pinned.reason == "pinned_to_node"

    # Hardware weight fallback & region compatibility checks
    assert compute_hardware_weight(10, None) == 10.0
    assert is_region_compatible("default", "sg") is True
    assert is_region_compatible("sg", "us") is False
    assert is_region_compatible("sg", None) is True


def test_claim_job_api_distributes_12_jobs_proportionally_across_strong_and_weak_nodes(
    monkeypatch: pytest.MonkeyPatch,
):
    reset_claim_poll_tracker()
    monkeypatch.setattr(
        "apps.api.routers.nodes.resolve_session_stream_candidates",
        AsyncMock(return_value=([{"url": "https://example.invalid/live.m3u8"}], "room123", True)),
    )

    client = NodeAuthTestClient(app)
    admin_headers = {"Authorization": "Bearer test-key-123"}
    suffix = uuid.uuid4().hex[:6]

    specs = [
        (f"edge-sched-s1-{suffix}", 2, 2.0, 10),
        (f"edge-sched-s2-{suffix}", 2, 2.0, 10),
        (f"edge-sched-s3-{suffix}", 2, 2.0, 10),
        (f"edge-sched-w1-{suffix}", 1, 1.0, 10),
    ]
    node_names = [s[0] for s in specs]

    for name, cores, ram_gb, max_slots in specs:
        reg = client.post(
            "/api/v1/nodes/register",
            json={
                "node_name": name,
                "hostname": f"{name}.internal",
                "region": f"zone-{suffix}",
                "max_slots": max_slots,
                "version": "2.0.0-rust",
                "system_info": {
                    "cpu": {"cores": cores, "model": "Test Xeon"},
                    "memory": {"total_gb": ram_gb},
                    "disk": {"total_gb": 20.0, "free_gb": 18.0},
                },
            },
        )
        assert reg.status_code == 200
        # Prime active claim-poller status (idle poll before jobs arrive)
        idle_poll = client.post("/api/v1/nodes/claim-job", json={"node_name": name})
        assert idle_poll.status_code == 200 and idle_poll.json()["has_job"] is False

    # Verify /api/v1/nodes exposes accurate scheduler tier & weight snapshots
    list_resp = client.get("/api/v1/nodes", headers=admin_headers)
    assert list_resp.status_code == 200
    by_name = {n["node_name"]: n for n in list_resp.json()}
    assert by_name[node_names[0]]["scheduler"]["hardware_weight"] == 8.0
    assert by_name[node_names[3]]["scheduler"]["hardware_weight"] == 4.0
    assert by_name[node_names[0]]["scheduler"]["tier"] == TIER_PRIMARY_VPS

    # Enqueue 12 pending sessions isolated to this test's region
    async def _enqueue_12() -> list[str]:
        ids: list[str] = []
        async with session_scope() as db:
            plat = (await db.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one()
            for i in range(12):
                t = Target(
                    platform_id=plat.id,
                    external_username=f"sched_user_{suffix}_{i}",
                    status="active",
                    quality_pref="source",
                )
                db.add(t)
                await db.flush()
                sess = RecordingSession(
                    target_id=t.id,
                    status="pending",
                    node_region=f"zone-{suffix}",
                )
                db.add(sess)
                await db.flush()
                ids.append(str(sess.id))
        return ids

    session_ids = asyncio.run(_enqueue_12())
    assert len(session_ids) == 12

    # Simulate uneven polling where the weak node polls 3x per round ahead of the strong nodes
    claimed_by: dict[str, int] = {n: 0 for n in node_names}
    poll_sequence = [
        node_names[3],
        node_names[3],
        node_names[3],
        node_names[0],
        node_names[1],
        node_names[2],
    ]
    for _round in range(12):
        if sum(claimed_by.values()) == 12:
            break
        for name in poll_sequence:
            if sum(claimed_by.values()) == 12:
                break
            resp = client.post("/api/v1/nodes/claim-job", json={"node_name": name})
            assert resp.status_code == 200
            if resp.json().get("has_job"):
                claimed_by[name] += 1

    assert sum(claimed_by.values()) == 12
    assert claimed_by[node_names[3]] == 2
    assert sorted([claimed_by[node_names[0]], claimed_by[node_names[1]], claimed_by[node_names[2]]]) == [
        3,
        3,
        4,
    ]

"""Hardware-aware, tiered weighted fair job scheduler for Edge Worker Nodes.

Distributes pending recording sessions proportionally across online nodes within
each cost/priority tier while respecting hardware capacity (CPU cores/quota,
total RAM, configured `max_slots`), live resource pressure (CPU/RAM/disk),
region affinity, and anti-starvation safety windows.

Tier hierarchy (lower number = higher priority):
  - Tier 1 (Primary VPS / Docker / Linux SSH — unmetered): poll 3s
  - Tier 2 (Free PaaS — Northflank / Koyeb / Render / Railway): poll 12..30s
  - Tier 3 (Metered Smol Machines — $0.05/GB egress): poll 32..36s
  - Tier 4 (Main VPS local recorder fallback): 45s grace window
"""
from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass
from typing import Any

TIER_PRIMARY_VPS = 1
TIER_FREE_PAAS = 2
TIER_SMOL_CLOUD = 3

TIER_LABELS: dict[int, str] = {
    TIER_PRIMARY_VPS: "Primary VPS",
    TIER_FREE_PAAS: "Free PaaS",
    TIER_SMOL_CLOUD: "Smol Cloud",
}

_PAAS_NODE_RE = re.compile(
    r"(?:northflank|koyeb|render|railway|fly\.io|^edge-(?:nf|koyeb|render|paas)(?:-|$)|-nf-)",
    re.IGNORECASE,
)
_PAAS_PROVIDER_RE = re.compile(r"(?:northflank|koyeb|render|railway)", re.IGNORECASE)
_SMOL_NODE_RE = re.compile(
    r"(?:smolmachines|smolvm|^edge-smol(?:-|$)|-smol-|^smol-)",
    re.IGNORECASE,
)
_SMOL_HOST_RE = re.compile(
    r"(?:^machine-[0-9a-f]{32}$|smolmachines|smolvm)",
    re.IGNORECASE,
)
_SMOL_PROVIDER_RE = re.compile(r"smol", re.IGNORECASE)

# Recommended claim-poll intervals per tier (seconds).
# 3s (was 1.5s): master poller discovers live on a 60s cadence, so 1.5s
# claim-poll only doubled origin request load on the 1GB VPS (audit F9).
VPS_DEFAULT_CLAIM_POLL_SECONDS = 3.0
PAAS_BASE_CLAIM_POLL_SECONDS = 12.0
PAAS_STEP_CLAIM_POLL_SECONDS = 3.0
PAAS_MAX_CLAIM_POLL_SECONDS = 30.0
# Tier 3 stays behind VPS (3s) and free PaaS (12..30s), yet strictly below the
# 45s Main VPS local-recorder grace window even at +15% jitter (36 * 1.15 = 41.4s).
SMOL_BASE_CLAIM_POLL_SECONDS = 32.0
SMOL_STEP_CLAIM_POLL_SECONDS = 2.0
SMOL_MAX_CLAIM_POLL_SECONDS = 36.0

# Comfortable baseline capacity: 4 concurrent HLS capture slots per vCPU and per GiB RAM.
SLOTS_PER_VCPU = 4.0
SLOTS_PER_GIB_RAM = 4.0
MIN_HARDWARE_WEIGHT = 1.0
MIN_EFFECTIVE_WEIGHT = 0.25
MIN_DISK_FREE_GB_HEALTHY = 2.0
CRITICAL_DISK_FREE_GB = 0.5
_LOAD_TIE_EPS = 1e-6

# Active claim-poller liveness windows per tier (seconds).
_CLAIMER_LIVENESS_SECONDS: dict[int, float] = {
    TIER_PRIMARY_VPS: 15.0,
    TIER_FREE_PAAS: 45.0,
    TIER_SMOL_CLOUD: 60.0,
}

# Anti-starvation yield cutoffs (seconds) before a suboptimal node takes the job anyway.
_MAX_YIELD_SAME_TIER_SECONDS: dict[int, float] = {
    TIER_PRIMARY_VPS: 6.0,
    TIER_FREE_PAAS: 20.0,
    TIER_SMOL_CLOUD: 12.0,
}
_MAX_YIELD_FOR_HIGHER_TIER_SECONDS: dict[int, float] = {
    TIER_PRIMARY_VPS: 8.0,
    TIER_FREE_PAAS: 24.0,
    TIER_SMOL_CLOUD: 12.0,
}

# Bounded in-memory tracker of each node's latest `/claim-job` monotonic timestamp.
_LAST_CLAIM_POLL_AT: dict[str, float] = {}
_MAX_TRACKED_CLAIMERS = 512


def _as_positive_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(parsed) or parsed <= 0.0:
        return None
    return parsed


def _as_non_negative_float(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(parsed) or parsed < 0.0:
        return None
    return parsed


def extract_cloud_provider(system_info: dict[str, Any] | None) -> str:
    if isinstance(system_info, dict):
        os_info = system_info.get("os")
        if isinstance(os_info, dict):
            return str(os_info.get("cloud_provider") or "").strip()
    return ""


def is_smol_worker_node(
    node_name: str | None,
    hostname: str | None,
    system_info: dict[str, Any] | None,
) -> bool:
    name = (node_name or "").strip()
    host = (hostname or "").strip()
    provider = extract_cloud_provider(system_info)
    return bool(
        _SMOL_NODE_RE.search(name)
        or _SMOL_HOST_RE.search(host)
        or _SMOL_PROVIDER_RE.search(provider)
    )


def is_paas_worker_node(
    node_name: str | None,
    hostname: str | None,
    system_info: dict[str, Any] | None,
) -> bool:
    if is_smol_worker_node(node_name, hostname, system_info):
        return False
    name = (node_name or "").strip()
    host = (hostname or "").strip()
    provider = extract_cloud_provider(system_info)
    return bool(
        _PAAS_NODE_RE.search(name)
        or _PAAS_NODE_RE.search(host)
        or _PAAS_PROVIDER_RE.search(provider)
    )


def classify_node_tier(
    node_name: str | None,
    hostname: str | None = None,
    system_info: dict[str, Any] | None = None,
    admin_tier: int | None = None,
) -> int:
    """Resolve scheduling tier without trusting node-reported identity.

    ``admin_tier`` (set by an admin at provision/PATCH) wins. The fallback
    heuristic looks only at ``node_name`` -- chosen by the admin at provision
    and immutable for the node (register enforces identity match) -- never at
    node-reported hostname/system_info, so a node cannot re-tier itself
    (e.g. claim free-PaaS/Smol priority, or shed tier-1 export duty) by
    lying in register/heartbeat. Existing nodes whose tier came only from
    hostname/provider should get an explicit admin_tier.
    """
    if admin_tier in (TIER_PRIMARY_VPS, TIER_FREE_PAAS, TIER_SMOL_CLOUD):
        return int(admin_tier)
    name = (node_name or "").strip()
    if _SMOL_NODE_RE.search(name):
        return TIER_SMOL_CLOUD
    if _PAAS_NODE_RE.search(name):
        return TIER_FREE_PAAS
    return TIER_PRIMARY_VPS


def record_claim_poll(node_name: str, now_mono: float | None = None) -> None:
    """Record that `node_name` actively polled `/claim-job` at `now_mono`."""
    ts = time.monotonic() if now_mono is None else now_mono
    _LAST_CLAIM_POLL_AT[node_name] = ts
    if len(_LAST_CLAIM_POLL_AT) > _MAX_TRACKED_CLAIMERS:
        cutoff = ts - max(_CLAIMER_LIVENESS_SECONDS.values())
        stale = [k for k, v in _LAST_CLAIM_POLL_AT.items() if v < cutoff]
        for k in stale:
            _LAST_CLAIM_POLL_AT.pop(k, None)


def is_active_claimer(node_name: str, tier: int, now_mono: float | None = None) -> bool:
    """Return True iff `node_name` polled `/claim-job` within its tier liveness window."""
    last_ts = _LAST_CLAIM_POLL_AT.get(node_name)
    if last_ts is None:
        return False
    ts = time.monotonic() if now_mono is None else now_mono
    window = _CLAIMER_LIVENESS_SECONDS.get(tier, 15.0)
    return (ts - last_ts) <= window


def reset_claim_poll_tracker() -> None:
    """Clear in-memory claim-poll tracker (intended for deterministic unit tests)."""
    _LAST_CLAIM_POLL_AT.clear()


def compute_hardware_weight(max_slots: int, system_info: dict[str, Any] | None) -> float:
    """Compute a node's hardware-bounded scheduling weight from CPU, RAM, and `max_slots`.

    Uses `cpu.quota_cores` (cgroup v2/v1 fractional quota) when present so small
    containers (e.g. 0.2 vCPU / 512 MiB) receive proportionally fewer jobs than
    full multi-core VPS nodes even if `max_slots` is generously configured.
    """
    safe_slots = float(max(1, int(max_slots or 1)))
    if not isinstance(system_info, dict) or not system_info:
        return safe_slots

    cpu_info = system_info.get("cpu") if isinstance(system_info.get("cpu"), dict) else {}
    mem_info = system_info.get("memory") if isinstance(system_info.get("memory"), dict) else {}

    eff_cores = (
        _as_positive_float(cpu_info.get("quota_cores"))
        or _as_positive_float(cpu_info.get("cores"))
        or _as_positive_float(cpu_info.get("logical_cores"))
        or _as_positive_float(cpu_info.get("threads"))
    )
    ram_gb = _as_positive_float(mem_info.get("total_gb"))
    if ram_gb is None:
        ram_mb = _as_positive_float(mem_info.get("total_mb"))
        if ram_mb is not None:
            ram_gb = ram_mb / 1024.0

    caps: list[float] = []
    if eff_cores is not None:
        caps.append(max(MIN_HARDWARE_WEIGHT, eff_cores * SLOTS_PER_VCPU))
    if ram_gb is not None:
        caps.append(max(MIN_HARDWARE_WEIGHT, ram_gb * SLOTS_PER_GIB_RAM))

    if not caps:
        return safe_slots

    hw_cap = min(caps)
    return max(MIN_HARDWARE_WEIGHT, min(safe_slots, hw_cap))


def compute_health_multiplier(
    cpu_usage_pct: float | None,
    memory_usage_pct: float | None,
    disk_free_gb: float | None,
    system_info: dict[str, Any] | None = None,
) -> tuple[float, bool]:
    """Compute live health multiplier in [0.15, 1.0] plus critical-disk flag.

    Healthy nodes run at 1.0. Nodes experiencing sustained CPU (>60%), RAM (>65%),
    or low free disk (<2 GB) smoothly shed weight so healthier peers absorb new work.
    """
    cpu = _as_non_negative_float(cpu_usage_pct) or 0.0
    if cpu <= 60.0:
        cpu_factor = 1.0
    elif cpu < 95.0:
        cpu_factor = 1.0 - ((cpu - 60.0) / 35.0) * 0.75
    else:
        cpu_factor = 0.20

    mem = _as_non_negative_float(memory_usage_pct) or 0.0
    if mem <= 65.0:
        mem_factor = 1.0
    elif mem < 95.0:
        mem_factor = 1.0 - ((mem - 65.0) / 30.0) * 0.80
    else:
        mem_factor = 0.15

    # Only apply disk penalties when real disk telemetry has been reported (avoids
    # penalizing freshly registered nodes whose initial column default is 0.0).
    disk_info = (
        system_info.get("disk")
        if isinstance(system_info, dict) and isinstance(system_info.get("disk"), dict)
        else {}
    )
    reported_free = _as_positive_float(disk_free_gb)
    if reported_free is None:
        reported_free = _as_positive_float(disk_info.get("free_gb"))
    has_disk_telemetry = reported_free is not None or _as_positive_float(disk_info.get("total_gb")) is not None

    disk_factor = 1.0
    disk_critically_low = False
    if has_disk_telemetry:
        free_gb = reported_free if reported_free is not None else (_as_non_negative_float(disk_free_gb) or 0.0)
        if free_gb < CRITICAL_DISK_FREE_GB:
            disk_factor = 0.15
            disk_critically_low = True
        elif free_gb < MIN_DISK_FREE_GB_HEALTHY:
            disk_factor = 0.50

    health = max(0.15, min(1.0, cpu_factor, mem_factor, disk_factor))
    return health, disk_critically_low


def is_region_compatible(node_region: str | None, session_region: str | None) -> bool:
    """Return True if a node in `node_region` can claim a session targeting `session_region`."""
    s_reg = (session_region or "").strip()
    if not s_reg:
        return True
    n_reg = (node_region or "").strip()
    if not n_reg or n_reg == "default":
        return True
    return n_reg == s_reg


@dataclass(frozen=True, slots=True)
class NodeSchedulingState:
    node_id: str
    node_name: str
    tier: int
    region: str
    max_slots: int
    assigned_slots: int
    hardware_weight: float
    health_multiplier: float
    effective_weight: float
    disk_critically_low: bool

    @property
    def projected_load(self) -> float:
        """Post-claim weighted load ratio (D'Hondt water-filling metric)."""
        return (self.assigned_slots + 1) / self.effective_weight


@dataclass(frozen=True, slots=True)
class ClaimFairnessDecision:
    allowed: bool
    reason: str
    deficit: int = 0
    max_yield_seconds: float = 0.0
    requester_projected_load: float = 0.0


def build_node_scheduling_state(
    *,
    node_id: str,
    node_name: str,
    hostname: str | None,
    region: str | None,
    max_slots: int,
    assigned_slots: int,
    cpu_usage_pct: float | None,
    memory_usage_pct: float | None,
    disk_free_gb: float | None,
    system_info: dict[str, Any] | None,
    admin_tier: int | None = None,
) -> NodeSchedulingState:
    tier = classify_node_tier(node_name, hostname, system_info, admin_tier=admin_tier)
    safe_slots = max(1, int(max_slots or 1))
    hw_weight = compute_hardware_weight(safe_slots, system_info)
    health, disk_crit = compute_health_multiplier(
        cpu_usage_pct,
        memory_usage_pct,
        disk_free_gb,
        system_info,
    )
    eff_weight = max(MIN_EFFECTIVE_WEIGHT, hw_weight * health)
    return NodeSchedulingState(
        node_id=node_id,
        node_name=node_name,
        tier=tier,
        region=(region or "default").strip() or "default",
        max_slots=safe_slots,
        assigned_slots=max(0, int(assigned_slots)),
        hardware_weight=hw_weight,
        health_multiplier=health,
        effective_weight=eff_weight,
        disk_critically_low=disk_crit,
    )


def evaluate_claim_fairness(
    *,
    requester: NodeSchedulingState,
    eligible_peers: list[NodeSchedulingState],
    pending_count: int,
    job_age_seconds: float,
    is_pinned_to_requester: bool = False,
) -> ClaimFairnessDecision:
    """Decide whether `requester` should claim the candidate pending session now or yield.

    Core invariant (proportional water-filling with burst acceleration):
      - `deficit` = total additional jobs strictly-better eligible peers need before
        their projected load catches up to `requester.projected_load` (or, for higher
        priority tiers, all remaining free slots on those cheaper/faster peers).
      - If `pending_count > deficit`, letting `requester` claim 1 job CANNOT deprive
        any stronger or less-loaded peer of its fair share, so claim proceeds immediately.
      - If `pending_count <= deficit`, `requester` yields until `job_age_seconds` reaches
        the tier's anti-starvation cutoff, guaranteeing stuck peers never stall recordings.
    """
    req_proj = requester.projected_load

    if requester.assigned_slots >= requester.max_slots:
        return ClaimFairnessDecision(
            allowed=False,
            reason="node_at_capacity",
            requester_projected_load=req_proj,
        )

    if is_pinned_to_requester:
        return ClaimFairnessDecision(
            allowed=True,
            reason="pinned_to_node",
            requester_projected_load=req_proj,
        )

    if not eligible_peers:
        return ClaimFairnessDecision(
            allowed=True,
            reason="sole_eligible_node",
            requester_projected_load=req_proj,
        )

    deficit = 0
    best_peer_tier: int | None = None

    for peer in eligible_peers:
        if peer.node_id == requester.node_id:
            continue
        if peer.assigned_slots >= peer.max_slots or peer.disk_critically_low:
            continue

        if peer.tier < requester.tier:
            needed = max(0, peer.max_slots - peer.assigned_slots)
        elif peer.tier == requester.tier:
            max_total_before_tie = math.ceil((req_proj - _LOAD_TIE_EPS) * peer.effective_weight) - 1
            needed = max(0, min(peer.max_slots, max_total_before_tie) - peer.assigned_slots)
        else:
            needed = 0

        if needed > 0:
            deficit += needed
            if best_peer_tier is None or peer.tier < best_peer_tier:
                best_peer_tier = peer.tier

    if deficit == 0:
        return ClaimFairnessDecision(
            allowed=True,
            reason="optimal_node",
            deficit=0,
            requester_projected_load=req_proj,
        )

    if pending_count > deficit:
        return ClaimFairnessDecision(
            allowed=True,
            reason="burst_surplus",
            deficit=deficit,
            requester_projected_load=req_proj,
        )

    assert best_peer_tier is not None
    if best_peer_tier < requester.tier:
        max_yield = _MAX_YIELD_FOR_HIGHER_TIER_SECONDS.get(best_peer_tier, 8.0)
    else:
        max_yield = _MAX_YIELD_SAME_TIER_SECONDS.get(requester.tier, 6.0)

    if job_age_seconds >= max_yield:
        return ClaimFairnessDecision(
            allowed=True,
            reason="anti_starvation_grace_elapsed",
            deficit=deficit,
            max_yield_seconds=max_yield,
            requester_projected_load=req_proj,
        )

    return ClaimFairnessDecision(
        allowed=False,
        reason="yielded_for_load_balance",
        deficit=deficit,
        max_yield_seconds=max_yield,
        requester_projected_load=req_proj,
    )


def compute_tier_share_map(
    online_states: list[NodeSchedulingState],
) -> dict[str, float]:
    """Return each online node's proportional job share (0..100%) within its own tier."""
    tier_totals: dict[int, float] = {}
    for st in online_states:
        if not st.disk_critically_low:
            tier_totals[st.tier] = tier_totals.get(st.tier, 0.0) + st.effective_weight

    shares: dict[str, float] = {}
    for st in online_states:
        total = tier_totals.get(st.tier, 0.0)
        if st.disk_critically_low or total <= 0.0:
            shares[st.node_id] = 0.0
        else:
            shares[st.node_id] = round((st.effective_weight / total) * 100.0, 1)
    return shares

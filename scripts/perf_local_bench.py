"""Interleaved before/after benchmark against one or more perf_local_server.py instances.

Usage (PowerShell):
  $env:PERF_BASES="http://127.0.0.1:9123,http://127.0.0.1:9124"
  $env:PERF_LABELS="before,after"
  $env:PERF_KEY="sk_perf_local_audit_key"; $env:PERF_NODE_TOKEN="node_perf_local_audit_token"
  $env:PERF_N="40"; $env:PERF_OUT=".../result.json"
  & backend\\.venv\\Scripts\\python.exe scripts/perf_local_bench.py
"""
from __future__ import annotations

import asyncio
import json
import os
import statistics
import time
from pathlib import Path

import httpx

BASES = os.environ["PERF_BASES"].split(",")
LABELS = os.environ.get("PERF_LABELS", ",".join(f"b{i}" for i in range(len(BASES)))).split(",")
KEY = os.environ["PERF_KEY"]
NODE_TOKEN = os.environ.get("PERF_NODE_TOKEN", "")
N = int(os.environ.get("PERF_N", "40"))
OUT = Path(os.environ["PERF_OUT"])
AUTH = {"Authorization": f"Bearer {KEY}"}
NODE_AUTH = {"X-Node-Auth": NODE_TOKEN}

ENDPOINTS = [
    ("users_me", "GET", "/api/v1/users/me", AUTH, None),
    ("targets", "GET", "/api/v1/targets", AUTH, None),
    ("recordings", "GET", "/api/v1/recordings", AUTH, None),
    ("nodes", "GET", "/api/v1/nodes", AUTH, None),
    ("system_status", "GET", "/api/v1/system/status", AUTH, None),
]
if NODE_TOKEN:
    ENDPOINTS.append(
        (
            "node_heartbeat",
            "POST",
            "/api/v1/nodes/heartbeat",
            NODE_AUTH,
            {"node_name": "perf-node-0", "cpu_usage_pct": 1.0},
        )
    )


def percentile(values: list[float], p: float) -> float:
    if not values:
        return float("nan")
    ordered = sorted(values)
    k = (len(ordered) - 1) * p
    lo, hi = int(k), min(int(k) + 1, len(ordered) - 1)
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo)


async def request(client: httpx.AsyncClient, base: str, method: str, path: str, headers, payload):
    t0 = time.perf_counter()
    try:
        r = await client.request(method, base + path, headers=headers, json=payload)
        code = r.status_code
    except Exception:
        code = -1
    return (time.perf_counter() - t0) * 1000, code


async def snapshot(client: httpx.AsyncClient, base: str) -> dict:
    return (await client.get(base + "/__perf/snapshot")).json()


async def reset(client: httpx.AsyncClient, base: str) -> None:
    await client.get(base + "/__perf/reset")


async def main() -> None:
    result: dict = {
        "config": {"n": N, "bases": dict(zip(LABELS, BASES))},
        "endpoints": {},
    }
    limits = httpx.Limits(max_connections=8, max_keepalive_connections=8)
    async with httpx.AsyncClient(timeout=30, limits=limits) as client:
        for base in BASES:
            await request(client, base, "GET", "/api/v1/users/me", AUTH, None)
            await request(client, base, "GET", "/api/v1/recordings", AUTH, None)

        for name, method, path, headers, payload in ENDPOINTS:
            per_label = {
                label: {
                    "latencies": [],
                    "codes": [],
                    "select": 0,
                    "write": 0,
                    "total": 0,
                    "writes_by_table": {},
                    "fs_calls": {},
                    "peak_mb": None,
                }
                for label in LABELS
            }
            for label in LABELS:
                await client.get(BASES[LABELS.index(label)] + "/__perf/trace_start")

            for i in range(N):
                idx = i % len(BASES)
                base, label = BASES[idx], LABELS[idx]
                await reset(client, base)
                dt, code = await request(client, base, method, path, headers, payload)
                snap = await snapshot(client, base)
                bucket = per_label[label]
                bucket["latencies"].append(dt)
                bucket["codes"].append(code)
                for key in ("select", "write", "total"):
                    bucket[key] += snap.get(key, 0)
                for table, count in snap.get("writes_by_table", {}).items():
                    bucket["writes_by_table"][table] = (
                        bucket["writes_by_table"].get(table, 0) + count
                    )
                for fn, count in snap.get("fs_calls", {}).items():
                    bucket["fs_calls"][fn] = bucket["fs_calls"].get(fn, 0) + count

            for label in LABELS:
                trace = await client.get(BASES[LABELS.index(label)] + "/__perf/trace_stop")
                per_label[label]["peak_mb"] = trace.json().get("peak_mb")

            summary = {}
            for label in LABELS:
                b = per_label[label]
                ok = [x for x, c in zip(b["latencies"], b["codes"]) if 200 <= c < 400]
                requests = len(b["codes"])
                summary[label] = {
                    "n": requests,
                    "ok": len(ok),
                    "errors": requests - len(ok),
                    "median_ms": round(statistics.median(ok), 3) if ok else None,
                    "iqr_ms": [
                        round(percentile(ok, 0.25), 3),
                        round(percentile(ok, 0.75), 3),
                    ] if ok else None,
                    "p95_ms": round(percentile(ok, 0.95), 3) if ok else None,
                    "select_per_req": round(b["select"] / requests, 3),
                    "write_per_req": round(b["write"] / requests, 3),
                    "total_per_req": round(b["total"] / requests, 3),
                    "writes_by_table_per_req": {
                        k: round(v / requests, 3) for k, v in b["writes_by_table"].items()
                    },
                    "fs_calls_per_req": {
                        k: round(v / requests, 3) for k, v in b["fs_calls"].items()
                    },
                    "tracemalloc_peak_mb": b["peak_mb"],
                }
            result["endpoints"][name] = {"path": path, "summary": summary}

            print(f"\n=== {name} {path} (n={N}/server) ===")
            for label in LABELS:
                s = summary[label]
                print(
                    f"  {label:8s} median={s['median_ms']}ms IQR={s['iqr_ms']} "
                    f"select/req={s['select_per_req']} write/req={s['write_per_req']} "
                    f"errors={s['errors']} peakMB={s['tracemalloc_peak_mb']}"
                )
                if s["writes_by_table_per_req"]:
                    print(f"           writes: {s['writes_by_table_per_req']}")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"\nSaved {OUT}")


asyncio.run(main())

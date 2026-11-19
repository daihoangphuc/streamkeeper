"""Simulate api+worker writing one SQLite file: count BUSY errors and lock waits.

Usage: PERF_PYTHONPATH=<backend> PERF_OUT=<json> python scripts/perf_sqlite_contention.py
"""
from __future__ import annotations

import asyncio
import json
import multiprocessing as mp
import os
import statistics
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, os.environ["PERF_PYTHONPATH"])
TMP = Path(tempfile.mkdtemp(prefix="sk-sqlite-bench-"))
# Spawned children re-import this module; pin the path via env so all processes
# open the SAME database file.
DB = Path(os.environ.get("PERF_SQL_DB") or (TMP / "contention.db"))
os.environ["ENV"] = "development"
os.environ["SECRET_KEY"] = "perf-sqlite-only-key"
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{DB.as_posix()}"
os.environ["STORAGE_BACKEND"] = "local"

WRITES = int(os.environ.get("PERF_SQL_WRITES", "300"))


def child(worker_id: int, writes: int, queue: mp.Queue) -> None:  # type: ignore[valid-type]
    asyncio.run(_child(worker_id, writes, queue))


async def _child(worker_id: int, writes: int, queue: mp.Queue) -> None:  # type: ignore[valid-type]
    from sqlalchemy import select, text, update
    from packages.db.models import Platform, Target
    from packages.db.session import engine, session_scope

    pragma = {}
    async with engine.begin() as conn:
        for key, sql in (
            ("journal_mode", "PRAGMA journal_mode"),
            ("synchronous", "PRAGMA synchronous"),
            ("busy_timeout", "PRAGMA busy_timeout"),
            ("cache_size", "PRAGMA cache_size"),
        ):
            pragma[key] = (await conn.execute(text(sql))).scalar()

    waits: list[float] = []
    errors: list[str] = []
    t0 = time.monotonic()
    for i in range(writes):
        try:
            t1 = time.monotonic()
            async with session_scope() as session:
                target_id = (await session.execute(
                    select(Target.id).order_by(Target.created_at).limit(1)
                )).scalar()
                await session.execute(
                    update(Target)
                    .where(Target.id == target_id)
                    .values(last_checked_at=__import__("datetime").datetime.now(__import__("datetime").timezone.utc))
                )
            waits.append((time.monotonic() - t1) * 1000)
        except Exception as exc:  # noqa: BLE001
            errors.append(str(exc)[:120])
        await asyncio.sleep(0.001)
    queue.put({
        "worker": worker_id,
        "writes": writes,
        "seconds": round(time.monotonic() - t0, 2),
        "busy_errors": sum("locked" in e.lower() or "busy" in e.lower() for e in errors),
        "other_errors": len(errors) - sum("locked" in e.lower() or "busy" in e.lower() for e in errors),
        "first_error": errors[0] if errors else None,
        "wait_p50_ms": round(statistics.median(waits), 2) if waits else None,
        "wait_max_ms": round(max(waits), 2) if waits else None,
        "pragma": pragma,
    })


async def setup() -> None:
    from apps.bootstrap import bootstrap_sqlite
    from packages.db.models import Platform, Target
    from packages.db.session import session_scope
    from sqlalchemy import insert, select

    await bootstrap_sqlite()
    async with session_scope() as session:
        pid = (await session.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one()
        await session.execute(insert(Target), [
            {"platform_id": pid, "external_username": f"contend-{i}", "status": "active"}
            for i in range(20)
        ])


if __name__ == "__main__":
    os.environ["PERF_SQL_DB"] = str(DB)
    asyncio.run(setup())
    ctx = mp.get_context("spawn")
    queue: mp.Queue = ctx.Queue()  # type: ignore[valid-type]
    procs = [ctx.Process(target=child, args=(i, WRITES, queue)) for i in (1, 2)]
    t0 = time.monotonic()
    for p in procs:
        p.start()
    for p in procs:
        p.join(timeout=120)
    results = [queue.get(timeout=5) for _ in procs]
    report = {
        "writers": 2,
        "writes_each": WRITES,
        "wall_s": round(time.monotonic() - t0, 2),
        "workers": results,
        "total_busy_errors": sum(r["busy_errors"] for r in results),
    }
    print(json.dumps(report, indent=2))
    Path(os.environ["PERF_OUT"]).write_text(json.dumps(report, indent=2), encoding="utf-8")

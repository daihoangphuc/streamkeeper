"""Reference benchmark for a LATER round: cost of the duplicate created_at DESC index.

Migration 0022 (which dropped that index) was removed from this release: the
absolute gain is negligible at the real insert rate (~1 session row per stream),
while a DB stamped 0022 would break `alembic upgrade head` on rollback. This
script is kept only as a reusable measurement harness, NOT as justification for
an active migration. Run from repo root:

    python scripts/perf_migration_0022.py

Builds two throwaway SQLite DBs whose only difference is index
`idx_recording_sessions_created_at_desc` from 0003, inserts ROWS rows per run,
and compares EXPLAIN QUERY PLAN for queries touching recording_sessions.
No Docker/VPS needed; numbers are local and relative, not production p95.
"""
from __future__ import annotations

import os
import sqlite3
import statistics
import tempfile
import time
import uuid

ROWS = 6000
RUNS = 9

BASE_INDEXES = [
    "CREATE INDEX idx_sessions_claimable ON recording_sessions(status) WHERE status='pending'",
    "CREATE INDEX idx_recording_sessions_target_id ON recording_sessions(target_id)",
    "CREATE INDEX idx_recording_sessions_status ON recording_sessions(status)",
    "CREATE INDEX ix_recording_sessions_created_at ON recording_sessions(created_at)",
]
DUP = "CREATE INDEX idx_recording_sessions_created_at_desc ON recording_sessions(created_at DESC)"
DDL = """
CREATE TABLE recording_sessions (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    worker_id TEXT,
    started_at TEXT,
    ended_at TEXT,
    heartbeat_at TEXT,
    quality TEXT,
    error_message TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""
QUERIES = {
    "recent_300": "SELECT id FROM recording_sessions ORDER BY created_at DESC LIMIT 300",
    "by_target_recent": "SELECT id FROM recording_sessions WHERE target_id=? ORDER BY created_at DESC LIMIT 50",
    "claimable": "SELECT id FROM recording_sessions WHERE status='pending' LIMIT 10",
}


def build(with_dup: bool) -> str:
    fd, path = tempfile.mkstemp(suffix=".sqlite3")
    os.close(fd)
    con = sqlite3.connect(path)
    con.execute(DDL)
    for ddl in BASE_INDEXES:
        con.execute(ddl)
    if with_dup:
        con.execute(DUP)
    con.commit()
    con.close()
    return path


def insert_run(with_dup: bool) -> float:
    path = build(with_dup)
    con = sqlite3.connect(path)
    target = str(uuid.uuid4())
    rows = [
        (str(uuid.uuid4()), target, "done", "w1", None, None, None, "source", None, 0,
         f"2026-01-01 00:{i // 60:02d}:{i % 60:02d}")
        for i in range(ROWS)
    ]
    t0 = time.perf_counter()
    con.executemany(
        "INSERT INTO recording_sessions "
        "(id,target_id,status,worker_id,started_at,ended_at,heartbeat_at,quality,error_message,retry_count,created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        rows,
    )
    con.commit()
    elapsed = time.perf_counter() - t0
    con.close()
    os.remove(path)
    return elapsed


def plans(with_dup: bool) -> dict[str, list[str]]:
    path = build(with_dup)
    con = sqlite3.connect(path)
    out: dict[str, list[str]] = {}
    for name, sql in QUERIES.items():
        params = (str(uuid.uuid4()),) if name == "by_target_recent" else ()
        out[name] = [row[3] for row in con.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall()]
    con.close()
    os.remove(path)
    return out


def main() -> None:
    with_dup_times: list[float] = []
    without_times: list[float] = []
    for i in range(RUNS):
        # Alternate order to reduce warm-cache / scheduling bias.
        if i % 2 == 0:
            with_dup_times.append(insert_run(True))
            without_times.append(insert_run(False))
        else:
            without_times.append(insert_run(False))
            with_dup_times.append(insert_run(True))

    without = statistics.median(without_times)
    with_dup = statistics.median(with_dup_times)
    print(f"rows per run: {ROWS}, runs: {RUNS}")
    print(f"WITHOUT desc index median: {without*1000:.2f} ms  (mean {statistics.mean(without_times)*1000:.2f} ms)")
    print(f"WITH    desc index median: {with_dup*1000:.2f} ms  (mean {statistics.mean(with_dup_times)*1000:.2f} ms)")
    print(f"delta (with - without): {(with_dup-without)*1000:+.2f} ms = {(with_dup-without)/without*100:+.2f}%")
    print("query plans WITHOUT:", plans(False))
    print("query plans WITH   :", plans(True))


if __name__ == "__main__":
    main()

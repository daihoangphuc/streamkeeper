"""Seed a throwaway SQLite DB with realistic data for local performance audits.

Usage (PowerShell, from repo root):
  $env:PERF_DB="C:/Users/DV/AppData/Local/Temp/opencode/sk-audit2/perf.db"
  & backend\\.venv\\Scripts\\python.exe scripts/perf_local_seed.py

Never reads .env and never touches sqlite_data / tg_cache / scratch / media.
"""
from __future__ import annotations

import os
import sys
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
sys.path.insert(0, str(BACKEND))

DB = os.environ["PERF_DB"].replace("\\", "/")
os.environ["ENV"] = "development"
os.environ["SECRET_KEY"] = "perf-local-only-key"
os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{DB}"
os.environ["STORAGE_BACKEND"] = "local"
os.environ["RATE_LIMIT_API_REQUESTS_PER_MINUTE"] = "1000000"

API_KEY = "sk_perf_local_audit_key"
NODE_TOKEN = "node_perf_local_audit_token"

TARGETS = 50
USERS = 200
RECORDINGS = 5000
NODES = 20


async def main() -> None:
    from sqlalchemy import insert, select

    from apps.api.auth import hash_api_key
    from apps.api.routers.nodes import _hash_node_token
    from apps.bootstrap import bootstrap_sqlite
    from packages.db.models import (
        EdgeNodeToken,
        Platform,
        RecordingFile,
        RecordingSession,
        Target,
        User,
        UserTarget,
        WorkerNode,
    )
    from packages.db.session import session_scope

    await bootstrap_sqlite()

    now = datetime.now(UTC)
    async with session_scope() as s:
        platform_id = (await s.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one()

        # Admin (the one we benchmark with) + filler users so the api_key_hash
        # lookup has a non-trivial table to scan.
        users = [
            {
                "id": uuid.uuid4(),
                "email": "perf-admin@example.local" if i == 0 else f"perf-user-{i}@example.local",
                "name": "perf-admin" if i == 0 else f"user-{i}",
                "api_key_hash": hash_api_key(API_KEY) if i == 0 else hash_api_key(f"sk_perf_filler_{i}"),
                "role": "owner" if i == 0 else "viewer",
            }
            for i in range(USERS)
        ]
        await s.execute(insert(User), users)
        admin_id = users[0]["id"]

        targets = [
            {
                "id": uuid.uuid4(),
                "platform_id": platform_id,
                "external_username": f"perf_target_{i}",
                "display_name": f"Target {i}",
                "status": "active",
                "check_interval_seconds": 60,
                "is_live": i % 7 == 0,
            }
            for i in range(TARGETS)
        ]
        await s.execute(insert(Target), targets)
        await s.execute(
            insert(UserTarget),
            [{"user_id": admin_id, "target_id": t["id"]} for t in targets],
        )

        node_rows = [
            {
                "id": uuid.uuid4(),
                "node_name": f"perf-node-{i}",
                "hostname": f"node{i}.local",
                "status": "online" if i % 2 else "offline",
                "last_heartbeat_at": now - timedelta(seconds=i),
            }
            for i in range(NODES)
        ]
        await s.execute(insert(WorkerNode), node_rows)
        await s.execute(
            insert(EdgeNodeToken),
            [
                {
                    "id": uuid.uuid4(),
                    "node_id": node_rows[0]["id"],
                    "token_hash": _hash_node_token(NODE_TOKEN),
                    "scopes": [
                        "heartbeat", "jobs", "progress", "upload", "export", "admin"
                    ],
                    "expires_at": now + timedelta(days=365),
                }
            ],
        )

        # Stagger created_at so the hot SSE/recordings ORDER BY has realistic spread.
        sessions, files = [], []
        for i in range(RECORDINGS):
            sid = uuid.uuid4()
            created = now - timedelta(minutes=i)
            sessions.append(
                {
                    "id": sid,
                    "target_id": targets[i % TARGETS]["id"],
                    "status": "done",
                    "worker_id": node_rows[i % NODES]["node_name"],
                    "created_at": created,
                    "progress_total": 100,
                    "progress_done": 100,
                }
            )
            files.append(
                {
                    "id": uuid.uuid4(),
                    "session_id": sid,
                    "storage_key": f"perf/{i}/index.m3u8",
                    "state": "active",
                    "format": "hls",
                    "segment_count": 60,
                    "file_size_bytes": 24 * 1024 * 1024,
                    "created_at": created,
                }
            )
        for start in range(0, RECORDINGS, 500):
            await s.execute(insert(RecordingSession), sessions[start : start + 500])
        for start in range(0, RECORDINGS, 500):
            await s.execute(insert(RecordingFile), files[start : start + 500])

    print(
        f"seeded db={DB} users={USERS} targets={TARGETS} "
        f"recordings={RECORDINGS} nodes={NODES}"
    )
    print(f"API_KEY={API_KEY}")
    print(f"NODE_TOKEN={NODE_TOKEN}")


import asyncio

asyncio.run(main())

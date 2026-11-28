"""Empirical load test driving the compiled Rust Pingora Gateway + FastAPI API + SQLite WAL.

Seeds 200 targets and sample recordings, starts uvicorn (FastAPI) and
streamkeeper-gateway (Pingora), executes concurrent client requests across
SPA static assets, REST API routes, and signed HLS /media cache hits with Range 206,
and reports p50/p95/p99 latency, RPS, error rate, and process RSS memory.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import httpx
import psutil

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _sign_prefix(prefix: str, exp: int, secret: str) -> str:
    msg = f"prefix:{prefix}:{exp}".encode()
    return hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, round((pct / 100.0) * (len(sorted_vals) - 1))))
    return sorted_vals[idx]


async def _wait_http(url: str, headers: dict[str, str] | None = None, timeout_s: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_s
    async with httpx.AsyncClient(timeout=2.0) as client:
        while time.monotonic() < deadline:
            try:
                r = await client.get(url, headers=headers)
                if r.status_code < 500:
                    return
            except httpx.HTTPError:
                await asyncio.sleep(0.15)
                continue
            await asyncio.sleep(0.15)
    raise TimeoutError(f"Service did not become ready at {url}")


async def _drive_load(
    gw_base: str,
    api_key: str,
    signed_seg_path: str,
    concurrency: int,
    total_requests: int,
) -> dict[str, object]:
    latencies_ms: list[float] = []
    errors = 0
    status_counts: dict[int, int] = {}
    headers_api = {"Authorization": f"Bearer {api_key}"}

    limits = httpx.Limits(max_connections=concurrency + 10, max_keepalive_connections=concurrency)
    async with httpx.AsyncClient(base_url=gw_base, limits=limits, timeout=10.0) as client:
        sem = asyncio.Semaphore(concurrency)

        async def _one(i: int) -> None:
            nonlocal errors
            async with sem:
                mod = i % 5
                t0 = time.perf_counter()
                try:
                    if mod == 0:
                        r = await client.get("/api/v1/targets", headers=headers_api)
                    elif mod == 1:
                        r = await client.get("/api/v1/recordings", headers=headers_api)
                    elif mod == 2:
                        r = await client.get("/api/v1/overview/snapshot", headers=headers_api)
                    elif mod == 3:
                        r = await client.get("/")
                    else:
                        r = await client.get(signed_seg_path, headers={"Range": "bytes=0-1023"})
                    status_counts[r.status_code] = status_counts.get(r.status_code, 0) + 1
                    if r.status_code >= 400:
                        errors += 1
                except httpx.HTTPError:
                    errors += 1
                finally:
                    latencies_ms.append((time.perf_counter() - t0) * 1000.0)

        t_start = time.perf_counter()
        await asyncio.gather(*(_one(i) for i in range(total_requests)))
        wall = time.perf_counter() - t_start

    latencies_ms.sort()
    return {
        "total_requests": total_requests,
        "concurrency": concurrency,
        "wall_seconds": round(wall, 3),
        "rps": round(total_requests / max(wall, 0.001), 1),
        "errors": errors,
        "error_rate_pct": round((errors / total_requests) * 100.0, 2),
        "status_counts": status_counts,
        "latency_ms": {
            "p50": round(_percentile(latencies_ms, 50), 2),
            "p95": round(_percentile(latencies_ms, 95), 2),
            "p99": round(_percentile(latencies_ms, 99), 2),
            "max": round(max(latencies_ms) if latencies_ms else 0.0, 2),
        },
    }


def _build_gateway_binary() -> Path:
    exe_name = "streamkeeper-gateway.exe" if os.name == "nt" else "streamkeeper-gateway"
    existing = [
        p
        for p in (
            ROOT / "gateway" / "target" / "release" / exe_name,
            ROOT / "gateway" / "target" / "debug" / exe_name,
        )
        if p.is_file()
    ]
    if existing:
        return max(existing, key=lambda p: p.stat().st_mtime)
    subprocess.run(
        ["cargo", "build", "--manifest-path", str(ROOT / "gateway" / "Cargo.toml"), "--release", "--locked"],
        check=True,
    )
    return ROOT / "gateway" / "target" / "release" / exe_name


async def _seed_db(db_file: Path, api_key: str) -> str:
    os.environ["ENV"] = "development"
    os.environ["SECRET_KEY"] = "benchmark-strong-secret-key-at-least-32b"
    os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    os.environ["STORAGE_BACKEND"] = "local"

    from apps.api.auth import hash_api_key
    from apps.bootstrap import bootstrap_sqlite
    from packages.db.models import (
        Platform,
        RecordingFile,
        RecordingSession,
        Target,
        User,
        UserRecording,
        UserTarget,
    )
    from packages.db.session import engine, session_scope
    from sqlalchemy import insert, select

    await bootstrap_sqlite()
    async with session_scope() as session:
        user = User(
            id=uuid.uuid4(),
            email="bench@streamkeeper.local",
            api_key_hash=hash_api_key(api_key),
            role="owner",
        )
        session.add(user)
        await session.flush()
        pid = (await session.execute(select(Platform.id).where(Platform.code == "tiktok"))).scalar_one()

        targets_rows = [
            {
                "id": uuid.uuid4(),
                "platform_id": pid,
                "external_username": f"bench_target_{i:03d}",
                "status": "active",
                "quality_pref": "source",
                "check_interval_seconds": 60,
            }
            for i in range(200)
        ]
        await session.execute(insert(Target), targets_rows)
        await session.execute(
            insert(UserTarget),
            [{"user_id": user.id, "target_id": t["id"]} for t in targets_rows],
        )

        rec_key = f"tiktok/bench_target_000/{uuid.uuid4()}/master.m3u8"
        sess_id = uuid.uuid4()
        rf_id = uuid.uuid4()
        session.add(RecordingSession(id=sess_id, target_id=targets_rows[0]["id"], status="completed"))
        await session.flush()
        session.add(
            RecordingFile(
                id=rf_id,
                session_id=sess_id,
                storage_key=rec_key,
                format="hls",
                state="active",
                file_size_bytes=65536,
                duration_seconds=20,
            )
        )
        await session.flush()
        session.add(UserRecording(user_id=user.id, recording_file_id=rf_id))
    await engine.dispose()
    return rec_key


def main() -> int:
    gw_bin = _build_gateway_binary()
    tmp = Path(tempfile.mkdtemp(prefix="sk-load-bench-"))
    db_file = tmp / "bench.db"
    static_root = tmp / "srv"
    media_root = tmp / "media"
    scratch_root = tmp / "scratch"
    static_root.mkdir()
    media_root.mkdir()
    scratch_root.mkdir()
    (static_root / "index.html").write_text("<!doctype html><html><body>StreamKeeper</body></html>", encoding="utf-8")

    api_key = "sk_bench_" + uuid.uuid4().hex
    secret = "benchmark-strong-secret-key-at-least-32b"
    rec_key = asyncio.run(_seed_db(db_file, api_key))
    prefix = rec_key.rsplit("/", 1)[0]
    seg_rel = f"{prefix}/seg_00000.ts"
    seg_disk = media_root / seg_rel
    seg_disk.parent.mkdir(parents=True, exist_ok=True)
    seg_disk.write_bytes(os.urandom(16 * 1024))

    exp = int(time.time()) + 3600
    sig = _sign_prefix(prefix, exp, secret)
    signed_seg_path = f"/media/{seg_rel}?exp={exp}&sig={sig}&p=1"

    api_port = _free_port()
    gw_port = _free_port()

    env_api = {
        **os.environ,
        "ENV": "production",
        "SECRET_KEY": secret,
        "DATABASE_URL": f"sqlite+aiosqlite:///{db_file.as_posix()}",
        "STORAGE_BACKEND": "local",
        "LOCAL_MEDIA_ROOT": str(media_root),
        "RECORDER_LOCAL_SCRATCH_DIR": str(scratch_root),
        "TRUSTED_HOSTS": "localhost,127.0.0.1,api",
        "RATE_LIMIT_API_REQUESTS_PER_MINUTE": "5000",
        "TELEGRAM_BOT_TOKEN": "123456:bench_dummy",
        "TELEGRAM_CHAT_ID": "-100123456",
    }
    env_gw = {
        **os.environ,
        "ENV": "production",
        "SECRET_KEY": secret,
        "GATEWAY_LISTEN": f"127.0.0.1:{gw_port}",
        "API_UPSTREAM": f"127.0.0.1:{api_port}",
        "STATIC_ROOT": str(static_root),
        "MEDIA_CACHE_ROOT": str(media_root),
        "TRUSTED_HOSTS": "localhost,127.0.0.1,api",
        "RATE_LIMIT_API_REQUESTS_PER_MINUTE": "5000",
        "GATEWAY_THREADS": "1",
    }

    py_exe = sys.executable
    api_proc = subprocess.Popen(
        [py_exe, "-m", "uvicorn", "apps.api.main:app", "--host", "127.0.0.1", "--port", str(api_port), "--no-access-log"],
        cwd=str(BACKEND_DIR),
        env=env_api,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    gw_proc = subprocess.Popen(
        [str(gw_bin)],
        cwd=str(ROOT / "gateway"),
        env=env_gw,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )

    try:
        asyncio.run(_wait_http(f"http://127.0.0.1:{api_port}/healthz"))
        asyncio.run(_wait_http(f"http://127.0.0.1:{gw_port}/"))

        result = asyncio.run(
            _drive_load(
                f"http://127.0.0.1:{gw_port}",
                api_key=api_key,
                signed_seg_path=signed_seg_path,
                concurrency=50,
                total_requests=1000,
            )
        )
        api_rss_mb = round(psutil.Process(api_proc.pid).memory_info().rss / (1024**2), 2)
        gw_rss_mb = round(psutil.Process(gw_proc.pid).memory_info().rss / (1024**2), 2)
        result["memory_rss_mb"] = {"api": api_rss_mb, "gateway": gw_rss_mb}

        print(json.dumps(result, indent=2))
        if result["errors"] != 0:
            return 1
        return 0
    finally:
        for p in (gw_proc, api_proc):
            p.terminate()
            try:
                p.wait(timeout=5)
            except subprocess.TimeoutExpired:
                p.kill()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())

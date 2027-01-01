"""Contract checks for Pingora gateway integration, Compose resource allocation, and HMAC parity."""
from __future__ import annotations

import time
from pathlib import Path

from packages.storage.signing import SignedUrlMixin

ROOT = Path(__file__).resolve().parents[2]


class _Signer(SignedUrlMixin):
    def __init__(self, secret: str) -> None:
        self._secret = secret.encode("utf-8")
        self._expiry = 3600


def test_compose_reallocated_for_2cpu_1gb_and_pingora_gateway():
    base = (ROOT / "docker/docker-compose.sqlite.yml").read_text(encoding="utf-8")
    prod = (ROOT / "docker/docker-compose.sqlite.prod.yml").read_text(encoding="utf-8")

    # Watchtower removed to reclaim ~64 MiB cap
    assert "watchtower:" not in base
    assert "watchtower:" not in prod

    # Hardcoded 1.2s bottleneck replaced with env var
    assert "TELEGRAM_MIN_UPLOAD_INTERVAL: 1.2" not in base
    assert "TELEGRAM_MIN_UPLOAD_INTERVAL: ${TELEGRAM_MIN_UPLOAD_INTERVAL:-0.35}" in base

    # Rebalanced caps & new scalability knobs
    assert "${WORKER_MEM_LIMIT:-448m}" in base
    assert "${WORKER_PIDS_LIMIT:-256}" in base
    assert "${API_MEM_LIMIT:-256m}" in base
    assert "${CADDY_MEM_LIMIT:-32m}" in base
    assert "${RECORDER_MAX_CONCURRENT_SESSIONS:-8}" in base
    assert "${MAX_TARGETS_PER_USER:-200}" in base
    assert "${HLS_SEGMENT_SECONDS:-8}" in base

    # Gateway (service caddy) receives SECRET_KEY & TRUSTED_HOSTS for in-process HMAC + host check
    assert '"--limit-concurrency", "128", "--backlog", "256"' in base
    assert 'GATEWAY_LISTEN: "0.0.0.0:80"' in base
    assert 'API_UPSTREAM: "api:8000"' in base
    assert "GATEWAY_THREADS: ${GATEWAY_THREADS:-1}" in base
    assert "http://127.0.0.1:80/" in prod
    assert "--healthcheck" in prod


def test_frontend_dockerfile_builds_pingora_gateway_without_xcaddy():
    df = (ROOT / "docker/frontend.Dockerfile").read_text(encoding="utf-8")
    assert "streamkeeper-gateway" in df
    assert "cargo build --release --locked" in df
    assert "xcaddy" not in df
    assert "wget" not in df
    # FE SPA is deployed separately to Cloudflare Workers; VPS image stays API/media-only.
    assert "node:22-alpine" not in df
    assert "npm run build" not in df
    assert "rust:1.95-alpine3.23" in df
    assert "alpine:3.23" in df
    assert "cmake" in df
    assert "libgcc" in df
    assert "/usr/local/bin/streamkeeper-gateway --version" in df


def test_signing_vectors_match_rust_gateway_signing_module():
    rust_signing = (ROOT / "gateway/src/signing.rs").read_text(encoding="utf-8")
    signer = _Signer("super-secret-key")
    exp = int(time.time()) + 3600

    assert signer.verify("tiktok/u/s/thumb.webp", str(exp), signer._sign("tiktok/u/s/thumb.webp", exp, False), False)
    # Manifest-bound prefix grant verifies for segment siblings...
    manifest_sig = signer._sign_prefix("tiktok/u/s", exp, manifest_name="index.m3u8")
    assert signer.verify_prefix(
        "tiktok/u/s/seg_00005.ts", str(exp), manifest_sig, manifest_name="index.m3u8"
    )
    assert signer.verify_prefix(
        "tiktok/u/s/index.m3u8", str(exp), manifest_sig, manifest_name="index.m3u8"
    )
    # ...but bare prefix grants (p=1 without r/m) are rejected everywhere.
    assert not signer.verify_prefix(
        "tiktok/u/s/seg_00005.ts", str(exp), signer._sign_prefix("tiktok/u/s", exp)
    )
    assert "prefix:{prefix}:{exp_i}:manifest:{raw_m}" in rust_signing
    assert "{clean_key}:{exp_i}:" in rust_signing

"""Regression tests for Cloudflare Free-Tier upgrades (R2 SigV4 offload, CSP parity, IaC script)."""
from __future__ import annotations

import hashlib
import importlib.util
import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from apps.api.middleware import _STRICT_CSP
from apps.api.routers import _telegram_media
from packages.core.settings import Settings
from packages.storage.r2_offload import (
    R2OffloadClient,
    is_r2_configured,
    is_r2_thumbnail_key,
    mirror_backup_to_r2,
    mirror_thumbnail_to_r2,
    sign_aws_sigv4_headers,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


def test_r2_key_filter_and_aws_sigv4_signing():
    assert is_r2_thumbnail_key("sess-1/thumb.webp") is True
    assert is_r2_thumbnail_key("sess-1/thumb.jpg") is True
    assert is_r2_thumbnail_key("sess-1/storyboard.jpg") is True
    assert is_r2_thumbnail_key("sess-1/seg_00001.ts") is False
    assert is_r2_thumbnail_key("backups/streamkeeper-20261202.db.gz") is False
    assert is_r2_thumbnail_key("../escape/thumb.webp") is False

    payload = b"hello-r2"
    url, headers = sign_aws_sigv4_headers(
        method="PUT",
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        key="sess-1/thumb.webp",
        access_key_id="AKIA_TEST_KEY",
        secret_access_key="SECRET_TEST_KEY",
        payload_sha256=hashlib.sha256(payload).hexdigest(),
        content_type="image/webp",
        now_utc=datetime(2026, 12, 2, 12, 0, 0, tzinfo=UTC),
    )
    assert url == "https://acc12345678.r2.cloudflarestorage.com/streamkeeper-assets/sess-1/thumb.webp"
    assert headers["x-amz-date"] == "20261202T120000Z"
    assert headers["Content-Type"] == "image/webp"
    assert headers["Authorization"].startswith(
        "AWS4-HMAC-SHA256 Credential=AKIA_TEST_KEY/20261202/auto/s3/aws4_request, "
        "SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature="
    )


@pytest.mark.asyncio
async def test_r2_offload_client_put_get_delete_and_noop_when_unconfigured(tmp_path):
    # Disabled by default -> clean no-op
    empty_cfg = Settings(secret_key="test", database_url="sqlite+aiosqlite:///tmp/r2_empty.db")
    assert is_r2_configured(empty_cfg) is False
    src = tmp_path / "thumb.webp"
    src.write_bytes(b"RIFFwebp")
    assert await mirror_thumbnail_to_r2(empty_cfg, str(src), "s1/thumb.webp", "image/webp") is False
    assert await mirror_backup_to_r2(empty_cfg, str(src), "backups/test.db.gz") is False

    # Active client roundtrip via MockTransport (zero network)
    store: dict[str, bytes] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"].startswith("AWS4-HMAC-SHA256 ")
        if request.method == "PUT":
            store[request.url.path] = request.content
            return httpx.Response(200)
        if request.method == "GET":
            data = store.get(request.url.path)
            return httpx.Response(200, content=data) if data is not None else httpx.Response(404)
        if request.method == "DELETE":
            store.pop(request.url.path, None)
            return httpx.Response(204)
        return httpx.Response(405)

    client = R2OffloadClient(
        endpoint_url="https://acc12345678.r2.cloudflarestorage.com",
        bucket="streamkeeper-assets",
        access_key_id="AKIA_TEST",
        secret_access_key="SECRET_TEST",
    )
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http_client:
        assert await client.put_file(str(src), "s1/thumb.webp", "image/webp", client=http_client) is True
        dst = tmp_path / "downloaded.webp"
        assert await client.download_to_file("s1/thumb.webp", str(dst), client=http_client) is True
        assert dst.read_bytes() == b"RIFFwebp"
        assert await client.delete_object("s1/thumb.webp", client=http_client) is True
        assert await client.download_to_file("s1/thumb.webp", str(tmp_path / "miss.webp"), client=http_client) is False


@pytest.mark.asyncio
async def test_telegram_media_cache_fill_prefers_r2_for_thumbnails(tmp_path, monkeypatch):
    cache_dir = tmp_path / "cache"
    cache_dir.mkdir()

    class _DummyStore:
        def __init__(self) -> None:
            self.cache_dir = str(cache_dir)
            self.client = SimpleNamespace()

        def cache_path_for(self, key: str) -> str:
            return str(cache_dir / key)

    async def fake_r2_fetch(_settings, key: str, dest_path: str) -> bool:
        assert key == "sess-r2/thumb.webp"
        Path(dest_path).write_bytes(b"RIFF_FROM_R2")
        return True

    async def fail_if_telegram_called(*_args, **_kwargs):
        raise AssertionError("Telegram Bot API should not be called on R2 thumbnail hit")

    monkeypatch.setattr(_telegram_media, "fetch_r2_thumbnail_to_file", fake_r2_fetch)
    monkeypatch.setattr(_telegram_media, "get_or_refresh_file_path", fail_if_telegram_called)

    cfg = Settings(
        secret_key="test",
        database_url="sqlite+aiosqlite:///tmp/r2_hit.db",
        telegram_cache_dir=str(cache_dir),
    )
    store = _DummyStore()
    await _telegram_media._download_key_to_cache(store, "sess-r2/thumb.webp", cfg)
    assert (cache_dir / "sess-r2/thumb.webp").read_bytes() == b"RIFF_FROM_R2"


def test_csp_parity_across_cloudflare_headers_pingora_and_fastapi():
    cf_headers = (REPO_ROOT / "frontend/public/_headers").read_text(encoding="utf-8")
    rust_static = (REPO_ROOT / "gateway/src/static_files.rs").read_text(encoding="utf-8")

    required_tokens = (
        "'sha256-g5ilR/Fo01cQ4hCcETeHUmEYApEGTuaOa11fDLb4eKs='",
        "https://challenges.cloudflare.com",
        "https://static.cloudflareinsights.com",
        "https://cloudflareinsights.com",
        "frame-src 'self' https://challenges.cloudflare.com",
        "frame-ancestors 'none'",
    )
    for token in required_tokens:
        assert token in _STRICT_CSP, f"FastAPI CSP missing: {token}"
        assert token in cf_headers, f"Cloudflare _headers CSP missing: {token}"
        assert token in rust_static, f"Pingora Gateway CSP missing: {token}"


def test_cloudflare_setup_script_free_tier_limits_and_dry_run(capsys):
    script_path = REPO_ROOT / "scripts/cloudflare_setup.py"
    spec = importlib.util.spec_from_file_location("cloudflare_setup", script_path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    waf_rules = mod.build_waf_custom_rules("streamkeeper.phucndh.tech")
    assert len(waf_rules) == 5, "Cloudflare Free tier allows at most 5 WAF custom rules"
    for rule in waf_rules:
        assert " starts_with " not in rule["expression"], (
            "Cloudflare Wirefilter requires starts_with(field, prefix) function call syntax"
        )

    rl_rules = mod.build_edge_rate_limit_rules()
    assert len(rl_rules) == 1, "Cloudflare Free tier allows at most 1 rate limiting rule"
    assert rl_rules[0]["ratelimit"]["period"] == 10
    assert " starts_with " not in rl_rules[0]["expression"]

    zt = mod.build_zero_trust_staging_app("staging.streamkeeper.phucndh.tech", ["admin@example.com"])
    assert zt["application"]["http_only_cookie_attribute"] is True
    assert zt["policy"]["include"] == [{"email": {"email": "admin@example.com"}}]

    rc = mod.main(["--admin-emails", "admin@example.com"])
    assert rc == 0
    out = capsys.readouterr().out
    payload = json.loads(out.split("\n", 1)[1])
    assert payload["waf_custom_rules_count"] == 5
    assert payload["r2_bucket"] == "streamkeeper-assets"

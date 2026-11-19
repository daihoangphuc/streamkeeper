"""Guard the Caddy streaming/precompression contract (static config check)."""
from __future__ import annotations

from pathlib import Path

_CADDYFILE = Path(__file__).resolve().parents[2] / "docker/Caddyfile"


def test_sse_excluded_from_encoder_and_precompressed_order():
    text = _CADDYFILE.read_text(encoding="utf-8")
    assert "/api/v1/events/stream" in text
    assert "flush_interval -1" in text
    assert "precompressed br zstd gzip" in text
    assert "precompressed br gzip zstd" not in text


def test_font_cache_is_separate_from_spa_and_not_immutable():
    text = _CADDYFILE.read_text(encoding="utf-8")
    assert "@fonts path /fonts/*" in text
    assert 'header @fonts Cache-Control "public, max-age=604800"' in text
    # /fonts/* must not also match @spa, otherwise it receives `no-cache`.
    assert "not path /api/* /media/* /assets/* /fonts/*" in text
    assert 'header @spa Cache-Control "no-cache"' in text
    # immutable stays restricted to hashed assets; fonts are still not encoded.
    assert 'header @assets {\n\t\tCache-Control "public, max-age=31536000, immutable"' in text
    assert "*.woff2" in text

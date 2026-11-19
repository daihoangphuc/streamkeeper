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

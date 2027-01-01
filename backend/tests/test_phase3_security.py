"""Phase 3 security regressions: node credential lifetime/tier/scopes,
TikTok stream SSRF allowlist, trusted-proxy CIDRs, webhook log redaction,
and safe user-role default."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from apps.api.routers._node_scheduler import classify_node_tier
from apps.api.routers.nodes import _maybe_slide_node_token_expiry, _scopes_for_node
from apps.postprocess_worker.notify import _redacted_webhook_url
from packages.core.logging import _mask_string
from packages.core.net import is_allowed_tiktok_stream_url, is_trusted_proxy_peer
from packages.db.models import User


def test_node_token_slide_capped_at_absolute_deadline():
    created = datetime(2027, 1, 1, tzinfo=timezone.utc)
    row = SimpleNamespace(
        created_at=created,
        expires_at=created + timedelta(days=170),
    )
    now = created + timedelta(days=160)
    assert _maybe_slide_node_token_expiry(row, now) is True
    assert row.expires_at == created + timedelta(days=180)
    # Already at the cap: no further sliding.
    assert _maybe_slide_node_token_expiry(row, now + timedelta(days=10)) is False
    assert row.expires_at == created + timedelta(days=180)


def test_node_tier_admin_pinned_and_name_only_fallback():
    # Node-reported hostname/system_info cannot re-tier.
    assert classify_node_tier("edge-1", "machine-" + "a" * 32, {"os": {"cloud_provider": "smol"}}) == 1
    assert classify_node_tier("edge-nf-1", None, None) == 2
    assert classify_node_tier("edge-smol-1", None, None) == 3
    # Admin pin wins over name heuristic.
    assert classify_node_tier("edge-smol-1", None, None, admin_tier=1) == 1
    assert classify_node_tier("edge-1", None, None, admin_tier=3) == 3
    assert classify_node_tier("edge-1", None, None, admin_tier=99) == 1


def test_node_scopes_export_only_for_tier1():
    assert "export" in _scopes_for_node("edge-1", None)
    assert "export" not in _scopes_for_node("edge-nf-1", None)
    assert "export" not in _scopes_for_node("edge-1", 3)
    assert "export" in _scopes_for_node("edge-smol-1", 1)


def test_tiktok_stream_url_allowlist():
    assert is_allowed_tiktok_stream_url("https://pull-flv.tiktok.com/live.flv")
    assert is_allowed_tiktok_stream_url("https://p16-sign-sg.tiktokcdn.com/x.flv")
    assert not is_allowed_tiktok_stream_url("http://pull-flv.tiktok.com/live.flv")
    assert not is_allowed_tiktok_stream_url("https://169.254.169.254/latest/meta-data")
    assert not is_allowed_tiktok_stream_url("https://evil.example.com/live.flv")
    assert not is_allowed_tiktok_stream_url("https://tiktok.com.evil.example.com/x")
    assert is_allowed_tiktok_stream_url(
        "https://cdn.example.net/x.flv", extra_suffixes=".example.net"
    )


def test_trusted_proxy_cidrs_authoritative_when_configured():
    assert is_trusted_proxy_peer("172.18.0.5", cidrs="172.18.0.0/16")
    assert not is_trusted_proxy_peer("10.0.0.5", cidrs="172.18.0.0/16")
    assert not is_trusted_proxy_peer("gateway", cidrs="172.18.0.0/16")
    # Legacy default unchanged when unset.
    assert is_trusted_proxy_peer("10.0.0.5")
    assert not is_trusted_proxy_peer("8.8.8.8")


def test_webhook_url_redaction_and_log_masking():
    redacted = _redacted_webhook_url(
        "https://discord.com/api/webhooks/123456/secret-token-value"
    )
    assert "secret-token-value" not in redacted
    assert "123456" not in redacted
    assert redacted.startswith("https://discord.com")
    masked = _mask_string("POST https://hooks.slack.com/services/T00/B00/secret failed")
    assert "secret" not in masked
    masked = _mask_string("POST https://discord.com/api/webhooks/123/secret failed")
    assert "secret" not in masked


def test_user_role_default_is_member():
    assert User.__table__.c.role.default.arg == "member"

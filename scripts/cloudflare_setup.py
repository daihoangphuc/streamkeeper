#!/usr/bin/env python3
"""Idempotent Cloudflare Free-Tier Security & Edge Provisioning Script for StreamKeeper.

Provisions all Cloudflare Control-Plane upgrades that live outside `wrangler.jsonc`:
  1. WAF Custom Rules (5/5 Free Tier rules on `http_request_firewall_custom`)
  2. Edge Rate Limiting Rule (1/1 Free Tier rule on `http_ratelimit`: 10 req / 10s)
  3. Cloudflare Zero Trust Access Application + Allow Policy for Staging (Free <= 50 users)
  4. Cloudflare Web Analytics RUM site (prints `CF_WEB_ANALYTICS_TOKEN`)
  5. Cloudflare R2 bucket (`streamkeeper-assets`, Free 10 GB / $0 egress) + Lifecycle Rules
  6. Cloudflare Turnstile Managed Widget (Free unlimited, prints `TURNSTILE_SITE_KEY`)
  7. Cloudflare Workers KV Namespace (`streamkeeper-edge-state`, Free 1 GB / 100k reads/day)

Defaults to `--dry-run` (prints exact planned API payloads, performs ZERO writes).
Pass `--apply` with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`
in the environment to apply idempotently. Zero third-party dependencies (Python stdlib only).
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import urllib.error
import urllib.request
from typing import Any

CF_API_BASE = "https://api.cloudflare.com/client/v4"
MANAGED_RULE_PREFIX = "[StreamKeeper] "
HOSTNAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$")
CF_HEX_ID_RE = re.compile(r"^[A-Fa-f0-9]{32}$")
R2_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")


class CloudflareApiError(RuntimeError):
    """Structured error carrying HTTP status code from Cloudflare API."""

    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


def _validate_hostname(value: str, label: str) -> str:
    clean = value.strip().lower()
    if not clean or len(clean) > 253 or not HOSTNAME_RE.fullmatch(clean):
        raise ValueError(f"Invalid {label}: {value!r}")
    return clean


def _validate_cf_id(value: str, label: str) -> str:
    clean = value.strip()
    if not CF_HEX_ID_RE.fullmatch(clean):
        raise ValueError(f"Invalid {label} (expected 32-char hex ID)")
    return clean


def build_waf_custom_rules(prod_host: str) -> list[dict[str, Any]]:
    """Return exactly 5 Cloudflare Free-Tier WAF Custom Rules (Wirefilter syntax)."""
    prod_host = _validate_hostname(prod_host, "prod_host")
    return [
        {
            "description": f"{MANAGED_RULE_PREFIX}Block public metrics and OpenAPI docs",
            "expression": (
                f'(http.host eq "{prod_host}") and ('
                'http.request.uri.path eq "/metrics" or '
                'http.request.uri.path eq "/openapi.json" or '
                'starts_with(http.request.uri.path, "/docs") or '
                'starts_with(http.request.uri.path, "/redoc")'
                ")"
            ),
            "action": "block",
            "enabled": True,
        },
        {
            "description": f"{MANAGED_RULE_PREFIX}Block dotfile probes and path traversal",
            "expression": (
                '(http.request.uri.path contains "/.env") or '
                '(http.request.uri.path contains "/.git") or '
                '(http.request.uri.path contains "..") or '
                'starts_with(http.request.uri.path, "/wp-admin") or '
                'starts_with(http.request.uri.path, "/wp-login") or '
                'starts_with(http.request.uri.path, "/phpmyadmin")'
            ),
            "action": "block",
            "enabled": True,
        },
        {
            "description": f"{MANAGED_RULE_PREFIX}Allow POST only on billing webhooks",
            "expression": (
                'starts_with(http.request.uri.path, "/api/v1/billing/webhook/") and '
                '(http.request.method ne "POST")'
            ),
            "action": "block",
            "enabled": True,
        },
        {
            "description": f"{MANAGED_RULE_PREFIX}Challenge suspicious BFF login requests",
            "expression": (
                'starts_with(http.request.uri.path, "/bff/login") and '
                '(cf.threat_score gt 5 or not (http.user_agent contains "Mozilla"))'
            ),
            "action": "managed_challenge",
            "enabled": True,
        },
        {
            "description": f"{MANAGED_RULE_PREFIX}Block empty User-Agent on API and BFF routes",
            "expression": (
                '(http.user_agent eq "") and '
                '(starts_with(http.request.uri.path, "/api/") or starts_with(http.request.uri.path, "/bff/")) and '
                'not starts_with(http.request.uri.path, "/api/v1/billing/webhook/") and '
                'not starts_with(http.request.uri.path, "/api/v1/nodes/")'
            ),
            "action": "block",
            "enabled": True,
        },
    ]


def build_edge_rate_limit_rules() -> list[dict[str, Any]]:
    """Return 1/1 Cloudflare Free-Tier Edge Rate Limiting Rule (10 req / 10s per IP)."""
    return [
        {
            "description": f"{MANAGED_RULE_PREFIX}Rate limit BFF login and checkout order creation",
            "expression": (
                'starts_with(http.request.uri.path, "/bff/login") or '
                '(http.request.uri.path eq "/api/v1/billing/orders" and http.request.method eq "POST")'
            ),
            "action": "block",
            "enabled": True,
            "ratelimit": {
                "characteristics": ["cf.colo.id", "ip.src"],
                "period": 10,
                "requests_per_period": 10,
                "mitigation_timeout": 10,
            },
        }
    ]


def build_zero_trust_staging_app(staging_host: str, admin_emails: list[str]) -> dict[str, Any]:
    """Build Cloudflare Zero Trust Access App + Allow Policy payload for Staging."""
    staging_host = _validate_hostname(staging_host, "staging_host")
    include_rules = [{"email": {"email": e.strip().lower()}} for e in admin_emails if e.strip()]
    return {
        "application": {
            "name": "StreamKeeper Staging",
            "domain": staging_host,
            "type": "self_hosted",
            "session_duration": "24h",
            "auto_redirect_to_identity": False,
            "http_only_cookie_attribute": True,
            "same_site_cookie_attribute": "lax",
        },
        "policy": {
            "name": "Allow StreamKeeper Admins",
            "decision": "allow",
            "precedence": 1,
            "include": include_rules,
        },
    }


def _cf_request(
    method: str,
    path: str,
    token: str,
    payload: dict[str, Any] | None = None,
) -> dict[str, Any]:
    url = f"{CF_API_BASE}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method.upper(),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20.0) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise CloudflareApiError(
            f"Cloudflare API {method} {path} -> HTTP {exc.code}: {body}",
            status_code=exc.code,
        ) from exc


def _upsert_phase_ruleset(
    zone_id: str,
    phase: str,
    managed_rules: list[dict[str, Any]],
    token: str,
) -> dict[str, Any]:
    existing_rules: list[dict[str, Any]] = []
    try:
        current = _cf_request("GET", f"/zones/{zone_id}/rulesets/phases/{phase}/entrypoint", token)
        existing_rules = current.get("result", {}).get("rules", []) or []
    except CloudflareApiError as exc:
        # Only treat 404 (phase entrypoint does not exist yet) as empty ruleset;
        # abort on 429/5xx/401/403 so transient API errors never wipe existing rules.
        if exc.status_code == 404:
            existing_rules = []
        else:
            raise

    preserved = [
        r
        for r in existing_rules
        if not str(r.get("description", "")).startswith(MANAGED_RULE_PREFIX)
    ]
    merged = preserved + managed_rules
    return _cf_request(
        "PUT",
        f"/zones/{zone_id}/rulesets/phases/{phase}/entrypoint",
        token,
        {"rules": merged},
    )


def _ensure_zero_trust_staging(
    account_id: str,
    staging_host: str,
    admin_emails: list[str],
    token: str,
) -> str:
    if not admin_emails:
        return "skipped (pass --admin-emails to create Zero Trust Access policy)"
    spec = build_zero_trust_staging_app(staging_host, admin_emails)
    apps_resp = _cf_request("GET", f"/accounts/{account_id}/access/apps", token)
    existing = next(
        (a for a in (apps_resp.get("result") or []) if a.get("domain") == staging_host),
        None,
    )
    if existing:
        app_id = existing["id"]
        _cf_request("PUT", f"/accounts/{account_id}/access/apps/{app_id}", token, spec["application"])
        action = f"updated app {app_id}"
    else:
        created = _cf_request("POST", f"/accounts/{account_id}/access/apps", token, spec["application"])
        app_id = created["result"]["id"]
        action = f"created app {app_id}"

    policies_resp = _cf_request("GET", f"/accounts/{account_id}/access/apps/{app_id}/policies", token)
    existing_pol = next(
        (p for p in (policies_resp.get("result") or []) if p.get("name") == spec["policy"]["name"]),
        None,
    )
    if existing_pol:
        _cf_request(
            "PUT",
            f"/accounts/{account_id}/access/apps/{app_id}/policies/{existing_pol['id']}",
            token,
            spec["policy"],
        )
    else:
        _cf_request(
            "POST",
            f"/accounts/{account_id}/access/apps/{app_id}/policies",
            token,
            spec["policy"],
        )
    return f"{action} for {staging_host} ({len(admin_emails)} admin email(s))"


def _ensure_web_analytics(account_id: str, zone_id: str, prod_host: str, token: str) -> str:
    sites_resp = _cf_request("GET", f"/accounts/{account_id}/rum/site_info/list", token)
    for site in sites_resp.get("result") or []:
        if site.get("host") == prod_host:
            return f"existing site_tag={site.get('site_tag')} (set CF_WEB_ANALYTICS_TOKEN to this value)"
    created = _cf_request(
        "POST",
        f"/accounts/{account_id}/rum/site_info",
        token,
        {"host": prod_host, "zone_tag": zone_id, "auto_install": False},
    )
    tag = created.get("result", {}).get("site_tag")
    return f"created site_tag={tag} (set CF_WEB_ANALYTICS_TOKEN to this value)"


def build_r2_lifecycle_rules() -> list[dict[str, Any]]:
    """Return R2 Free-Tier lifecycle rules for transient prefixes only.

    ``hot/`` is intentionally NOT given a fixed TTL: mirrored segments/init
    objects follow their recording's lifecycle and are deleted by the backend
    deletion pipeline (or by the mirror race-deletion cleanup). Auto-expiring
    ``hot/`` after 5 days would break playback/seek of older archived recordings
    that are still alive.
    """
    return [
        {
            "id": "streamkeeper-expire-direct-exports-24h",
            "enabled": True,
            "conditions": {"prefix": "exports/"},
            "deleteObjectsTransition": {
                "condition": {"type": "Age", "maxAge": 86_400},
            },
        },
        {
            "id": "streamkeeper-expire-old-backups-14d",
            "enabled": True,
            "conditions": {"prefix": "backups/"},
            "deleteObjectsTransition": {
                "condition": {"type": "Age", "maxAge": 14 * 86_400},
            },
        },
    ]


def _ensure_r2_lifecycle_rules(
    account_id: str,
    bucket_name: str,
    rules: list[dict[str, Any]],
    token: str,
) -> str:
    try:
        _cf_request(
            "PUT",
            f"/accounts/{account_id}/r2/buckets/{bucket_name}/lifecycle",
            token,
            {"rules": rules},
        )
        return (
            f"applied {len(rules)} lifecycle rules on {bucket_name} "
            "(exports/ 24h, backups/ 14d; hot/ follows recording deletion)"
        )
    except RuntimeError as exc:
        return f"skipped/error applying R2 lifecycle rules: {exc}"


def _ensure_kv_namespace(account_id: str, title: str, token: str) -> str:
    try:
        resp = _cf_request("GET", f"/accounts/{account_id}/storage/kv/namespaces?per_page=100", token)
        for ns in resp.get("result") or []:
            if ns.get("title") == title:
                return f"existing id={ns.get('id')} (bind as SK_EDGE_STATE in wrangler.jsonc)"
        created = _cf_request(
            "POST",
            f"/accounts/{account_id}/storage/kv/namespaces",
            token,
            {"title": title},
        )
        ns_id = (created.get("result") or {}).get("id")
        return f"created id={ns_id} (bind as SK_EDGE_STATE in wrangler.jsonc)"
    except RuntimeError as exc:
        return f"skipped/error ensuring KV namespace {title}: {exc}"


def _ensure_r2_bucket(account_id: str, bucket_name: str, token: str) -> str:
    try:
        buckets_resp = _cf_request("GET", f"/accounts/{account_id}/r2/buckets", token)
        buckets = buckets_resp.get("result", {}).get("buckets") or []
        if any(b.get("name") == bucket_name for b in buckets):
            return f"already exists: {bucket_name}"
        _cf_request("POST", f"/accounts/{account_id}/r2/buckets", token, {"name": bucket_name})
        return f"created bucket: {bucket_name}"
    except RuntimeError as exc:
        return f"skipped/error (activate R2 Free Tier in Dashboard first if needed): {exc}"


def _ensure_turnstile_widget(account_id: str, prod_host: str, token: str) -> str:
    widgets_resp = _cf_request("GET", f"/accounts/{account_id}/challenges/widgets", token)
    for w in widgets_resp.get("result") or []:
        if prod_host in (w.get("domains") or []):
            return f"existing widget sitekey={w.get('sitekey')} (retrieve secret in Cloudflare Dashboard -> Turnstile)"
    created = _cf_request(
        "POST",
        f"/accounts/{account_id}/challenges/widgets",
        token,
        {
            "name": "StreamKeeper Login",
            "domains": [prod_host],
            "mode": "managed",
            "bot_fight_mode": False,
        },
    )
    res = created.get("result") or {}
    return (
        f"created widget sitekey={res.get('sitekey')} "
        "(copy secret from Cloudflare Dashboard -> Turnstile into `wrangler secret put TURNSTILE_SECRET_KEY`)"
    )


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Provision StreamKeeper Cloudflare Free-Tier WAF, Rate Limit, Zero Trust, R2, Turnstile, and Web Analytics."
    )
    parser.add_argument("--prod-host", default="streamkeeper.loc.cc")
    parser.add_argument("--staging-host", default="staging.streamkeeper.loc.cc")
    parser.add_argument("--r2-bucket", default="streamkeeper-assets")
    parser.add_argument("--kv-title", default="streamkeeper-edge-state")
    parser.add_argument(
        "--admin-emails",
        default="",
        help="Comma-separated admin emails allowed through Zero Trust Staging Access",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Execute Cloudflare API changes (omit for safe --dry-run preview)",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        prod_host = _validate_hostname(args.prod_host, "--prod-host")
        staging_host = _validate_hostname(args.staging_host, "--staging-host")
        if not R2_BUCKET_RE.fullmatch(args.r2_bucket.strip()):
            raise ValueError(f"Invalid --r2-bucket: {args.r2_bucket!r}")
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    args.prod_host = prod_host
    args.staging_host = staging_host
    args.r2_bucket = args.r2_bucket.strip()
    admin_emails = [e.strip() for e in args.admin_emails.split(",") if e.strip()]
    waf_rules = build_waf_custom_rules(args.prod_host)
    rl_rules = build_edge_rate_limit_rules()
    zt_spec = build_zero_trust_staging_app(args.staging_host, admin_emails)
    r2_lifecycle = build_r2_lifecycle_rules()

    if not args.apply:
        print("=== DRY RUN (pass --apply with CLOUDFLARE_API_TOKEN/ACCOUNT_ID/ZONE_ID to apply) ===")
        print(
            json.dumps(
                {
                    "waf_custom_rules_count": len(waf_rules),
                    "waf_custom_rules": waf_rules,
                    "edge_rate_limit_rules": rl_rules,
                    "zero_trust_staging": zt_spec,
                    "web_analytics_host": args.prod_host,
                    "r2_bucket": args.r2_bucket,
                    "r2_lifecycle_rules": r2_lifecycle,
                    "kv_namespace_title": args.kv_title,
                    "turnstile_host": args.prod_host,
                },
                indent=2,
            )
        )
        return 0

    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    zone_id = os.environ.get("CLOUDFLARE_ZONE_ID", "").strip()
    if not token or not account_id or not zone_id:
        print(
            "ERROR: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and CLOUDFLARE_ZONE_ID are required for --apply.",
            file=sys.stderr,
        )
        return 2
    try:
        account_id = _validate_cf_id(account_id, "CLOUDFLARE_ACCOUNT_ID")
        zone_id = _validate_cf_id(zone_id, "CLOUDFLARE_ZONE_ID")
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    had_error = False
    steps: list[tuple[str, Any]] = [
        (
            "1/8 Applying WAF Custom Rules (5/5 Free Tier)...",
            lambda: (_upsert_phase_ruleset(zone_id, "http_request_firewall_custom", waf_rules, token), "OK")[1],
        ),
        (
            "2/8 Applying Edge Rate Limiting Rule (1/1 Free Tier)...",
            lambda: (_upsert_phase_ruleset(zone_id, "http_ratelimit", rl_rules, token), "OK")[1],
        ),
        (
            "3/8 Ensuring Cloudflare Zero Trust Access for Staging...",
            lambda: _ensure_zero_trust_staging(account_id, args.staging_host, admin_emails, token),
        ),
        (
            "4/8 Ensuring Cloudflare Web Analytics RUM site...",
            lambda: _ensure_web_analytics(account_id, zone_id, args.prod_host, token),
        ),
        (
            "5/8 Ensuring Cloudflare R2 bucket...",
            lambda: _ensure_r2_bucket(account_id, args.r2_bucket, token),
        ),
        (
            "6/8 Applying Cloudflare R2 Lifecycle Rules (exports/, backups/; hot/ follows recording deletion)...",
            lambda: _ensure_r2_lifecycle_rules(account_id, args.r2_bucket, r2_lifecycle, token),
        ),
        (
            "7/8 Ensuring Cloudflare Turnstile widget...",
            lambda: _ensure_turnstile_widget(account_id, args.prod_host, token),
        ),
        (
            "8/8 Ensuring Cloudflare Workers KV namespace (streamkeeper-edge-state)...",
            lambda: _ensure_kv_namespace(account_id, args.kv_title, token),
        ),
    ]
    for label, action in steps:
        print(label)
        try:
            print("   ", action())
        except RuntimeError as exc:
            had_error = True
            print(f"    ERROR: {exc}")
    return 1 if had_error else 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Automated Disaster-Recovery (DR) SQLite Backup Verifier for StreamKeeper.

Zero third-party dependencies (Python 3 stdlib only). Downloads the latest
compressed SQLite backup (`backups/streamkeeper-*.db.gz`) from Cloudflare R2
and/or secondary S3 (Backblaze B2), or inspects a local `.db.gz`/`.db` file,
decompresses into a temporary directory, and verifies:
  1. Backup freshness (`--max-age-hours`, default 24h for remote backups)
  2. Valid gzip decompression & SQLite 3 header magic
  3. `PRAGMA integrity_check` returns `ok`
  4. All required core StreamKeeper tables exist & `alembic_version` is non-empty

Usage:
  python scripts/verify_sqlite_backup.py --self-test
  python scripts/verify_sqlite_backup.py --file ./backups/streamkeeper-latest.db.gz
  python scripts/verify_sqlite_backup.py --r2 --max-age-hours 24 --alert-on-failure
  python scripts/verify_sqlite_backup.py --b2 --max-age-hours 36 --alert-on-failure
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import hmac
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

REQUIRED_CORE_TABLES = frozenset(
    {
        "users",
        "targets",
        "recording_sessions",
        "recording_files",
        "telegram_objects",
        "alembic_version",
    }
)
_B2_HOST_REGION_RE = re.compile(r"^s3\.([a-z0-9-]+)\.backblazeb2\.com$", re.IGNORECASE)
_AWS_HOST_REGION_RE = re.compile(r"^s3[.-]([a-z0-9-]+)\.amazonaws\.com$", re.IGNORECASE)


def infer_region(endpoint_url: str, configured: str = "auto") -> str:
    clean = (configured or "").strip()
    if clean and clean.lower() != "auto":
        return clean
    host = (urlsplit(endpoint_url.strip()).hostname or "").lower()
    if host.endswith(".r2.cloudflarestorage.com"):
        return "auto"
    for pattern in (_B2_HOST_REGION_RE, _AWS_HOST_REGION_RE):
        m = pattern.match(host)
        if m:
            return m.group(1)
    return "auto" if host else "us-east-1"


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_headers(
    *,
    method: str,
    endpoint_url: str,
    bucket: str,
    key: str,
    query_params: list[tuple[str, str]] | None,
    access_key_id: str,
    secret_access_key: str,
    region: str,
    now_utc: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    now = now_utc or datetime.now(UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    empty_sha = hashlib.sha256(b"").hexdigest()

    parsed = urlsplit(endpoint_url.rstrip("/"))
    host = parsed.netloc
    clean_key = key.lstrip("/")
    canonical_uri = (
        f"/{quote(bucket, safe='-_.~')}/{quote(clean_key, safe='/-_.~')}"
        if clean_key
        else f"/{quote(bucket, safe='-_.~')}"
    )
    sorted_q = sorted(query_params or [], key=lambda kv: (kv[0], kv[1]))
    canonical_qs = "&".join(
        f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in sorted_q
    )

    canonical_headers = (
        f"host:{host}\n"
        f"x-amz-content-sha256:{empty_sha}\n"
        f"x-amz-date:{amz_date}\n"
    )
    signed_headers = "host;x-amz-content-sha256;x-amz-date"
    canonical_request = (
        f"{method.upper()}\n{canonical_uri}\n{canonical_qs}\n"
        f"{canonical_headers}\n{signed_headers}\n{empty_sha}"
    )
    credential_scope = f"{datestamp}/{region}/s3/aws4_request"
    req_hash = hashlib.sha256(canonical_request.encode()).hexdigest()
    string_to_sign = f"AWS4-HMAC-SHA256\n{amz_date}\n{credential_scope}\n{req_hash}"
    k_date = _hmac_sha256(f"AWS4{secret_access_key}".encode(), datestamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, "s3")
    signing_key = _hmac_sha256(k_service, "aws4_request")
    sig = hmac.new(signing_key, string_to_sign.encode(), hashlib.sha256).hexdigest()

    url = f"{parsed.scheme}://{host}{canonical_uri}"
    if canonical_qs:
        url = f"{url}?{canonical_qs}"
    headers = {
        "x-amz-content-sha256": empty_sha,
        "x-amz-date": amz_date,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={sig}"
        ),
    }
    return url, headers


def _list_s3_backups(
    *,
    endpoint_url: str,
    bucket: str,
    access_key_id: str,
    secret_access_key: str,
    region: str,
    prefix: str = "backups/",
) -> list[tuple[str, datetime, int]]:
    url, headers = _sigv4_headers(
        method="GET",
        endpoint_url=endpoint_url,
        bucket=bucket,
        key="",
        query_params=[("list-type", "2"), ("prefix", prefix)],
        access_key_id=access_key_id,
        secret_access_key=secret_access_key,
        region=region,
    )
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=30.0) as resp:
        xml_bytes = resp.read()
    root = ET.fromstring(xml_bytes)

    def _strip_ns(tag: str) -> str:
        return tag.split("}", 1)[-1] if "}" in tag else tag

    items: list[tuple[str, datetime, int]] = []
    for elem in root:
        if _strip_ns(elem.tag) != "Contents":
            continue
        key_val = ""
        lm_val = ""
        size_val = 0
        for child in elem:
            name = _strip_ns(child.tag)
            if name == "Key" and child.text:
                key_val = child.text.strip()
            elif name == "LastModified" and child.text:
                lm_val = child.text.strip()
            elif name == "Size" and child.text:
                size_val = int(child.text.strip())
        if not key_val.endswith(".db.gz"):
            continue
        ts = datetime.fromisoformat(lm_val.replace("Z", "+00:00")) if lm_val else datetime.now(UTC)
        items.append((key_val, ts.astimezone(UTC), size_val))
    items.sort(key=lambda it: (it[1], it[0]), reverse=True)
    return items


def _download_s3_object(
    *,
    endpoint_url: str,
    bucket: str,
    key: str,
    dest_path: Path,
    access_key_id: str,
    secret_access_key: str,
    region: str,
) -> None:
    url, headers = _sigv4_headers(
        method="GET",
        endpoint_url=endpoint_url,
        bucket=bucket,
        key=key,
        query_params=None,
        access_key_id=access_key_id,
        secret_access_key=secret_access_key,
        region=region,
    )
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=120.0) as resp, open(dest_path, "wb") as out:
        while True:
            chunk = resp.read(256 * 1024)
            if not chunk:
                break
            out.write(chunk)


_ALLOWED_BACKUP_SUFFIXES = frozenset({".db", ".sqlite", ".sqlite3", ".gz"})


def _resolve_safe_backup_path(
    raw_path: Path,
    *,
    allowed_roots: tuple[Path, ...],
) -> Path:
    """Validate and canonicalize a backup path before reading it."""
    raw_text = str(raw_path)
    if not raw_text.strip() or any(ch in raw_text for ch in ("\x00", "?", "#")):
        raise RuntimeError(f"Unsafe backup file path: {raw_path!r}")

    real_path = os.path.realpath(raw_text)
    if not any(
        real_path.startswith(
            real_root if real_root.endswith(os.sep) else real_root + os.sep
        )
        for real_root in (os.path.realpath(str(root)) for root in allowed_roots)
    ):
        raise RuntimeError(f"Backup file path is outside allowed directories: {real_path}")

    resolved = Path(real_path)
    if not resolved.is_file():
        raise RuntimeError(f"Backup file not found: {raw_path}")

    if resolved.suffix.lower() not in _ALLOWED_BACKUP_SUFFIXES:
        raise RuntimeError(f"Unsupported backup file extension: {resolved.suffix!r}")

    return resolved


def verify_sqlite_backup_file(
    path: Path,
    *,
    allowed_roots: tuple[Path, ...],
) -> dict[str, Any]:
    """Decompress (if .gz) and validate SQLite integrity, schema tables, and alembic revision."""
    safe_path = _resolve_safe_backup_path(path, allowed_roots=allowed_roots)

    with tempfile.TemporaryDirectory(prefix="sk-dr-verify-") as tmp_dir:
        # Always materialize into a fixed, untainted temp file so downstream
        # file/SQLite URI operations never receive caller-controlled paths.
        db_file = Path(tmp_dir) / "restored.db"
        if safe_path.suffix.lower() == ".gz":
            with gzip.open(safe_path, "rb") as src, open(db_file, "wb") as dst:
                while True:
                    chunk = src.read(256 * 1024)
                    if not chunk:
                        break
                    dst.write(chunk)
        else:
            shutil.copyfile(safe_path, db_file)

        with open(db_file, "rb") as fh:
            magic = fh.read(16)
        if magic != b"SQLite format 3\x00":
            raise RuntimeError("Invalid SQLite 3 header magic after decompression")

        db_uri = f"{db_file.resolve().as_uri()}?mode=ro"
        conn = sqlite3.connect(db_uri, uri=True, timeout=30.0)
        try:
            integrity = [row[0] for row in conn.execute("PRAGMA integrity_check").fetchall()]
            if integrity != ["ok"]:
                raise RuntimeError(f"PRAGMA integrity_check failed: {integrity[:5]}")

            tables = {
                row[0]
                for row in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table'"
                ).fetchall()
            }
            missing = sorted(REQUIRED_CORE_TABLES - tables)
            if missing:
                raise RuntimeError(f"Missing required core tables: {', '.join(missing)}")

            alembic_rows = [
                row[0] for row in conn.execute("SELECT version_num FROM alembic_version").fetchall()
            ]
            if not alembic_rows or not str(alembic_rows[0]).strip():
                raise RuntimeError("alembic_version table is empty")

            row_counts: dict[str, int] = {}
            for tbl in ("users", "targets", "recording_sessions", "recording_files", "telegram_objects"):
                row_counts[tbl] = int(conn.execute(f'SELECT COUNT(*) FROM "{tbl}"').fetchone()[0])

            return {
                "ok": True,
                "source": str(safe_path),
                "compressed_bytes": safe_path.stat().st_size,
                "restored_bytes": db_file.stat().st_size,
                "integrity": "ok",
                "alembic_version": str(alembic_rows[0]),
                "table_count": len(tables),
                "row_counts": row_counts,
            }
        finally:
            conn.close()


_ENV_BLOB_ALLOWLIST = frozenset(
    {
        "R2_ACCOUNT_ID",
        "R2_ENDPOINT_URL",
        "R2_BUCKET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "B2_ENDPOINT_URL",
        "B2_REGION",
        "B2_BUCKET",
        "B2_ACCESS_KEY_ID",
        "B2_SECRET_ACCESS_KEY",
        "UPTIME_TELEGRAM_BOT_TOKEN",
        "UPTIME_TELEGRAM_CHAT_ID",
        "ALERT_TELEGRAM_BOT_TOKEN",
        "ALERT_TELEGRAM_CHAT_ID",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
    }
)


def _apply_env_blob_fallback(blob: str) -> None:
    """Populate unset allowlisted env vars from a dotenv-formatted ENV_DOCKER secret blob."""
    if not blob:
        return
    for raw_line in blob.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        key, val = line.split("=", 1)
        key = key.strip()
        if key not in _ENV_BLOB_ALLOWLIST:
            continue
        if os.environ.get(key, "").strip():
            continue
        val = val.strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
            val = val[1:-1]
        if val:
            os.environ[key] = val


def _send_telegram_failure_alert(message: str) -> None:
    token = (
        os.environ.get("UPTIME_TELEGRAM_BOT_TOKEN")
        or os.environ.get("ALERT_TELEGRAM_BOT_TOKEN")
        or os.environ.get("TELEGRAM_BOT_TOKEN")
        or ""
    )
    chat_id = (
        os.environ.get("UPTIME_TELEGRAM_CHAT_ID")
        or os.environ.get("ALERT_TELEGRAM_CHAT_ID")
        or os.environ.get("TELEGRAM_CHAT_ID")
        or ""
    )
    if not token.strip() or not chat_id.strip():
        return
    payload = json.dumps(
        {
            "chat_id": chat_id.strip(),
            "text": f"[DR DRILL FAILED] StreamKeeper SQLite backup verification failed:\n{message[:3500]}",
            "disable_web_page_preview": True,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"https://api.telegram.org/bot{token.strip()}/sendMessage",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10.0):
            pass
    except (urllib.error.URLError, OSError) as exc:
        print(f"Warning: failed to send Telegram failure alert: {exc}", file=sys.stderr)


def run_self_test() -> dict[str, Any]:
    """Create a synthetic valid + corrupt SQLite backup and prove the verifier catches both."""
    with tempfile.TemporaryDirectory(prefix="sk-dr-selftest-") as tmp:
        raw_db = Path(tmp) / "synthetic.db"
        gz_db = Path(tmp) / "streamkeeper-selftest.db.gz"
        conn = sqlite3.connect(raw_db)
        try:
            for tbl in sorted(REQUIRED_CORE_TABLES):
                if tbl == "alembic_version":
                    conn.execute("CREATE TABLE alembic_version (version_num VARCHAR(32) NOT NULL)")
                    conn.execute("INSERT INTO alembic_version (version_num) VALUES ('0031')")
                else:
                    conn.execute(f'CREATE TABLE "{tbl}" (id TEXT PRIMARY KEY)')
            conn.commit()
        finally:
            conn.close()

        with open(raw_db, "rb") as src, gzip.open(gz_db, "wb", compresslevel=4) as dst:
            dst.write(src.read())

        report = verify_sqlite_backup_file(gz_db, allowed_roots=(Path(tmp),))
        assert report["ok"] is True
        assert report["alembic_version"] == "0031"

        corrupt_gz = Path(tmp) / "corrupt.db.gz"
        with gzip.open(corrupt_gz, "wb") as dst:
            dst.write(b"not-a-valid-sqlite-database")
        caught = False
        try:
            verify_sqlite_backup_file(corrupt_gz, allowed_roots=(Path(tmp),))
        except RuntimeError:
            caught = True
        if not caught:
            raise RuntimeError("Self-test failed: corrupt backup was not rejected")
        report["corrupt_rejection_verified"] = True
        return report


def _verify_remote_provider(label: str, endpoint: str, bucket: str, ak: str, sk: str, region: str, max_age_hours: float) -> dict[str, Any]:
    backups = _list_s3_backups(
        endpoint_url=endpoint,
        bucket=bucket,
        access_key_id=ak,
        secret_access_key=sk,
        region=region,
    )
    if not backups:
        raise RuntimeError(f"{label}: no backups/streamkeeper-*.db.gz objects found in bucket {bucket}")
    newest_key, newest_ts, newest_size = backups[0]
    age = datetime.now(UTC) - newest_ts
    if max_age_hours > 0 and age > timedelta(hours=max_age_hours):
        raise RuntimeError(
            f"{label}: newest backup {newest_key} is stale ({age.total_seconds() / 3600:.1f}h > {max_age_hours}h)"
        )
    with tempfile.TemporaryDirectory(prefix="sk-dr-dl-") as tmp:
        dl_path = Path(tmp) / "backup.db.gz"
        _download_s3_object(
            endpoint_url=endpoint,
            bucket=bucket,
            key=newest_key,
            dest_path=dl_path,
            access_key_id=ak,
            secret_access_key=sk,
            region=region,
        )
        res = verify_sqlite_backup_file(dl_path, allowed_roots=(Path(tmp),))
        res["provider"] = label
        res["object_key"] = newest_key
        res["last_modified_utc"] = newest_ts.isoformat()
        res["remote_size_bytes"] = newest_size
        res["age_hours"] = round(age.total_seconds() / 3600.0, 2)
        return res


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Verify StreamKeeper SQLite backups (local, R2, B2).")
    p.add_argument("--self-test", action="store_true", help="Run offline synthetic DR self-test")
    p.add_argument("--file", default="", help="Verify a local .db or .db.gz backup file")
    p.add_argument("--r2", action="store_true", help="Verify newest backup in Cloudflare R2 (R2_* env)")
    p.add_argument("--b2", action="store_true", help="Verify newest backup in Backblaze B2 / S3 (B2_* env)")
    p.add_argument("--max-age-hours", type=float, default=24.0, help="Max allowed age for remote backups")
    p.add_argument(
        "--skip-if-unconfigured",
        action="store_true",
        help="Skip --r2/--b2 cleanly (exit 0) when provider credentials are not configured",
    )
    p.add_argument("--alert-on-failure", action="store_true", help="Send Telegram alert if verification fails")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    _apply_env_blob_fallback(os.environ.get("ENV_DOCKER", ""))
    results: list[dict[str, Any]] = []
    try:
        if args.self_test:
            results.append({"mode": "self-test", **run_self_test()})
        if args.file:
            allowed_local_roots = (Path.cwd().resolve(), Path(tempfile.gettempdir()).resolve())
            results.append(
                {
                    "mode": "file",
                    **verify_sqlite_backup_file(Path(args.file), allowed_roots=allowed_local_roots),
                }
            )
        if args.r2:
            acc = os.environ.get("R2_ACCOUNT_ID", "").strip()
            ep = os.environ.get("R2_ENDPOINT_URL", "").strip() or (
                f"https://{acc}.r2.cloudflarestorage.com" if acc else ""
            )
            bucket = os.environ.get("R2_BUCKET", "").strip()
            ak = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
            sk = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
            if not (ep and bucket and ak and sk):
                if args.skip_if_unconfigured:
                    results.append({"mode": "r2", "skipped": True, "reason": "R2 credentials not configured"})
                else:
                    raise RuntimeError("Missing R2_* environment variables for --r2 check")
            else:
                results.append(
                    _verify_remote_provider("r2", ep, bucket, ak, sk, "auto", args.max_age_hours)
                )
        if args.b2:
            ep = os.environ.get("B2_ENDPOINT_URL", "").strip()
            bucket = os.environ.get("B2_BUCKET", "").strip()
            ak = os.environ.get("B2_ACCESS_KEY_ID", "").strip()
            sk = os.environ.get("B2_SECRET_ACCESS_KEY", "").strip()
            reg = infer_region(ep, os.environ.get("B2_REGION", "auto"))
            if not (ep and bucket and ak and sk):
                if args.skip_if_unconfigured:
                    results.append({"mode": "b2", "skipped": True, "reason": "B2 credentials not configured"})
                else:
                    raise RuntimeError("Missing B2_* environment variables for --b2 check")
            else:
                results.append(
                    _verify_remote_provider("b2", ep, bucket, ak, sk, reg, args.max_age_hours)
                )
        if not results:
            print("Specify one of --self-test, --file, --r2, or --b2.", file=sys.stderr)
            return 2
    except Exception as exc:  # noqa: BLE001
        err_text = str(exc)
        print(json.dumps({"ok": False, "error": err_text}, indent=2), file=sys.stderr)
        if args.alert_on_failure:
            _send_telegram_failure_alert(err_text)
        return 1

    print(json.dumps({"ok": True, "checks": results}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

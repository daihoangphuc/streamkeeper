"""Lightweight, zero-boto3 Cloudflare R2 offload client (pure httpx + AWS SigV4).

Used as an optional Free-Tier (10 GB storage, $0 egress) acceleration & backup
mirror alongside Telegram storage:
- Mirrors tiny immutable assets (`thumb.webp`, `thumb.jpg`, `storyboard.jpg`)
  so playback pages load thumbnails with zero Telegram FloodWait and zero VPS
  egress when paired with the Cloudflare Worker `R2_ASSETS` binding.
- Mirrors verified compressed SQLite backups (`backups/*.db.gz`) off-site for
  disaster-recovery redundancy.

When `R2_*` settings are unset, every helper is a fast, zero-cost no-op.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import os
import re
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit

import httpx

from packages.core.logging import get_logger
from packages.core.settings import Settings

log = get_logger("storage.r2_offload")

_R2_THUMBNAIL_RE = re.compile(
    r"(?:^|/)(?:thumb\.(?:webp|jpg|jpeg|png)|storyboard\.jpg)$", re.IGNORECASE
)
_SAFE_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_SAFE_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")


def is_r2_thumbnail_key(key: str | None) -> bool:
    """Return True only for tiny cover/storyboard image keys eligible for R2 Free Tier."""
    if not key:
        return False
    clean = key.strip().lstrip("/")
    if not clean or ".." in clean.split("/") or "\\" in clean:
        return False
    return bool(_R2_THUMBNAIL_RE.search(clean))


def resolve_r2_endpoint(settings: Settings) -> str | None:
    explicit = (getattr(settings, "r2_endpoint_url", "") or "").strip().rstrip("/")
    if explicit:
        parsed = urlsplit(explicit)
        if parsed.scheme == "https" and parsed.hostname:
            return explicit
        return None
    account_id = (getattr(settings, "r2_account_id", "") or "").strip()
    if account_id and _SAFE_ACCOUNT_ID_RE.fullmatch(account_id):
        return f"https://{account_id}.r2.cloudflarestorage.com"
    return None


def is_r2_configured(settings: Settings) -> bool:
    endpoint = resolve_r2_endpoint(settings)
    bucket = (getattr(settings, "r2_bucket", "") or "").strip()
    access_key = (getattr(settings, "r2_access_key_id", "") or "").strip()
    secret_key = (getattr(settings, "r2_secret_access_key", "") or "").strip()
    return bool(
        endpoint
        and bucket
        and _SAFE_BUCKET_RE.fullmatch(bucket)
        and access_key
        and secret_key
    )


def _hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _sigv4_signing_key(secret_access_key: str, datestamp: str, region: str = "auto") -> bytes:
    k_date = _hmac_sha256(f"AWS4{secret_access_key}".encode("utf-8"), datestamp)
    k_region = _hmac_sha256(k_date, region)
    k_service = _hmac_sha256(k_region, "s3")
    return _hmac_sha256(k_service, "aws4_request")


def sign_aws_sigv4_headers(
    *,
    method: str,
    endpoint_url: str,
    bucket: str,
    key: str,
    access_key_id: str,
    secret_access_key: str,
    payload_sha256: str,
    content_type: str | None = None,
    region: str = "auto",
    now_utc: datetime | None = None,
) -> tuple[str, dict[str, str]]:
    """Build target URL and AWS SigV4 Authorization headers for Cloudflare R2 S3 API."""
    now = now_utc or datetime.now(UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")

    parsed = urlsplit(endpoint_url.rstrip("/"))
    host = parsed.netloc
    clean_key = key.lstrip("/")
    encoded_key = quote(clean_key, safe="/-_.~")
    canonical_uri = f"/{quote(bucket, safe='-_.~')}/{encoded_key}"
    url = f"{parsed.scheme}://{host}{canonical_uri}"

    canonical_header_map: dict[str, str] = {
        "host": host,
        "x-amz-content-sha256": payload_sha256,
        "x-amz-date": amz_date,
    }
    if content_type:
        canonical_header_map["content-type"] = content_type

    sorted_names = sorted(canonical_header_map.keys())
    canonical_headers = "".join(f"{name}:{canonical_header_map[name]}\n" for name in sorted_names)
    signed_headers = ";".join(sorted_names)

    canonical_request = "\n".join(
        [
            method.upper(),
            canonical_uri,
            "",
            canonical_headers,
            signed_headers,
            payload_sha256,
        ]
    )
    credential_scope = f"{datestamp}/{region}/s3/aws4_request"
    string_to_sign = "\n".join(
        [
            "AWS4-HMAC-SHA256",
            amz_date,
            credential_scope,
            hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
        ]
    )
    signing_key = _sigv4_signing_key(secret_access_key, datestamp, region=region)
    signature = hmac.new(signing_key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    headers: dict[str, str] = {
        "x-amz-content-sha256": payload_sha256,
        "x-amz-date": amz_date,
        "Authorization": (
            f"AWS4-HMAC-SHA256 Credential={access_key_id}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        ),
    }
    if content_type:
        headers["Content-Type"] = content_type
    return url, headers


def _read_bytes_and_sha256(path: str) -> tuple[bytes, str]:
    with open(path, "rb") as fh:
        data = fh.read()
    return data, hashlib.sha256(data).hexdigest()


def _write_bytes_file(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


class R2OffloadClient:
    """Async Cloudflare R2 client backed by httpx + AWS SigV4."""

    def __init__(
        self,
        *,
        endpoint_url: str,
        bucket: str,
        access_key_id: str,
        secret_access_key: str,
        timeout: float = 30.0,
    ) -> None:
        self.endpoint_url = endpoint_url.rstrip("/")
        self.bucket = bucket
        self.access_key_id = access_key_id
        self.secret_access_key = secret_access_key
        self.timeout = timeout

    async def put_file(
        self,
        local_path: str,
        key: str,
        content_type: str,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> bool:
        data, sha256_hex = await asyncio.to_thread(_read_bytes_and_sha256, local_path)
        url, headers = sign_aws_sigv4_headers(
            method="PUT",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=sha256_hex,
            content_type=content_type,
        )
        headers["Cache-Control"] = "private, max-age=604800, immutable"
        if client is not None:
            resp = await client.put(url, content=data, headers=headers)
        else:
            async with httpx.AsyncClient(timeout=self.timeout) as own:
                resp = await own.put(url, content=data, headers=headers)
        if 200 <= resp.status_code < 300:
            return True
        log.warning("r2.put_failed", key=key, status=resp.status_code)
        return False

    async def download_to_file(
        self,
        key: str,
        dest_path: str,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> bool:
        empty_sha = hashlib.sha256(b"").hexdigest()
        url, headers = sign_aws_sigv4_headers(
            method="GET",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=empty_sha,
        )
        if client is not None:
            resp = await client.get(url, headers=headers)
        else:
            async with httpx.AsyncClient(timeout=self.timeout) as own:
                resp = await own.get(url, headers=headers)
        if resp.status_code != 200 or not resp.content:
            return False
        await asyncio.to_thread(_write_bytes_file, dest_path, resp.content)
        return True

    async def delete_object(
        self,
        key: str,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> bool:
        empty_sha = hashlib.sha256(b"").hexdigest()
        url, headers = sign_aws_sigv4_headers(
            method="DELETE",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=empty_sha,
        )
        if client is not None:
            resp = await client.delete(url, headers=headers)
        else:
            async with httpx.AsyncClient(timeout=self.timeout) as own:
                resp = await own.delete(url, headers=headers)
        return resp.status_code in (200, 204, 404)


def build_r2_client(settings: Settings) -> R2OffloadClient | None:
    if not is_r2_configured(settings):
        return None
    endpoint = resolve_r2_endpoint(settings)
    if not endpoint:
        return None
    return R2OffloadClient(
        endpoint_url=endpoint,
        bucket=settings.r2_bucket.strip(),
        access_key_id=settings.r2_access_key_id.strip(),
        secret_access_key=settings.r2_secret_access_key.strip(),
    )


async def mirror_thumbnail_to_r2(
    settings: Settings,
    local_path: str,
    key: str,
    content_type: str,
) -> bool:
    """Best-effort mirror of a recording thumbnail or storyboard image to Cloudflare R2."""
    if not getattr(settings, "r2_offload_thumbnails", True) or not is_r2_thumbnail_key(key):
        return False
    client = build_r2_client(settings)
    if client is None:
        return False
    try:
        ok = await client.put_file(local_path, key, content_type)
        if ok:
            log.info("r2.thumbnail_mirrored", key=key)
        return ok
    except Exception as exc:  # noqa: BLE001
        log.warning("r2.thumbnail_mirror_error", key=key, err=str(exc))
        return False


async def mirror_backup_to_r2(settings: Settings, local_path: str, key: str) -> bool:
    """Best-effort off-site mirror of a compressed SQLite backup to Cloudflare R2."""
    if not getattr(settings, "r2_offload_backups", True):
        return False
    client = build_r2_client(settings)
    if client is None:
        return False
    try:
        ok = await client.put_file(local_path, key, "application/gzip")
        if ok:
            log.info("r2.backup_mirrored", key=key)
        return ok
    except Exception as exc:  # noqa: BLE001
        log.warning("r2.backup_mirror_error", key=key, err=str(exc))
        return False


async def fetch_r2_thumbnail_to_file(settings: Settings, key: str, dest_path: str) -> bool:
    """Try fetching a thumbnail/storyboard from Cloudflare R2 before falling back to Telegram."""
    if not getattr(settings, "r2_offload_thumbnails", True) or not is_r2_thumbnail_key(key):
        return False
    client = build_r2_client(settings)
    if client is None:
        return False
    try:
        return await client.download_to_file(key, dest_path)
    except Exception as exc:  # noqa: BLE001
        log.debug("r2.thumbnail_fetch_fallback", key=key, err=str(exc))
        return False


async def delete_r2_objects_best_effort(settings: Settings, *keys: str | None) -> int:
    """Best-effort cleanup of mirrored thumbnails, storyboards, or expired backups in R2."""
    client = build_r2_client(settings)
    if client is None:
        return 0
    deleted = 0
    for key in keys:
        if not key or not key.strip():
            continue
        try:
            if await client.delete_object(key.strip()):
                deleted += 1
        except Exception as exc:  # noqa: BLE001
            log.warning("r2.delete_error", key=key, err=str(exc))
    return deleted

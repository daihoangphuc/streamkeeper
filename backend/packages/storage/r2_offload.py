"""Lightweight, zero-boto3 S3/R2/B2 offload client (pure httpx + AWS SigV4).

Used as an optional Free-Tier acceleration & multi-cloud backup mirror alongside
Telegram storage:
- Mirrors tiny immutable assets (`thumb.webp`, `thumb.jpg`, `storyboard.jpg`)
  and early HLS hot-tier segments (`hot/<session>/seg_00000.ts`, ...) so playback
  starts from Cloudflare R2 Edge with zero Telegram FloodWait and zero VPS egress.
- Generates SigV4 presigned PUT URLs (`exports/<job_id>.mp4`) for direct-to-R2
  distributed MP4 export bypassing Cloudflare Tunnel's 100 MB request ceiling.
- Mirrors verified compressed SQLite backups (`backups/*.db.gz`) off-site to
  Cloudflare R2 AND optional Backblaze B2 / secondary S3 for 3-2-1 resilience.

When `R2_*` / `B2_*` settings are unset, every helper is a fast, zero-cost no-op.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import importlib.util
import os
import re
import weakref
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from urllib.parse import quote, urlsplit
from xml.sax.saxutils import escape as xml_escape

import httpx

from packages.core.logging import get_logger
from packages.core.settings import Settings

log = get_logger("storage.r2_offload")

_R2_THUMBNAIL_RE = re.compile(
    r"(?:^|/)(?:thumb\.(?:webp|jpg|jpeg|png)|storyboard\.jpg)$", re.IGNORECASE
)
_EARLY_SEG_RE = re.compile(
    r"(?:^|/)seg_(\d{5,8})(?:_(?:part|p)\d+)?\.(?:ts|m4s)$", re.IGNORECASE
)
_INIT_SEG_RE = re.compile(r"(?:^|/)init(?:_\d{5,8})?\.mp4$", re.IGNORECASE)
_B2_HOST_REGION_RE = re.compile(r"^s3\.([a-z0-9-]+)\.backblazeb2\.com$", re.IGNORECASE)
_AWS_HOST_REGION_RE = re.compile(r"^s3[.-]([a-z0-9-]+)\.amazonaws\.com$", re.IGNORECASE)
_SAFE_ACCOUNT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
_SAFE_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")


def infer_s3_region(endpoint_url: str, configured_region: str | None = "auto") -> str:
    """Resolve AWS SigV4 region, inferring B2/AWS regions from hostname when set to 'auto'."""
    clean_region = (configured_region or "").strip()
    if clean_region and clean_region.lower() != "auto":
        return clean_region
    host = (urlsplit(endpoint_url.strip()).hostname or "").lower()
    if host.endswith(".r2.cloudflarestorage.com"):
        return "auto"
    for pattern in (_B2_HOST_REGION_RE, _AWS_HOST_REGION_RE):
        match = pattern.match(host)
        if match:
            return match.group(1)
    return "auto" if host else "us-east-1"


def is_r2_thumbnail_key(key: str | None) -> bool:
    """Return True only for tiny cover/storyboard image keys eligible for R2 Free Tier."""
    if not key:
        return False
    clean = key.strip().lstrip("/")
    if not clean or ".." in clean.split("/") or "\\" in clean:
        return False
    return bool(_R2_THUMBNAIL_RE.search(clean))


def _clean_r2_key(key: str | None) -> str | None:
    if not key:
        return None
    clean = key.strip().lstrip("/")
    if not clean or ".." in clean.split("/") or "\\" in clean:
        return None
    return clean


def is_r2_segment_key(key: str | None) -> bool:
    """Return True for any HLS media segment (`seg_*.ts/m4s`) or CMAF init (`init*.mp4`)."""
    clean = _clean_r2_key(key)
    if not clean:
        return False
    return bool(_EARLY_SEG_RE.search(clean) or _INIT_SEG_RE.search(clean))


def is_r2_early_segment_key(key: str | None, max_segments: int = 2) -> bool:
    """Return True for CMAF `init*.mp4` or the first `max_segments` HLS `.ts`/`.m4s` segments."""
    if not key or max_segments <= 0:
        return False
    clean = _clean_r2_key(key)
    if not clean:
        return False
    if _INIT_SEG_RE.search(clean):
        return True
    match = _EARLY_SEG_RE.search(clean)
    if not match:
        return False
    try:
        idx = int(match.group(1))
    except ValueError:
        return False
    return 0 <= idx < max_segments


def r2_segment_content_type(key: str) -> str:
    """Canonical Content-Type for an HLS segment/init mirrored under `hot/<key>`."""
    low_key = (key or "").strip().lower()
    if low_key.endswith(".m4s"):
        return "video/iso.segment"
    if low_key.endswith(".mp4"):
        return "video/mp4"
    return "video/mp2t"


def r2_hot_key(key: str | None) -> str | None:
    """Return the `hot/<key>` object key used by the edge Worker, or None if unsafe."""
    clean = _clean_r2_key(key)
    if not clean or not is_r2_segment_key(clean):
        return None
    return f"hot/{clean}"


def get_r2_segments_mode(settings: Settings) -> str:
    """Resolve effective segment offload mode: off | early | full."""
    if not getattr(settings, "r2_offload_enabled", True):
        return "off"
    mode = str(getattr(settings, "r2_offload_segments_mode", "early") or "early").strip().lower()
    return mode if mode in ("off", "early", "full") else "early"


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
    if not getattr(settings, "r2_offload_enabled", True):
        return False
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
    content_md5: str | None = None,
    query_string: str = "",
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
    if clean_key:
        encoded_key = quote(clean_key, safe="/-_.~")
        canonical_uri = f"/{quote(bucket, safe='-_.~')}/{encoded_key}"
    else:
        canonical_uri = f"/{quote(bucket, safe='-_.~')}"
    url = f"{parsed.scheme}://{host}{canonical_uri}"
    if query_string:
        url = f"{url}?{query_string}"

    canonical_header_map: dict[str, str] = {
        "host": host,
        "x-amz-content-sha256": payload_sha256,
        "x-amz-date": amz_date,
    }
    if content_type:
        canonical_header_map["content-type"] = content_type
    if content_md5:
        canonical_header_map["content-md5"] = content_md5

    sorted_names = sorted(canonical_header_map.keys())
    canonical_headers = "".join(f"{name}:{canonical_header_map[name]}\n" for name in sorted_names)
    signed_headers = ";".join(sorted_names)

    canonical_request = "\n".join(
        [
            method.upper(),
            canonical_uri,
            query_string,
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
    if content_md5:
        headers["Content-MD5"] = content_md5
    return url, headers


def sign_aws_sigv4_presigned_url(
    *,
    method: str,
    endpoint_url: str,
    bucket: str,
    key: str,
    access_key_id: str,
    secret_access_key: str,
    expires_seconds: int = 900,
    region: str = "auto",
    now_utc: datetime | None = None,
) -> str:
    """Build an AWS SigV4 query-string presigned URL (UNSIGNED-PAYLOAD) for S3/R2."""
    now = now_utc or datetime.now(UTC)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    datestamp = now.strftime("%Y%m%d")
    ttl = max(60, min(604_800, int(expires_seconds)))

    parsed = urlsplit(endpoint_url.rstrip("/"))
    host = parsed.netloc
    clean_key = key.lstrip("/")
    encoded_key = quote(clean_key, safe="/-_.~")
    canonical_uri = f"/{quote(bucket, safe='-_.~')}/{encoded_key}"
    credential_scope = f"{datestamp}/{region}/s3/aws4_request"

    query_params = [
        ("X-Amz-Algorithm", "AWS4-HMAC-SHA256"),
        ("X-Amz-Credential", f"{access_key_id}/{credential_scope}"),
        ("X-Amz-Date", amz_date),
        ("X-Amz-Expires", str(ttl)),
        ("X-Amz-SignedHeaders", "host"),
    ]
    query_params.sort(key=lambda kv: kv[0])
    canonical_querystring = "&".join(
        f"{quote(k, safe='-_.~')}={quote(v, safe='-_.~')}" for k, v in query_params
    )
    canonical_headers = f"host:{host}\n"
    canonical_request = "\n".join(
        [
            method.upper(),
            canonical_uri,
            canonical_querystring,
            canonical_headers,
            "host",
            "UNSIGNED-PAYLOAD",
        ]
    )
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
    return f"{parsed.scheme}://{host}{canonical_uri}?{canonical_querystring}&X-Amz-Signature={signature}"


_STREAM_CHUNK_BYTES = 64 * 1024
_STREAM_UPLOAD_THRESHOLD_BYTES = 256 * 1024
_HTTP2_AVAILABLE = importlib.util.find_spec("h2") is not None
_SHARED_HTTP_CLIENTS: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = (
    weakref.WeakKeyDictionary()
)


def _get_shared_http_client() -> httpx.AsyncClient:
    """Reuse one pooled keep-alive httpx client per event loop across R2/B2 calls."""
    loop = asyncio.get_running_loop()
    client = _SHARED_HTTP_CLIENTS.get(loop)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            timeout=httpx.Timeout(60.0, connect=15.0, pool=15.0),
            follow_redirects=False,
            http2=_HTTP2_AVAILABLE,
            # R2 mirror concurrency is 1-2; 8 connections is already burst
            # headroom without holding 16 idle TLS sockets per process.
            limits=httpx.Limits(
                max_connections=8,
                max_keepalive_connections=4,
                keepalive_expiry=30.0,
            ),
        )
        _SHARED_HTTP_CLIENTS[loop] = client
    return client


async def close_shared_r2_http_client() -> None:
    """Close the event-loop-scoped shared R2/B2 httpx pool on shutdown."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    client = _SHARED_HTTP_CLIENTS.pop(loop, None)
    if client is not None and not client.is_closed:
        await client.aclose()


def _read_bytes_and_sha256(path: str) -> tuple[bytes, str]:
    with open(path, "rb") as fh:
        data = fh.read()
    return data, hashlib.sha256(data).hexdigest()


def _file_size_and_sha256(path: str) -> tuple[int, str]:
    """Stream-hash a file in 64 KiB chunks with constant O(1) RAM."""
    sha = hashlib.sha256()
    size = 0
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(_STREAM_CHUNK_BYTES)
            if not chunk:
                break
            size += len(chunk)
            sha.update(chunk)
    return size, sha.hexdigest()


async def _iter_file_chunks(path: str) -> AsyncIterator[bytes]:
    fh = await asyncio.to_thread(open, path, "rb")
    try:
        while True:
            chunk = await asyncio.to_thread(fh.read, _STREAM_CHUNK_BYTES)
            if not chunk:
                break
            yield chunk
    finally:
        await asyncio.to_thread(fh.close)


def _write_bytes_file(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as fh:
        fh.write(data)


class R2OffloadClient:
    """Async S3/R2/B2 client backed by httpx + AWS SigV4 (zero boto3)."""

    def __init__(
        self,
        *,
        endpoint_url: str,
        bucket: str,
        access_key_id: str,
        secret_access_key: str,
        region: str = "auto",
        timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.endpoint_url = endpoint_url.rstrip("/")
        self.bucket = bucket
        self.access_key_id = access_key_id
        self.secret_access_key = secret_access_key
        self.region = infer_s3_region(self.endpoint_url, region)
        self.timeout = timeout
        self.transport = transport

    def _new_http_client(self) -> httpx.AsyncClient:
        kwargs: dict[str, object] = {"timeout": self.timeout, "follow_redirects": False}
        if self.transport is not None:
            kwargs["transport"] = self.transport
        return httpx.AsyncClient(**kwargs)

    def _resolve_client(self, client: httpx.AsyncClient | None) -> tuple[httpx.AsyncClient, bool]:
        if client is not None:
            return client, False
        if self.transport is not None:
            return self._new_http_client(), True
        return _get_shared_http_client(), False

    async def put_bytes(
        self,
        data: bytes,
        key: str,
        content_type: str,
        *,
        cache_control: str = "private, max-age=604800, immutable",
        client: httpx.AsyncClient | None = None,
    ) -> bool:
        sha256_hex = hashlib.sha256(data).hexdigest()
        url, headers = sign_aws_sigv4_headers(
            method="PUT",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=sha256_hex,
            content_type=content_type,
            region=self.region,
        )
        if cache_control:
            headers["Cache-Control"] = cache_control
        http_client, should_close = self._resolve_client(client)
        try:
            resp = await http_client.put(url, content=data, headers=headers, timeout=self.timeout)
        finally:
            if should_close:
                await http_client.aclose()
        if 200 <= resp.status_code < 300:
            return True
        log.warning("r2.put_failed", key=key, status=resp.status_code)
        return False

    async def put_file(
        self,
        local_path: str,
        key: str,
        content_type: str,
        *,
        cache_control: str = "private, max-age=604800, immutable",
        client: httpx.AsyncClient | None = None,
    ) -> bool:
        file_size = await asyncio.to_thread(os.path.getsize, local_path)
        if file_size <= _STREAM_UPLOAD_THRESHOLD_BYTES:
            data, sha256_hex = await asyncio.to_thread(_read_bytes_and_sha256, local_path)
            payload: bytes | AsyncIterator[bytes] = data
            extra_headers: dict[str, str] = {}
        else:
            # Constant O(1) RAM single-pass streaming upload for multi-MB HLS segments
            # & SQLite backups. Over HTTPS, S3/R2/B2 accept UNSIGNED-PAYLOAD so we skip
            # the redundant full-file SHA-256 disk read + CPU pass on 2 vCPU VPS.
            if self.endpoint_url.lower().startswith("https://"):
                sha256_hex = "UNSIGNED-PAYLOAD"
            else:
                file_size, sha256_hex = await asyncio.to_thread(_file_size_and_sha256, local_path)
            payload = _iter_file_chunks(local_path)
            extra_headers = {"Content-Length": str(file_size)}

        url, headers = sign_aws_sigv4_headers(
            method="PUT",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=sha256_hex,
            content_type=content_type,
            region=self.region,
        )
        if cache_control:
            headers["Cache-Control"] = cache_control
        headers.update(extra_headers)
        http_client, should_close = self._resolve_client(client)
        try:
            resp = await http_client.put(
                url,
                content=payload,
                headers=headers,
                timeout=max(self.timeout, 60.0),
            )
        finally:
            if should_close:
                await http_client.aclose()
        if 200 <= resp.status_code < 300:
            return True
        log.warning("r2.put_failed", key=key, status=resp.status_code)
        return False

    async def head_object(
        self,
        key: str,
        *,
        client: httpx.AsyncClient | None = None,
    ) -> int | None:
        """Return object Content-Length in bytes if present (`HTTP 200`), else `None`."""
        empty_sha = hashlib.sha256(b"").hexdigest()
        url, headers = sign_aws_sigv4_headers(
            method="HEAD",
            endpoint_url=self.endpoint_url,
            bucket=self.bucket,
            key=key,
            access_key_id=self.access_key_id,
            secret_access_key=self.secret_access_key,
            payload_sha256=empty_sha,
            region=self.region,
        )
        http_client, should_close = self._resolve_client(client)
        try:
            resp = await http_client.head(url, headers=headers, timeout=self.timeout)
        finally:
            if should_close:
                await http_client.aclose()
        if resp.status_code != 200:
            return None
        raw_len = (resp.headers.get("content-length") or "").strip()
        try:
            length = int(raw_len)
        except ValueError:
            return 0
        return length if length >= 0 else 0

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
            region=self.region,
        )
        http_client, should_close = self._resolve_client(client)
        try:
            async with http_client.stream("GET", url, headers=headers, timeout=self.timeout) as resp:
                if resp.status_code != 200:
                    return False
                await asyncio.to_thread(os.makedirs, os.path.dirname(dest_path) or ".", exist_ok=True)
                written = 0
                fh = await asyncio.to_thread(open, dest_path, "wb")
                try:
                    async for chunk in resp.aiter_bytes(_STREAM_CHUNK_BYTES):
                        if chunk:
                            written += len(chunk)
                            await asyncio.to_thread(fh.write, chunk)
                finally:
                    await asyncio.to_thread(fh.close)
                if written == 0:
                    try:
                        await asyncio.to_thread(os.remove, dest_path)
                    except OSError:
                        pass
                    return False
                return True
        finally:
            if should_close:
                await http_client.aclose()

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
            region=self.region,
        )
        http_client, should_close = self._resolve_client(client)
        try:
            resp = await http_client.delete(url, headers=headers, timeout=self.timeout)
        finally:
            if should_close:
                await http_client.aclose()
        return resp.status_code in (200, 204, 404)

    async def delete_objects_batch(
        self,
        keys: list[str],
        *,
        client: httpx.AsyncClient | None = None,
    ) -> int:
        """Delete up to thousands of keys via S3 Multi-Object Delete (`POST /{bucket}?delete=`).

        Sends chunks of 1,000 keys per request (1000x fewer HTTP round-trips than
        per-object DELETE) and falls back to bounded concurrent single deletes if
        an S3-compatible endpoint rejects the batch request.
        """
        clean_keys = list(dict.fromkeys(k.strip().lstrip("/") for k in keys if k and k.strip()))
        if not clean_keys:
            return 0
        if len(clean_keys) == 1:
            return 1 if await self.delete_object(clean_keys[0], client=client) else 0

        http_client, should_close = self._resolve_client(client)
        deleted = 0
        try:
            for start in range(0, len(clean_keys), 1000):
                chunk = clean_keys[start : start + 1000]
                objects_xml = "".join(f"<Object><Key>{xml_escape(k)}</Key></Object>" for k in chunk)
                body = (
                    '<?xml version="1.0" encoding="UTF-8"?>'
                    f"<Delete><Quiet>true</Quiet>{objects_xml}</Delete>"
                ).encode("utf-8")
                sha256_hex = hashlib.sha256(body).hexdigest()
                md5_b64 = base64.b64encode(
                    hashlib.md5(body, usedforsecurity=False).digest()
                ).decode("ascii")
                url, headers = sign_aws_sigv4_headers(
                    method="POST",
                    endpoint_url=self.endpoint_url,
                    bucket=self.bucket,
                    key="",
                    access_key_id=self.access_key_id,
                    secret_access_key=self.secret_access_key,
                    payload_sha256=sha256_hex,
                    content_type="application/xml",
                    content_md5=md5_b64,
                    query_string="delete=",
                    region=self.region,
                )
                resp = await http_client.post(
                    url, content=body, headers=headers, timeout=self.timeout
                )
                if 200 <= resp.status_code < 300:
                    err_count = resp.text.count("<Error>") if resp.text else 0
                    deleted += max(0, len(chunk) - err_count)
                else:
                    log.warning(
                        "r2.batch_delete_fallback",
                        status=resp.status_code,
                        count=len(chunk),
                    )
                    sem = asyncio.Semaphore(8)

                    async def _del_one(k: str) -> int:
                        async with sem:
                            try:
                                return 1 if await self.delete_object(k, client=http_client) else 0
                            except Exception:  # noqa: BLE001
                                return 0

                    results = await asyncio.gather(*(_del_one(k) for k in chunk))
                    deleted += sum(results)
        finally:
            if should_close:
                await http_client.aclose()
        return deleted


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
        region="auto",
    )


def resolve_b2_endpoint(settings: Settings) -> str | None:
    explicit = (getattr(settings, "b2_endpoint_url", "") or "").strip().rstrip("/")
    if not explicit:
        return None
    parsed = urlsplit(explicit)
    if parsed.scheme == "https" and parsed.hostname:
        return explicit
    return None


def is_b2_configured(settings: Settings) -> bool:
    endpoint = resolve_b2_endpoint(settings)
    bucket = (getattr(settings, "b2_bucket", "") or "").strip()
    access_key = (getattr(settings, "b2_access_key_id", "") or "").strip()
    secret_key = (getattr(settings, "b2_secret_access_key", "") or "").strip()
    return bool(
        endpoint
        and bucket
        and _SAFE_BUCKET_RE.fullmatch(bucket)
        and access_key
        and secret_key
    )


def build_b2_client(settings: Settings) -> R2OffloadClient | None:
    if not is_b2_configured(settings):
        return None
    endpoint = resolve_b2_endpoint(settings)
    if not endpoint:
        return None
    return R2OffloadClient(
        endpoint_url=endpoint,
        bucket=settings.b2_bucket.strip(),
        access_key_id=settings.b2_access_key_id.strip(),
        secret_access_key=settings.b2_secret_access_key.strip(),
        region=getattr(settings, "b2_region", "auto") or "auto",
    )


def presign_r2_put_url(
    settings: Settings,
    key: str,
    *,
    expires_seconds: int = 1800,
) -> str | None:
    """Mint a short-lived SigV4 PUT presigned URL for direct Edge Worker -> R2 uploads."""
    if not is_r2_configured(settings):
        return None
    endpoint = resolve_r2_endpoint(settings)
    if not endpoint:
        return None
    clean_key = (key or "").strip().lstrip("/")
    if not clean_key or ".." in clean_key.split("/") or "\\" in clean_key:
        return None
    return sign_aws_sigv4_presigned_url(
        method="PUT",
        endpoint_url=endpoint,
        bucket=settings.r2_bucket.strip(),
        key=clean_key,
        access_key_id=settings.r2_access_key_id.strip(),
        secret_access_key=settings.r2_secret_access_key.strip(),
        expires_seconds=expires_seconds,
        region="auto",
    )


async def verify_r2_object_size(settings: Settings, key: str) -> int | None:
    """HEAD `key` on R2 to confirm upload completed and return its exact size in bytes."""
    client = build_r2_client(settings)
    if client is None:
        return None
    try:
        return await client.head_object(key)
    except Exception as exc:  # noqa: BLE001
        log.warning("r2.head_error", key=key, err=str(exc))
        return None


async def mirror_segment_to_r2(
    settings: Settings,
    local_path: str,
    key: str,
    *,
    cache_control: str = "private, max-age=604800, immutable",
) -> bool:
    """Best-effort mirror of any HLS segment/init to R2 `hot/<key>`.

    Lifetime follows the recording row: objects are removed by the delete
    pipeline when the recording/clip is deleted (no fixed-TTL lifecycle rule).
    """
    hot_key = r2_hot_key(key)
    if not hot_key:
        return False
    client = build_r2_client(settings)
    if client is None:
        return False
    content_type = r2_segment_content_type(key)
    try:
        ok = await client.put_file(
            local_path,
            hot_key,
            content_type,
            cache_control=cache_control,
        )
        if ok:
            log.info("r2.segment_mirrored", key=hot_key)
        return ok
    except Exception as exc:  # noqa: BLE001
        log.warning("r2.segment_mirror_error", key=hot_key, err=str(exc))
        return False


async def mirror_early_segment_to_r2(
    settings: Settings,
    local_path: str,
    key: str,
) -> bool:
    """Best-effort mirror of the first N HLS segments to R2 `hot/<key>` (early mode)."""
    if not getattr(settings, "r2_offload_enabled", True):
        return False
    max_segs = int(getattr(settings, "r2_offload_early_segments", 2) or 0)
    if max_segs <= 0 or not is_r2_early_segment_key(key, max_segs):
        return False
    ok = await mirror_segment_to_r2(
        settings,
        local_path,
        key,
        cache_control="private, max-age=432000, immutable",
    )
    if ok:
        log.info("r2.early_segment_mirrored", key=r2_hot_key(key))
    return ok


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


async def mirror_backup_to_b2(settings: Settings, local_path: str, key: str) -> bool:
    """Best-effort secondary multi-cloud mirror of a compressed SQLite backup (e.g. Backblaze B2)."""
    if not getattr(settings, "b2_offload_backups", True):
        return False
    client = build_b2_client(settings)
    if client is None:
        return False
    try:
        ok = await client.put_file(local_path, key, "application/gzip")
        if ok:
            log.info("b2.backup_mirrored", key=key)
        return ok
    except Exception as exc:  # noqa: BLE001
        log.warning("b2.backup_mirror_error", key=key, err=str(exc))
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
    """Best-effort cleanup of mirrored thumbnails, storyboards, exports, or expired backups in R2."""
    client = build_r2_client(settings)
    if client is None:
        return 0
    clean_keys = list(dict.fromkeys(k.strip() for k in keys if k and k.strip()))
    if not clean_keys:
        return 0
    try:
        return await client.delete_objects_batch(clean_keys)
    except Exception as exc:  # noqa: BLE001
        log.warning("r2.delete_batch_error", count=len(clean_keys), err=str(exc))
        return 0


async def delete_r2_hot_segments_best_effort(
    settings: Settings, *storage_keys: str | None
) -> int:
    """Best-effort cleanup of mirrored `hot/<key>` segment/init objects in R2."""
    hot_keys = list(
        dict.fromkeys(
            hk for k in storage_keys if (hk := r2_hot_key(k)) is not None
        )
    )
    if not hot_keys:
        return 0
    return await delete_r2_objects_best_effort(settings, *hot_keys)


async def delete_b2_objects_best_effort(settings: Settings, *keys: str | None) -> int:
    """Best-effort cleanup of expired backups in secondary S3 / Backblaze B2."""
    client = build_b2_client(settings)
    if client is None:
        return 0
    clean_keys = list(dict.fromkeys(k.strip() for k in keys if k and k.strip()))
    if not clean_keys:
        return 0
    try:
        return await client.delete_objects_batch(clean_keys)
    except Exception as exc:  # noqa: BLE001
        log.warning("b2.delete_batch_error", count=len(clean_keys), err=str(exc))
        return 0

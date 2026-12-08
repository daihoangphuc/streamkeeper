"""Open-standard S3-compatible Bring-Your-Own-Storage (BYOS) archive helper.

Supports Cloudflare R2, Backblaze B2 S3 API, AWS S3, Wasabi, and any S3v4-compatible
object store using pure httpx + AWS SigV4 with strict SSRF protection (HTTPS-only +
public IP pinning at TCP connect time).
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import socket
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from packages.core.hls import is_safe_hls_init
from packages.core.logging import get_logger
from packages.core.net import create_ssrf_safe_transport, is_safe_url
from packages.core.security import decrypt_db_secret
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, User, UserRecording
from packages.storage.r2_offload import R2OffloadClient, infer_s3_region

log = get_logger("storage.s3_byos")

_SAFE_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$")
_SAFE_REGION_RE = re.compile(r"^[a-z0-9-]{2,64}$")
_SEG_NUM_RE = re.compile(r"seg_(\d+)(?:_(?:part\d+|p\d+))?\.(?:ts|m4s)$", re.IGNORECASE)


@dataclass(frozen=True)
class UserS3Config:
    endpoint_url: str
    region: str
    bucket: str
    access_key_id: str
    secret_access_key: str
    prefix: str = ""


def normalize_s3_prefix(prefix: str | None) -> str:
    """Normalize an optional S3 key prefix, blocking traversal segments."""
    raw = (prefix or "").strip().replace("\\", "/")
    parts: list[str] = []
    for part in raw.split("/"):
        clean = part.strip()
        if not clean or clean == ".":
            continue
        if clean == "..":
            raise ValueError("S3 prefix must not contain '..' path traversal segments")
        parts.append(clean)
    normalized = "/".join(parts)
    if len(normalized) > 240:
        raise ValueError("S3 prefix is too long (max 240 characters)")
    return normalized


def validate_s3_endpoint_url(
    endpoint_url: str,
    *,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> str:
    """Validate that an S3 endpoint uses HTTPS and resolves only to public IPs."""
    clean = (endpoint_url or "").strip().rstrip("/")
    if not clean:
        raise ValueError("S3 endpoint URL is required")
    parsed = urlsplit(clean)
    if parsed.scheme != "https" or not parsed.hostname:
        raise ValueError("S3 endpoint URL must use https:// with a valid hostname")
    if parsed.username or parsed.password:
        raise ValueError("S3 endpoint URL must not embed credentials")
    if parsed.query or parsed.fragment:
        raise ValueError("S3 endpoint URL must not contain query parameters or fragments")
    if not is_safe_url(clean, getaddrinfo_fn=getaddrinfo_fn):
        raise ValueError("S3 endpoint URL is blocked by SSRF protection (private/internal host)")
    return clean


def validate_s3_bucket(bucket: str) -> str:
    clean = (bucket or "").strip()
    if not clean or not _SAFE_BUCKET_RE.fullmatch(clean):
        raise ValueError(
            "Invalid S3 bucket name (3-64 lowercase letters, digits, dots, or hyphens)"
        )
    return clean


def validate_s3_region(region: str | None, endpoint_url: str) -> str:
    clean = (region or "").strip().lower()
    if not clean:
        return infer_s3_region(endpoint_url, "auto")
    if not _SAFE_REGION_RE.fullmatch(clean):
        raise ValueError("Invalid S3 region format")
    return infer_s3_region(endpoint_url, clean)


def mask_access_key_id(access_key_id: str | None) -> str | None:
    """Mask S3 Access Key ID for safe display in API responses."""
    clean = (access_key_id or "").strip()
    if not clean:
        return None
    if len(clean) <= 6:
        return "*" * len(clean)
    return f"{clean[:4]}…{clean[-4:]}"


def resolve_user_s3_config(
    user: User,
    *,
    validate_ssrf: bool = True,
    getaddrinfo_fn: Callable[..., Any] = socket.getaddrinfo,
) -> UserS3Config | None:
    """Decrypt and validate a user's personal S3-compatible BYOS settings."""
    raw_endpoint = (getattr(user, "s3_endpoint_url", None) or "").strip()
    raw_bucket = (getattr(user, "s3_bucket", None) or "").strip()
    raw_ak = getattr(user, "s3_access_key_id", None)
    raw_sk = getattr(user, "s3_secret_access_key", None)
    if not raw_endpoint or not raw_bucket or not raw_ak or not raw_sk:
        return None

    access_key = (decrypt_db_secret(raw_ak) or "").strip()
    secret_key = (decrypt_db_secret(raw_sk) or "").strip()
    if not access_key or not secret_key:
        return None

    if validate_ssrf:
        endpoint = validate_s3_endpoint_url(raw_endpoint, getaddrinfo_fn=getaddrinfo_fn)
    else:
        parsed = urlsplit(raw_endpoint.rstrip("/"))
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError("S3 endpoint URL must use https://")
        endpoint = raw_endpoint.rstrip("/")

    bucket = validate_s3_bucket(raw_bucket)
    region = validate_s3_region(getattr(user, "s3_region", None), endpoint)
    prefix = normalize_s3_prefix(getattr(user, "s3_prefix", None))
    return UserS3Config(
        endpoint_url=endpoint,
        region=region,
        bucket=bucket,
        access_key_id=access_key,
        secret_access_key=secret_key,
        prefix=prefix,
    )


def build_user_s3_client(
    cfg: UserS3Config,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
    timeout: float = 25.0,
) -> R2OffloadClient:
    """Build an SSRF-protected SigV4 S3 client for a user's BYOS archive."""
    safe_transport = transport if transport is not None else create_ssrf_safe_transport()
    return R2OffloadClient(
        endpoint_url=cfg.endpoint_url,
        bucket=cfg.bucket,
        access_key_id=cfg.access_key_id,
        secret_access_key=cfg.secret_access_key,
        region=cfg.region,
        timeout=timeout,
        transport=safe_transport,
    )


def _prefixed_key(prefix: str, rel_key: str) -> str:
    clean_rel = rel_key.lstrip("/")
    return f"{prefix}/{clean_rel}" if prefix else clean_rel


async def test_user_s3_connection(
    cfg: UserS3Config,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Verify write, read-metadata (HEAD), and delete permissions against user S3 bucket."""
    client = build_user_s3_client(cfg, transport=transport, timeout=15.0)
    probe_key = _prefixed_key(cfg.prefix, f".streamkeeper-probe-{uuid.uuid4().hex[:12]}.json")
    probe_body = json.dumps(
        {"service": "streamkeeper", "probe": True, "ts": datetime.now(UTC).isoformat()},
        separators=(",", ":"),
    ).encode("utf-8")

    try:
        async with client._new_http_client() as http_client:
            uploaded = await client.put_bytes(
                probe_body,
                probe_key,
                "application/json",
                cache_control="no-store",
                client=http_client,
            )
            if not uploaded:
                return {"ok": False, "error": "PUT object failed (check credentials, bucket, and write permission)"}
            head_size = await client.head_object(probe_key, client=http_client)
            deleted = await client.delete_object(probe_key, client=http_client)
            if head_size is None:
                return {"ok": False, "error": "HEAD verification failed after PUT"}
            return {
                "ok": True,
                "bucket": cfg.bucket,
                "region": client.region,
                "prefix": cfg.prefix,
                "probe_key": probe_key,
                "cleaned_up": deleted,
            }
    except Exception as exc:  # noqa: BLE001
        log.warning("s3_byos.test_failed", bucket=cfg.bucket, err=str(exc))
        return {"ok": False, "error": str(exc)}


def _content_type_for_name(filename: str) -> str:
    low = filename.lower()
    if low.endswith(".m3u8"):
        return "application/vnd.apple.mpegurl"
    if low.endswith(".ts"):
        return "video/mp2t"
    if low.endswith(".m4s"):
        return "video/iso.segment"
    if low.endswith(".mp4"):
        return "video/mp4"
    if low.endswith(".webp"):
        return "image/webp"
    if low.endswith((".jpg", ".jpeg")):
        return "image/jpeg"
    if low.endswith(".json"):
        return "application/json"
    return "application/octet-stream"


def _discover_local_artifacts(
    recording: RecordingFile,
    *,
    local_scratch_dir: str | None = None,
    local_media_root: str | None = None,
) -> list[tuple[str, str]]:
    """Find locally available recording files `(local_path, relative_object_key)` without remote re-fetch."""
    storage_key = (recording.storage_key or "").lstrip("/")
    if not storage_key:
        return []
    key_dir = storage_key.rsplit("/", 1)[0] if "/" in storage_key else str(recording.session_id)
    key_name = storage_key.rsplit("/", 1)[-1]

    candidates: dict[str, str] = {}
    search_dirs: list[str] = []
    if local_scratch_dir and os.path.isdir(local_scratch_dir):
        search_dirs.append(local_scratch_dir)
    if local_media_root:
        media_dir = os.path.join(local_media_root, key_dir)
        if os.path.isdir(media_dir):
            search_dirs.append(media_dir)

    start_idx = recording.start_seg_idx
    end_idx = recording.end_seg_idx

    for directory in search_dirs:
        try:
            entries = sorted(os.listdir(directory))
        except OSError:
            continue
        for fname in entries:
            full = os.path.join(directory, fname)
            if not os.path.isfile(full):
                continue
            rel_key = f"{key_dir}/{fname}"
            if rel_key in candidates:
                continue
            if fname == key_name or fname == "index.m3u8" or is_safe_hls_init(fname):
                candidates[rel_key] = full
                continue
            if recording.thumbnail_key and fname == recording.thumbnail_key.rsplit("/", 1)[-1]:
                candidates[recording.thumbnail_key.lstrip("/")] = full
                continue
            if fname.startswith("thumb.") or fname == "storyboard.jpg":
                candidates[rel_key] = full
                continue
            if recording.format == "mp4" and fname.lower().endswith(".mp4"):
                candidates[rel_key] = full
                continue
            seg_match = _SEG_NUM_RE.match(fname)
            if seg_match:
                idx = int(seg_match.group(1))
                if start_idx is not None and idx < start_idx:
                    continue
                if end_idx is not None and idx > end_idx:
                    continue
                candidates[rel_key] = full

    return [(local_path, rel_key) for rel_key, local_path in sorted(candidates.items())]


def _build_recording_sidecar(recording: RecordingFile) -> bytes:
    created = getattr(recording, "created_at", None)
    payload = {
        "schema": "streamkeeper.recording.v1",
        "recording_id": str(recording.id),
        "session_id": str(recording.session_id),
        "storage_key": recording.storage_key,
        "thumbnail_key": recording.thumbnail_key,
        "format": recording.format,
        "duration_seconds": recording.duration_seconds,
        "file_size_bytes": recording.file_size_bytes,
        "resolution": recording.resolution,
        "video_codec": recording.video_codec,
        "audio_codec": recording.audio_codec,
        "segment_count": recording.segment_count,
        "start_seg_idx": recording.start_seg_idx,
        "end_seg_idx": recording.end_seg_idx,
        "created_at": created.isoformat() if created is not None else None,
        "mirrored_at": datetime.now(UTC).isoformat(),
    }
    return json.dumps(payload, indent=2, sort_keys=True).encode("utf-8")


async def mirror_recording_to_user_s3(
    db: AsyncSession,
    recording: RecordingFile,
    *,
    local_scratch_dir: str | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    validate_ssrf: bool = True,
) -> dict[str, Any]:
    """Best-effort mirror of finalized recording metadata + local artifacts to user S3 BYOS buckets.

    Never raises and never blocks/fails recording finalization if a user's external S3 endpoint
    is unreachable or credentials have rotated.
    """
    summary: dict[str, Any] = {"users_mirrored": 0, "objects_uploaded": 0, "errors": 0}
    try:
        user_ids: set[uuid.UUID] = set()
        if getattr(recording, "owner_user_id", None) is not None:
            user_ids.add(recording.owner_user_id)
        linked_ids = (
            await db.execute(
                select(UserRecording.user_id).where(UserRecording.recording_file_id == recording.id)
            )
        ).scalars().all()
        user_ids.update(linked_ids)
        if not user_ids:
            return summary

        users = (
            await db.execute(
                select(User).where(
                    User.id.in_(user_ids),
                    User.s3_endpoint_url.is_not(None),
                    User.s3_bucket.is_not(None),
                )
            )
        ).scalars().all()
        if not users:
            return summary

        settings = get_settings()
        scratch_dir = local_scratch_dir or os.path.join(
            settings.recorder_local_scratch_dir, str(recording.session_id)
        )
        local_media_root = getattr(settings, "local_media_root", None)
        artifacts = await asyncio.to_thread(
            _discover_local_artifacts,
            recording,
            local_scratch_dir=scratch_dir,
            local_media_root=local_media_root,
        )
        sidecar_bytes = _build_recording_sidecar(recording)
        storage_key = (recording.storage_key or "").lstrip("/")
        key_dir = storage_key.rsplit("/", 1)[0] if "/" in storage_key else str(recording.session_id)
        sidecar_rel = f"{key_dir}/.recording-{str(recording.id)[:8]}.json"

        for user in users:
            try:
                cfg = resolve_user_s3_config(user, validate_ssrf=validate_ssrf)
                if cfg is None:
                    continue
                client = build_user_s3_client(cfg, transport=transport, timeout=30.0)
                uploaded_for_user = 0
                async with client._new_http_client() as http_client:
                    sidecar_key = _prefixed_key(cfg.prefix, sidecar_rel)
                    if await client.put_bytes(
                        sidecar_bytes,
                        sidecar_key,
                        "application/json",
                        cache_control="private, max-age=3600",
                        client=http_client,
                    ):
                        uploaded_for_user += 1
                    for local_path, rel_key in artifacts:
                        dest_key = _prefixed_key(cfg.prefix, rel_key)
                        ok = await client.put_file(
                            local_path,
                            dest_key,
                            _content_type_for_name(rel_key),
                            client=http_client,
                        )
                        if ok:
                            uploaded_for_user += 1
                if uploaded_for_user > 0:
                    summary["users_mirrored"] += 1
                    summary["objects_uploaded"] += uploaded_for_user
                    log.info(
                        "s3_byos.mirrored",
                        user_id=str(user.id),
                        recording_id=str(recording.id),
                        bucket=cfg.bucket,
                        objects=uploaded_for_user,
                    )
            except Exception as exc:  # noqa: BLE001
                summary["errors"] += 1
                log.warning(
                    "s3_byos.mirror_failed",
                    user_id=str(user.id),
                    recording_id=str(recording.id),
                    err=str(exc),
                )
    except Exception as exc:  # noqa: BLE001
        summary["errors"] += 1
        log.warning("s3_byos.mirror_lookup_failed", recording_id=str(recording.id), err=str(exc))
    return summary

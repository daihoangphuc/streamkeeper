"""S3-compatible object storage repository (boto3).

Backend is configurable via S3_* env vars -- Garage (self-hosted) by default, or
Cloudflare R2 / Backblaze B2 (managed). Deliberately NOT MinIO (see README
section 12). boto3 is synchronous, so calls are offloaded with asyncio.to_thread.
"""
from __future__ import annotations

import asyncio
import os
from typing import Any

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings
from packages.storage.base import UploadResult

log = get_logger("storage.s3")


class ObjectStorage:
    supports_local_path: bool = False

    def __init__(self, settings: Settings | None = None) -> None:
        try:
            import boto3
            from botocore.config import Config
        except ImportError as exc:
            raise RuntimeError(
                "boto3 is required for S3 storage backend. Install with `pip install .[s3]`"
            ) from exc

        self.settings = settings or get_settings()
        self.bucket = self.settings.s3_bucket
        self._client = boto3.client(
            "s3",
            endpoint_url=self.settings.s3_endpoint_url or None,
            region_name=self.settings.s3_region or None,
            aws_access_key_id=self.settings.s3_access_key or None,
            aws_secret_access_key=self.settings.s3_secret_key or None,
            config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
        )

    async def ensure_bucket(self) -> None:
        await asyncio.to_thread(self._ensure_bucket_sync)

    def _ensure_bucket_sync(self) -> None:
        try:
            self._client.head_bucket(Bucket=self.bucket)
        except Exception:  # noqa: BLE001
            try:
                self._client.create_bucket(Bucket=self.bucket)
                log.info("storage.bucket_created", bucket=self.bucket)
            except Exception as exc:  # noqa: BLE001
                log.warning("storage.bucket_ensure_failed", err=str(exc))

    async def upload_file(
        self, path: str, key: str, content_type: str, **_kwargs: Any
    ) -> UploadResult:
        await asyncio.to_thread(
            self._client.upload_file, path, self.bucket, key, {"ContentType": content_type}
        )
        return UploadResult(key=key, size_bytes=os.path.getsize(path))

    async def presign_download(self, key: str, download: bool = False) -> str:
        params = {"Bucket": self.bucket, "Key": key}
        if download:
            filename = key.rsplit("/", 1)[-1]
            params["ResponseContentDisposition"] = f'attachment; filename="{filename}"'
        return await asyncio.to_thread(
            self._client.generate_presigned_url,
            "get_object",
            params,
            self.settings.s3_presign_expiry_seconds,
        )

    def _delete_prefix_sync(self, prefix: str) -> None:
        """Delete every object under a prefix (paginated, ≤1000 keys per call)."""
        paginator = self._client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self.bucket, Prefix=prefix):
            objects = [{"Key": item["Key"]} for item in page.get("Contents", [])]
            for start in range(0, len(objects), 1000):
                self._client.delete_objects(
                    Bucket=self.bucket, Delete={"Objects": objects[start : start + 1000]}
                )

    async def delete_exact_keys(self, keys: list[str]) -> None:
        """Delete ONLY the exact specified object keys (never prefix sweep on `.m3u8`)."""
        clean_keys = list(dict.fromkeys(k for k in keys if k))
        if not clean_keys:
            return
        for start in range(0, len(clean_keys), 1000):
            batch = [{"Key": k} for k in clean_keys[start : start + 1000]]
            await asyncio.to_thread(
                self._client.delete_objects,
                Bucket=self.bucket,
                Delete={"Objects": batch},
            )

    async def delete(self, *keys: str) -> None:
        for key in keys:
            if not key:
                continue
            if key.endswith(".m3u8"):
                # An HLS recording is a whole session prefix (.ts segments,
                # storyboard, thumbnail), not just the manifest. LocalStorage
                # rmtree's the directory and TelegramStorage deletes by prefix;
                # without this, S3 leaks every segment on every delete.
                parent = key.rsplit("/", 1)[0] if "/" in key else key
                await asyncio.to_thread(self._delete_prefix_sync, f"{parent}/")
            await asyncio.to_thread(self._client.delete_object, Bucket=self.bucket, Key=key)

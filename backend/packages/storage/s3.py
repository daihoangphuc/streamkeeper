"""S3-compatible object storage repository (boto3).

Backend is configurable via S3_* env vars -- Garage (self-hosted) by default, or
Cloudflare R2 / Backblaze B2 (managed). Deliberately NOT MinIO (see README
section 12). boto3 is synchronous, so calls are offloaded with asyncio.to_thread.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings

log = get_logger("storage.s3")


@dataclass
class UploadResult:
    key: str
    size_bytes: int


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

    async def upload_file(self, path: str, key: str, content_type: str) -> UploadResult:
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

    async def delete(self, *keys: str) -> None:
        for key in keys:
            if key:
                await asyncio.to_thread(self._client.delete_object, Bucket=self.bucket, Key=key)

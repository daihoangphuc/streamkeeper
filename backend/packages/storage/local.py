"""Local filesystem storage backend.

Saves finalized recordings to a mounted directory instead of S3/Garage, so the
whole record -> finalize -> store -> download pipeline works with zero external
dependencies (spec: \"trước mắt lưu lại ở local trước\").

To keep the same contract as the S3 backend, ``presign_download`` returns a
short-lived, HMAC-signed, same-origin URL (``/media/<key>?exp=..&sig=..``). The
API's ``/media`` route validates the signature and streams the file, so plain
``<a href>`` / ``<img src>`` navigation works exactly like an S3 presigned URL
(no Authorization header needed).
"""
from __future__ import annotations

import asyncio
import errno
import os
import shutil
from typing import Any

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings
from packages.storage.base import UploadResult
from packages.storage.signing import SignedUrlMixin

log = get_logger("storage.local")


class LocalStorage(SignedUrlMixin):
    supports_local_path: bool = True

    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self.root = os.path.realpath(self.settings.local_media_root)
        self._secret = (self.settings.secret_key or "change-me").encode("utf-8")
        self._expiry = self.settings.s3_presign_expiry_seconds

    def _abs(self, key: str) -> str:
        """Resolve a storage key to a canonical path, refusing traversal and symlink escapes."""
        if not key or "\x00" in key:
            raise ValueError("invalid storage key")
        joined = os.path.join(self.root, key)
        path = os.path.realpath(joined)
        if path == self.root or not path.startswith(self.root + os.sep):
            raise ValueError("invalid storage key")
        return path

    def resolve(self, key: str) -> str:
        """Public alias for _abs so routers stop reaching into a private name."""
        return self._abs(key)

    async def ensure_bucket(self) -> None:
        await asyncio.to_thread(os.makedirs, self.root, exist_ok=True)

    def _copy(self, src: str, dest: str) -> None:
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        source_size = os.path.getsize(src)
        if os.path.exists(dest) and os.path.getsize(dest) == source_size:
            # A previous successful attempt already made this upload durable.
            return
        partial = dest + ".partial"
        try:
            # Try same-filesystem atomic move directly without intermediate partial file.
            os.replace(src, dest)
            return
        except OSError as exc:
            if exc.errno != errno.EXDEV:
                raise
        # Cross-filesystem (EXDEV): copy src to partial, flush, fsync, verify size, atomic replace, then unlink src.
        try:
            with open(src, "rb") as source, open(partial, "wb") as target:
                shutil.copyfileobj(source, target)
                target.flush()
                os.fsync(target.fileno())
            if os.path.getsize(partial) != source_size:
                raise OSError("partial upload size does not match source")
            os.replace(partial, dest)
        except Exception:
            # Clean partial ONLY if src still exists to avoid losing the last valid copy.
            if os.path.exists(src) and os.path.exists(partial):
                try:
                    os.remove(partial)
                except FileNotFoundError:
                    pass
            raise
        if os.path.exists(src):
            try:
                os.remove(src)
            except FileNotFoundError:
                pass

    async def upload_file(
        self, path: str, key: str, content_type: str, **_kwargs: Any
    ) -> UploadResult:
        dest = self._abs(key)
        await asyncio.to_thread(self._copy, path, dest)
        size_bytes = await asyncio.to_thread(os.path.getsize, dest)
        return UploadResult(key=key, size_bytes=size_bytes)



    async def delete_exact_keys(self, keys: list[str]) -> None:
        """Delete ONLY the exact listed files (never rmtree on `.m3u8`), pruning empty parent dirs."""
        dirs_to_prune: set[str] = set()
        for key in dict.fromkeys(k for k in keys if k):
            try:
                path = self._abs(key)
            except ValueError:
                continue
            if await asyncio.to_thread(os.path.isfile, path):
                await asyncio.to_thread(os.remove, path)
            parent = os.path.dirname(path)
            if parent and parent != self.root and parent.startswith(self.root + os.sep):
                dirs_to_prune.add(parent)
        for directory in dirs_to_prune:
            if await asyncio.to_thread(os.path.isdir, directory):
                try:
                    await asyncio.to_thread(os.rmdir, directory)
                except OSError:
                    pass

    async def delete(self, *keys: str) -> None:
        # Collect parent directories of individually-removed files so we can
        # attempt to rmdir them after all deletions. rmdir is a no-op if the
        # directory still has children, so this is always safe.
        dirs_to_prune: set[str] = set()

        for key in keys:
            if not key:
                continue
            try:
                path = self._abs(key)
            except ValueError:
                continue
            if key.endswith(".m3u8"):
                # An HLS recording is a whole directory. Deleting only the
                # manifest would orphan every .ts segment on disk forever --
                # retention would silently stop reclaiming space.
                directory = os.path.dirname(path)
                if (
                    directory
                    and directory.startswith(self.root + os.sep)
                    and await asyncio.to_thread(os.path.isdir, directory)
                ):
                    await asyncio.to_thread(shutil.rmtree, directory, True)
                    continue
            if await asyncio.to_thread(os.path.exists, path):
                await asyncio.to_thread(os.remove, path)
            parent = os.path.dirname(path)
            if parent and parent != self.root and parent.startswith(self.root + os.sep):
                dirs_to_prune.add(parent)

        # Remove session directories that are now empty (e.g. after deleting
        # final.mp4 + thumb.jpg for a MKV recording). os.rmdir raises OSError
        # if the directory is not empty, so we swallow that silently.
        for directory in dirs_to_prune:
            if await asyncio.to_thread(os.path.isdir, directory):
                try:
                    await asyncio.to_thread(os.rmdir, directory)
                except OSError:
                    pass  # not empty — leave it alone

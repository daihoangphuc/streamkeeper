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
import hashlib
import hmac
import os
import shutil
import time
from dataclasses import dataclass
from urllib.parse import quote

from packages.core.logging import get_logger
from packages.core.settings import Settings, get_settings

log = get_logger("storage.local")


@dataclass
class UploadResult:
    key: str
    size_bytes: int


class LocalStorage:
    def __init__(self, settings: Settings | None = None) -> None:
        self.settings = settings or get_settings()
        self.root = os.path.abspath(self.settings.local_media_root)
        self._secret = (self.settings.secret_key or "change-me").encode("utf-8")
        self._expiry = self.settings.s3_presign_expiry_seconds

    def _abs(self, key: str) -> str:
        """Resolve a storage key to an absolute path, refusing path traversal."""
        path = os.path.abspath(os.path.join(self.root, key))
        if path != self.root and not path.startswith(self.root + os.sep):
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

    async def upload_file(self, path: str, key: str, content_type: str) -> UploadResult:
        dest = self._abs(key)
        await asyncio.to_thread(self._copy, path, dest)
        return UploadResult(key=key, size_bytes=os.path.getsize(dest))

    def _sign(self, key: str, exp: int, download: bool) -> str:
        msg = f"{key}:{exp}:{1 if download else 0}".encode()
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    async def presign_download(self, key: str, download: bool = False) -> str:
        exp = int(time.time()) + self._expiry
        sig = self._sign(key, exp, download)
        query = f"exp={exp}&sig={sig}"
        if download:
            query += "&dl=1"
        return f"/media/{quote(key)}?{query}"

    def verify(self, key: str, exp: str, sig: str, download: bool) -> bool:
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            return False
        if exp_i < int(time.time()):
            return False
        expected = self._sign(key, exp_i, download)
        return hmac.compare_digest(expected, sig or "")

    # --- Prefix signing (HLS, Phase A) -------------------------------------
    # An HLS recording is one manifest plus hundreds of .ts segments. Signing
    # each object separately is not workable, so we sign the *directory* once
    # and accept any key underneath it.
    #
    # The signed message is deliberately shaped differently from _sign's
    # ("prefix:..." vs "<key>:<exp>:<dl>"), so a per-file signature can never be
    # replayed as a prefix grant, nor the reverse.

    HLS_PREFIX_EXPIRY_SECONDS = 6 * 3600

    def _sign_prefix(self, prefix: str, exp: int) -> str:
        msg = f"prefix:{prefix}:{exp}".encode()
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    @staticmethod
    def prefix_of(key: str) -> str:
        """Directory part of a storage key, with no leading/trailing slash."""
        return key.rsplit("/", 1)[0] if "/" in key else ""

    async def presign_prefix(self, key: str, expires_in: int | None = None) -> str:
        """Signed URL for `key` that also authorizes every sibling under its
        directory. Used for index.m3u8 so the player can fetch its segments.

        Longer-lived than presign_download on purpose: a 3-hour recording must
        remain playable to the end without the manifest expiring mid-watch.
        """
        prefix = self.prefix_of(key)
        exp = int(time.time()) + (expires_in or self.HLS_PREFIX_EXPIRY_SECONDS)
        sig = self._sign_prefix(prefix, exp)
        return f"/media/{quote(key)}?exp={exp}&sig={sig}&p=1"

    def verify_prefix(self, key: str, exp: str, sig: str) -> bool:
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            return False
        if exp_i < int(time.time()):
            return False
        expected = self._sign_prefix(self.prefix_of(key), exp_i)
        return hmac.compare_digest(expected, sig or "")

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
                if directory and directory.startswith(self.root + os.sep) and os.path.isdir(directory):
                    await asyncio.to_thread(shutil.rmtree, directory, True)
                    continue
            if os.path.exists(path):
                await asyncio.to_thread(os.remove, path)
            parent = os.path.dirname(path)
            if parent and parent != self.root and parent.startswith(self.root + os.sep):
                dirs_to_prune.add(parent)

        # Remove session directories that are now empty (e.g. after deleting
        # final.mp4 + thumb.jpg for a MKV recording). os.rmdir raises OSError
        # if the directory is not empty, so we swallow that silently.
        for directory in dirs_to_prune:
            if os.path.isdir(directory):
                try:
                    await asyncio.to_thread(os.rmdir, directory)
                except OSError:
                    pass  # not empty — leave it alone

"""HMAC signature mixin for media URL generation and verification."""
from __future__ import annotations

import hashlib
import hmac
import time
from urllib.parse import quote


class SignedUrlMixin:
    _secret: bytes
    _expiry: int
    HLS_PREFIX_EXPIRY_SECONDS: int = 6 * 3600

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

    def _sign_prefix(self, prefix: str, exp: int) -> str:
        msg = f"prefix:{prefix}:{exp}".encode()
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    @staticmethod
    def prefix_of(key: str) -> str:
        """Directory part of a storage key, with no leading/trailing slash."""
        clean = key.strip("/")
        return clean.rsplit("/", 1)[0] if "/" in clean else ""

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

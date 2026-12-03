"""HMAC signature mixin for media URL generation and verification."""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from urllib.parse import quote

_SEG_RANGE_RE = re.compile(r"^(\d+)-(\d+)$")
_SEG_FILE_RE = re.compile(r"^seg_(\d+)(?:_p\d+)?\.ts$")


def _parse_seg_range(raw: str | None) -> tuple[int, int] | None:
    if not raw:
        return None
    m = _SEG_RANGE_RE.match(raw.strip())
    if not m:
        return None
    start_i, end_i = int(m.group(1)), int(m.group(2))
    if start_i < 0 or end_i < start_i:
        return None
    return start_i, end_i


def _ts_segment_index(key: str) -> int | None:
    filename = (key or "").rsplit("/", 1)[-1]
    m = _SEG_FILE_RE.match(filename)
    if not m:
        return None
    return int(m.group(1))

# Signed URLs are BUCKETED: `exp` snaps to the end of a fixed wall-clock window
# so consecutive presign calls inside the same window mint a byte-identical URL.
# The old scheme (exp = now + ttl) produced a fresh URL on every API response,
# and since the URL is part of the cache key neither the browser nor Cloudflare
# could ever serve a thumbnail twice -- every /recordings page load re-fetched
# every image through Python. A URL minted in window k stays valid until
# (k+1)*WINDOW + ttl, i.e. at most one window longer than the configured TTL:
# the cost of full browser/CDN cacheability is a slightly fuzzier expiry.
URL_STABILITY_WINDOW_SECONDS = 3600


def _bucketed_exp(ttl_seconds: int, now: float | None = None) -> int:
    now = time.time() if now is None else float(now)
    window = int(now // URL_STABILITY_WINDOW_SECONDS)
    return int((window + 1) * URL_STABILITY_WINDOW_SECONDS + ttl_seconds)


class SignedUrlMixin:
    _secret: bytes
    _expiry: int
    HLS_PREFIX_EXPIRY_SECONDS: int = 6 * 3600

    def _sign(self, key: str, exp: int, download: bool) -> str:
        msg = f"{key}:{exp}:{1 if download else 0}".encode()
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    async def presign_download(self, key: str, download: bool = False) -> str:
        exp = _bucketed_exp(self._expiry)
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

    def _sign_prefix(self, prefix: str, exp: int, seg_range: str | None = None) -> str:
        if seg_range:
            msg = f"prefix:{prefix}:{exp}:{seg_range}".encode()
        else:
            msg = f"prefix:{prefix}:{exp}".encode()
        return hmac.new(self._secret, msg, hashlib.sha256).hexdigest()

    @staticmethod
    def prefix_of(key: str) -> str:
        """Directory part of a storage key, with no leading/trailing slash."""
        clean = key.strip("/")
        return clean.rsplit("/", 1)[0] if "/" in clean else ""

    async def presign_prefix(
        self,
        key: str,
        expires_in: int | None = None,
        *,
        seg_range: tuple[int, int] | None = None,
    ) -> str:
        """Signed URL for `key` that also authorizes every sibling under its
        directory. Used for index.m3u8 so the player can fetch its segments.

        Longer-lived than presign_download on purpose: a 3-hour recording must
        remain playable to the end without the manifest expiring mid-watch.

        Bucketed like presign_download: the manifest URL (and therefore every
        segment URL derived from its signature) stays identical for an hour, so
        seeking back to already-watched parts is a browser cache hit instead of
        a fresh round trip through the API.

        When `seg_range=(start, end)` is provided (per-user virtual clip), the
        HMAC binds the inclusive segment range so a user cannot fetch sibling
        segments belonging to another user's time window.
        """
        prefix = self.prefix_of(key)
        exp = _bucketed_exp(expires_in or self.HLS_PREFIX_EXPIRY_SECONDS)
        if seg_range is not None:
            start_i, end_i = int(seg_range[0]), int(seg_range[1])
            if start_i >= 0 and end_i >= start_i:
                range_token = f"{start_i}-{end_i}"
                sig = self._sign_prefix(prefix, exp, range_token)
                return f"/media/{quote(key)}?exp={exp}&sig={sig}&p=1&r={range_token}"
        sig = self._sign_prefix(prefix, exp)
        return f"/media/{quote(key)}?exp={exp}&sig={sig}&p=1"

    def verify_prefix(
        self,
        key: str,
        exp: str,
        sig: str,
        *,
        seg_range: str | None = None,
    ) -> bool:
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            return False
        if exp_i < int(time.time()):
            return False
        if seg_range is not None and seg_range.strip():
            parsed = _parse_seg_range(seg_range)
            if parsed is None:
                return False
            start_i, end_i = parsed
            seg_idx = _ts_segment_index(key)
            if seg_idx is not None and not (start_i <= seg_idx <= end_i):
                return False
            expected = self._sign_prefix(self.prefix_of(key), exp_i, f"{start_i}-{end_i}")
            return hmac.compare_digest(expected, sig or "")
        expected = self._sign_prefix(self.prefix_of(key), exp_i)
        return hmac.compare_digest(expected, sig or "")

"""HMAC signature mixin for media URL generation and verification."""
from __future__ import annotations

import hashlib
import hmac
import re
import time
from urllib.parse import quote

_SEG_RANGE_RE = re.compile(r"^(\d+)-(\d+)$")
_SEG_FILE_RE = re.compile(r"^seg_(\d+)(?:_(?:p|part)\d+)?\.(?:ts|m4s)$", re.IGNORECASE)
_INIT_FILE_RE = re.compile(r"^init(?:_\d{5,8})?\.mp4$", re.IGNORECASE)
_SAFE_MANIFEST_RE = re.compile(r"^[A-Za-z0-9._-]+\.m3u8$", re.IGNORECASE)


def _is_valid_media_key(key: str) -> bool:
    if not key:
        return False
    clean = key.lstrip("/")
    if not clean or clean.endswith("/") or "//" in clean:
        return False
    if "\\" in clean or "\x00" in clean or ":" in clean:
        return False
    parts = clean.split("/")
    return not any(p in ("", ".", "..") for p in parts)


def _is_safe_manifest_name(name: str | None) -> bool:
    clean = (name or "").strip()
    return bool(clean and ".." not in clean and _SAFE_MANIFEST_RE.fullmatch(clean))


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
    clean = (key or "").rstrip("/")
    filename = clean.rsplit("/", 1)[-1]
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
    HLS_PREFIX_EXPIRY_SECONDS: int = 3600  # bucketed exp => 1-2h effective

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
        if not _is_valid_media_key(key):
            return False
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            return False
        if exp_i < int(time.time()):
            return False
        expected = self._sign(key.lstrip("/"), exp_i, download)
        return hmac.compare_digest(expected, sig or "")

    def _sign_prefix(
        self,
        prefix: str,
        exp: int,
        seg_range: str | None = None,
        manifest_name: str | None = None,
        master: bool = False,
    ) -> str:
        if master:
            # ABR master grant: bound to the recording base prefix; verify
            # allowlists master/index/segments + low/ subtree only.
            msg = f"prefix:{prefix}:{exp}:master:master.m3u8".encode()
        elif seg_range and manifest_name:
            msg = f"prefix:{prefix}:{exp}:{seg_range}:{manifest_name}".encode()
        elif seg_range:
            msg = f"prefix:{prefix}:{exp}:{seg_range}".encode()
        elif manifest_name:
            msg = f"prefix:{prefix}:{exp}:manifest:{manifest_name}".encode()
        else:
            # Legacy bare-prefix form; no longer issued and verify_prefix
            # rejects it, kept only so the message format stays documented.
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
        """Signed URL for `key` that also authorizes sibling `.ts` segments under its directory.

        When `seg_range=(start, end)` is provided (per-user virtual clip), the
        HMAC binds the inclusive segment range AND exact manifest basename (`m=`)
        so a user cannot read sibling manifests (`index.m3u8`, other `clip_*.m3u8`),
        storyboards, thumbnails, or out-of-range `.ts` segments.
        """
        clean_key = key.lstrip("/")
        prefix = self.prefix_of(clean_key)
        exp = _bucketed_exp(expires_in or self.HLS_PREFIX_EXPIRY_SECONDS)
        if seg_range is not None:
            start_i, end_i = int(seg_range[0]), int(seg_range[1])
            if start_i >= 0 and end_i >= start_i:
                range_token = f"{start_i}-{end_i}"
                manifest_name = clean_key.rsplit("/", 1)[-1]
                if _is_safe_manifest_name(manifest_name):
                    sig = self._sign_prefix(prefix, exp, range_token, manifest_name)
                    return (
                        f"/media/{quote(clean_key)}?exp={exp}&sig={sig}"
                        f"&p=1&r={range_token}&m={quote(manifest_name)}"
                    )
                sig = self._sign_prefix(prefix, exp, range_token)
                return f"/media/{quote(clean_key)}?exp={exp}&sig={sig}&p=1&r={range_token}"
        manifest_name = clean_key.rsplit("/", 1)[-1]
        if _is_safe_manifest_name(manifest_name):
            # Manifest-bound grant: only this manifest plus segment/init
            # siblings, never storyboards/thumbnails/other manifests.
            sig = self._sign_prefix(prefix, exp, manifest_name=manifest_name)
            return (
                f"/media/{quote(clean_key)}?exp={exp}&sig={sig}"
                f"&p=1&m={quote(manifest_name)}"
            )
        # Non-manifest key: fall back to a single-key grant.
        return await self.presign_download(clean_key)

    async def presign_master(
        self, key: str, expires_in: int | None = None
    ) -> str:
        """Signed master.m3u8 URL authorizing both ABR variants under the base.

        Query carries p=1&v=1&m=master.m3u8; verify_prefix(master=True)
        allowlists only master.m3u8, index.m3u8, seg_*/init siblings and the
        low/ subtree -- never clips, storyboards or thumbnails.
        """
        clean_key = key.lstrip("/")
        prefix = self.prefix_of(clean_key)
        exp = _bucketed_exp(expires_in or self.HLS_PREFIX_EXPIRY_SECONDS)
        sig = self._sign_prefix(prefix, exp, master=True)
        return (
            f"/media/{quote(clean_key)}?exp={exp}&sig={sig}"
            f"&p=1&v=1&m=master.m3u8"
        )

    def verify_prefix(
        self,
        key: str,
        exp: str,
        sig: str,
        *,
        seg_range: str | None = None,
        manifest_name: str | None = None,
        is_download: bool = False,
        master: bool = False,
    ) -> bool:
        if is_download or not _is_valid_media_key(key):
            return False
        clean_key = key.lstrip("/")
        try:
            exp_i = int(exp)
        except (TypeError, ValueError):
            return False
        if exp_i < int(time.time()):
            return False
        if master:
            if seg_range:
                return False
            # Resolve the recording base: low/* keys sit one level deeper.
            if "/low/" in clean_key:
                base, rel = clean_key.rsplit("/low/", 1)
                rel = f"low/{rel}"
            else:
                base = self.prefix_of(clean_key)
                rel = clean_key.rsplit("/", 1)[-1]
            if not base:
                return False
            filename = rel.rsplit("/", 1)[-1]
            allowed = rel in ("master.m3u8", "index.m3u8", "low/index.m3u8") or (
                rel.count("/") <= 1
                and (
                    _ts_segment_index(rel) is not None
                    or bool(_INIT_FILE_RE.fullmatch(filename))
                )
                and ("/" not in rel or rel.startswith("low/"))
            )
            if not allowed:
                return False
            expected = self._sign_prefix(base, exp_i, master=True)
            return hmac.compare_digest(expected, sig or "")
        if seg_range is not None and seg_range.strip():
            parsed = _parse_seg_range(seg_range)
            if parsed is None:
                return False
            start_i, end_i = parsed
            filename = clean_key.rsplit("/", 1)[-1]
            seg_idx = _ts_segment_index(clean_key)
            in_range_ts = seg_idx is not None and start_i <= seg_idx <= end_i
            is_init_mp4 = bool(_INIT_FILE_RE.fullmatch(filename))
            if manifest_name is not None and manifest_name.strip():
                clean_m = manifest_name.strip()
                if not _is_safe_manifest_name(clean_m):
                    return False
                if filename != clean_m and not in_range_ts and not is_init_mp4:
                    return False
                expected = self._sign_prefix(
                    self.prefix_of(clean_key), exp_i, f"{start_i}-{end_i}", clean_m
                )
                return hmac.compare_digest(expected, sig or "")
            is_clip_manifest = filename.lower().startswith("clip_") and filename.lower().endswith(".m3u8")
            if not is_clip_manifest and not in_range_ts and not is_init_mp4:
                return False
            expected = self._sign_prefix(self.prefix_of(clean_key), exp_i, f"{start_i}-{end_i}")
            return hmac.compare_digest(expected, sig or "")
        if manifest_name is not None and manifest_name.strip():
            clean_m = manifest_name.strip()
            if not _is_safe_manifest_name(clean_m):
                return False
            filename = clean_key.rsplit("/", 1)[-1]
            is_segment = _ts_segment_index(clean_key) is not None
            is_init_mp4 = bool(_INIT_FILE_RE.fullmatch(filename))
            if filename != clean_m and not is_segment and not is_init_mp4:
                return False
            expected = self._sign_prefix(
                self.prefix_of(clean_key), exp_i, manifest_name=clean_m
            )
            return hmac.compare_digest(expected, sig or "")
        # Bare prefix grants (p=1 without r/m) are no longer accepted: they
        # authorized every sibling file in the directory.
        return False

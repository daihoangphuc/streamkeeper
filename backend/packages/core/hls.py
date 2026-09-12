"""HLS playlist manifest utilities."""
from __future__ import annotations


def ensure_vod_manifest(body: str) -> str:
    """Turn a live playlist into a finished VOD playlist.

    Ensures #EXT-X-PLAYLIST-TYPE:VOD is present and #EXT-X-ENDLIST is at the end.
    Idempotent: if #EXT-X-ENDLIST is already present, returns the body as-is.
    """
    if "#EXT-X-ENDLIST" in body:
        return body
    lines = body.splitlines()
    out = [ln for ln in lines if ln.strip() != "#EXT-X-ENDLIST"]
    if not any(ln.startswith("#EXT-X-PLAYLIST-TYPE") for ln in out):
        insert_at = 1 if out and out[0].startswith("#EXTM3U") else 0
        out.insert(insert_at, "#EXT-X-PLAYLIST-TYPE:VOD")
    out.append("#EXT-X-ENDLIST")
    return "\n".join(out) + "\n"


"""Pure-stdlib HLS playlist and segment utilities (safe for edge_worker)."""
from __future__ import annotations

import os
import re

SEGMENT_NAME_RE = re.compile(r"^seg_(\d{5})(?:_part\d+)?\.ts$")
EXTINF_RE = re.compile(r"^#EXTINF:([0-9.]+)")


def ensure_vod_manifest(body: str) -> str:
    """Turn a live playlist into a finished VOD playlist.

    Ensures #EXT-X-PLAYLIST-TYPE:VOD is present and #EXT-X-ENDLIST is at the end.
    Idempotent: if #EXT-X-ENDLIST is already present, returns the body as-is.
    """
    if "#EXT-X-ENDLIST" in body:
        return body
    lines = body.splitlines()
    out = list(lines)
    if not any(ln.startswith("#EXT-X-PLAYLIST-TYPE") for ln in out):
        insert_at = 1 if out and out[0].startswith("#EXTM3U") else 0
        out.insert(insert_at, "#EXT-X-PLAYLIST-TYPE:VOD")
    out.append("#EXT-X-ENDLIST")
    return "\n".join(out) + "\n"


def hls_segments(session_dir: str) -> list[str]:
    """Return sorted finished MPEG-TS segment filenames in `session_dir`."""
    try:
        names = [
            name
            for name in os.listdir(session_dir)
            if SEGMENT_NAME_RE.match(name)
        ]
    except OSError:
        return []
    names.sort()
    return names


def playlist_segments(playlist_file: str) -> list[str]:
    """Return segment filenames referenced by an existing `.m3u8` file."""
    if not os.path.exists(playlist_file):
        return []
    try:
        with open(playlist_file, encoding="utf-8", errors="ignore") as fh:
            return [
                ln.strip()
                for ln in fh
                if ln.strip() and not ln.lstrip().startswith("#")
            ]
    except OSError:
        return []


def parse_extinf_segments(manifest_body: str) -> list[tuple[str, float]]:
    """Parse `(segment_uri, duration_seconds)` entries from an HLS playlist."""
    entries: list[tuple[str, float]] = []
    pending_dur = 0.0
    for raw_line in manifest_body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#EXTINF:"):
            match = EXTINF_RE.match(line)
            if match:
                try:
                    pending_dur = float(match.group(1))
                except ValueError:
                    pending_dur = 0.0
            continue
        if line.startswith("#"):
            continue
        entries.append((line, pending_dur))
        pending_dur = 0.0
    return entries


def total_hls_duration_seconds(manifest_body: str) -> float:
    """Sum all `#EXTINF` durations in an HLS playlist."""
    return sum(dur for _, dur in parse_extinf_segments(manifest_body))

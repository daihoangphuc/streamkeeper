"""Pure-stdlib HLS playlist and segment utilities (safe for edge_worker)."""
from __future__ import annotations

import math
import os
import re

SEGMENT_NAME_RE = re.compile(r"^seg_(\d{5})(?:_part\d+)?\.ts$")
EXTINF_RE = re.compile(r"^#EXTINF:([0-9.]+)")
TARGETDURATION_RE = re.compile(r"^#EXT-X-TARGETDURATION:([0-9]+)")

# Normal segments are 10-30s; >3 min indicates an upstream PTS jump.
MAX_SANE_SEGMENT_SECONDS = 180.0
# <=10 MPEG-TS packets (188B each) means an empty/header-only stub (e.g. 940B/1128B).
MIN_VALID_SEGMENT_BYTES = 1880
# <64 kbps on a >3 min segment is an empty timeline gap caused by a PTS jump.
MIN_SANE_HUGE_SEGMENT_BPS = 8000.0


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


def manifest_needs_sanitization(body: str) -> bool:
    """Fast O(N) scan to detect PTS jumps, zero-duration stubs, or redundant discontinuities."""
    seen_segment = False
    prev_was_discont = False
    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#EXT-X-TARGETDURATION:"):
            m = TARGETDURATION_RE.match(line)
            if m and int(m.group(1)) > MAX_SANE_SEGMENT_SECONDS:
                return True
            continue
        if line.startswith("#EXTINF:"):
            m = EXTINF_RE.match(line)
            if m:
                try:
                    dur = float(m.group(1))
                except ValueError:
                    continue
                if dur <= 0.0 or dur > MAX_SANE_SEGMENT_SECONDS:
                    return True
            continue
        if line == "#EXT-X-DISCONTINUITY":
            if not seen_segment or prev_was_discont:
                return True
            prev_was_discont = True
            continue
        if not line.startswith("#"):
            seen_segment = True
            prev_was_discont = False
    return False


def _lookup_segment_size(uri: str, segment_sizes: dict[str, int] | None) -> int | None:
    if not segment_sizes:
        return None
    clean_uri = uri.split("?", 1)[0].strip()
    size = segment_sizes.get(clean_uri)
    if size is not None:
        return size
    return segment_sizes.get(clean_uri.rsplit("/", 1)[-1])


def _is_broken_segment(dur: float, size: int | None) -> bool:
    if dur <= 0.0:
        return True
    if size is not None and size <= MIN_VALID_SEGMENT_BYTES:
        return True
    if dur > MAX_SANE_SEGMENT_SECONDS:
        if size is None or (size / dur) < MIN_SANE_HUGE_SEGMENT_BPS:
            return True
    return False


def sanitize_vod_manifest(
    body: str,
    *,
    segment_sizes: dict[str, int] | None = None,
) -> str:
    """Drop zero-duration / PTS-jump ghost segments and fix discontinuity + target duration tags.

    Inserts `#EXT-X-DISCONTINUITY` across any dropped gap so hls.js resets its
    PTS/DTS timeline cleanly, recomputes `#EXT-X-TARGETDURATION`, and strips
    leading/duplicate discontinuities. Fails safe by returning `body` unchanged
    if filtering would leave zero segments.
    """
    if segment_sizes is None and not manifest_needs_sanitization(body):
        return body

    headers: list[str] = []
    # Each entry: (had_discontinuity_before, extra_tags, extinf_line, dur, uri)
    entries: list[tuple[bool, list[str], str, float, str]] = []
    has_endlist = False
    started_body = False
    pending_discont = False
    pending_extinf: tuple[str, float] | None = None
    pending_tags: list[str] = []

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line == "#EXT-X-ENDLIST":
            has_endlist = True
            continue
        if line == "#EXT-X-DISCONTINUITY":
            if started_body:
                pending_discont = True
            continue
        if line.startswith("#EXTINF:"):
            started_body = True
            m = EXTINF_RE.match(line)
            dur = 0.0
            if m:
                try:
                    dur = float(m.group(1))
                except ValueError:
                    dur = 0.0
            pending_extinf = (line, dur)
            continue
        if line.startswith("#"):
            if not started_body:
                headers.append(line)
            else:
                pending_tags.append(line)
            continue

        started_body = True
        extinf_line, dur = pending_extinf if pending_extinf is not None else ("#EXTINF:0.000000,", 0.0)
        entries.append((pending_discont, pending_tags, extinf_line, dur, line))
        pending_discont = False
        pending_extinf = None
        pending_tags = []

    if not entries:
        return body

    kept: list[tuple[bool, list[str], str, float, str]] = []
    dropped_since_last_kept = False
    carry_discont = False

    for had_discont, extra_tags, extinf_line, dur, uri in entries:
        if had_discont:
            carry_discont = True
        size = _lookup_segment_size(uri, segment_sizes)
        if _is_broken_segment(dur, size):
            if kept:
                dropped_since_last_kept = True
            continue
        need_discont = bool(kept) and (carry_discont or dropped_since_last_kept)
        kept.append((need_discont, extra_tags, extinf_line, dur, uri))
        dropped_since_last_kept = False
        carry_discont = False

    if not kept:
        return body

    if len(kept) == len(entries) and not manifest_needs_sanitization(body):
        return body

    max_dur = max(dur for _, _, _, dur, _ in kept)
    target_duration = max(1, math.ceil(max_dur))

    out_lines: list[str] = []
    replaced_target = False
    for hdr in headers:
        if hdr.startswith("#EXT-X-TARGETDURATION:"):
            out_lines.append(f"#EXT-X-TARGETDURATION:{target_duration}")
            replaced_target = True
        else:
            out_lines.append(hdr)
    if not replaced_target:
        insert_at = 1 if out_lines and out_lines[0].startswith("#EXTM3U") else 0
        out_lines.insert(insert_at, f"#EXT-X-TARGETDURATION:{target_duration}")

    for need_discont, extra_tags, extinf_line, _dur, uri in kept:
        if need_discont:
            out_lines.append("#EXT-X-DISCONTINUITY")
        out_lines.extend(extra_tags)
        out_lines.append(extinf_line)
        out_lines.append(uri)

    if has_endlist:
        out_lines.append("#EXT-X-ENDLIST")

    return "\n".join(out_lines) + "\n"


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


def local_ts_segment_sizes(directory: str) -> dict[str, int]:
    """Collect byte sizes of `.ts` segment files present in `directory`."""
    sizes: dict[str, int] = {}
    if not directory:
        return sizes
    try:
        with os.scandir(directory) as it:
            for entry in it:
                if entry.is_file() and entry.name.endswith(".ts"):
                    sizes[entry.name] = entry.stat().st_size
    except OSError:
        pass
    return sizes

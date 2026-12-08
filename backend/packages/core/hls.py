"""Pure-stdlib HLS playlist and segment utilities."""
from __future__ import annotations

import math
import os
import re

SEGMENT_NAME_RE = re.compile(r"^seg_(\d{5,8})(?:_part\d+)?\.(?:ts|m4s)$", re.IGNORECASE)
SAFE_HLS_SEGMENT_RE = re.compile(
    r"^seg_(\d{5,8})(?:_(?:part\d+|p\d+))?\.(?:ts|m4s)$", re.IGNORECASE
)
SAFE_HLS_INIT_RE = re.compile(r"^init(?:_\d{5,8})?\.mp4$", re.IGNORECASE)
SAFE_EXT_X_MAP_RE = re.compile(r'^#EXT-X-MAP:URI="(init(?:_\d{5,8})?\.mp4)"$', re.IGNORECASE)
SAFE_EXT_X_MAP_QUERY_RE = re.compile(
    r'^#EXT-X-MAP:URI="(init(?:_\d{5,8})?\.mp4)(?:\?[^"#\s]+)?"$', re.IGNORECASE
)


def is_safe_hls_init(filename: str) -> bool:
    """Return True only for safe CMAF/fMP4 initialization filenames (`init.mp4`, `init_NNNNN.mp4`)."""
    clean = (filename or "").strip()
    return bool(clean and "/" not in clean and "\\" not in clean and SAFE_HLS_INIT_RE.fullmatch(clean))


def extract_ext_x_map_uri(line: str, *, allow_query: bool = False) -> str | None:
    """Extract the safe relative `init*.mp4` filename from an `#EXT-X-MAP` line, or None."""
    stripped = (line or "").strip()
    pattern = SAFE_EXT_X_MAP_QUERY_RE if allow_query else SAFE_EXT_X_MAP_RE
    m = pattern.fullmatch(stripped)
    return m.group(1) if m else None


def parse_hls_segment_index(uri_or_key: str) -> int | None:
    """Extract numeric segment index from any HLS segment URI or storage key."""
    filename = (uri_or_key or "").strip().rsplit("/", 1)[-1].split("?", 1)[0].split("#", 1)[0]
    m = SAFE_HLS_SEGMENT_RE.fullmatch(filename)
    return int(m.group(1)) if m else None


def filter_hls_manifest_by_range(
    body: str,
    seg_range: tuple[int, int] | str | None,
) -> str:
    """Filter `#EXTINF` + segment entries in an HLS manifest to an inclusive `[start, end]` range."""
    if not body or not seg_range:
        return body
    if isinstance(seg_range, str):
        raw = seg_range.strip()
        if "-" not in raw:
            return body
        left, right = raw.split("-", 1)
        if not (left.isdigit() and right.isdigit()):
            return body
        start_i, end_i = int(left), int(right)
    else:
        start_i, end_i = int(seg_range[0]), int(seg_range[1])
    if start_i < 0 or end_i < start_i:
        return body

    headers: list[str] = []
    out_entries: list[str] = []
    pending_tags: list[str] = []
    has_endlist = False
    in_segments = False
    pending_discont = False
    active_map: str | None = None
    emitted_map: str | None = None

    for raw_line in body.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line == "#EXT-X-ENDLIST":
            has_endlist = True
            continue
        if line.upper().startswith("#EXT-X-MAP:"):
            active_map = line
            continue
        if line == "#EXT-X-DISCONTINUITY":
            in_segments = True
            pending_discont = True
            continue
        if line.startswith("#EXTINF:"):
            in_segments = True
            pending_tags.append(line)
            continue
        if line.startswith("#"):
            if in_segments:
                pending_tags.append(line)
            else:
                headers.append(line)
            continue

        in_segments = True
        idx = parse_hls_segment_index(line)
        if idx is not None and start_i <= idx <= end_i:
            if pending_discont and out_entries:
                out_entries.append("#EXT-X-DISCONTINUITY")
            if active_map and active_map != emitted_map:
                out_entries.append(active_map)
                emitted_map = active_map
            out_entries.extend(pending_tags)
            out_entries.append(line)
            pending_discont = False
        pending_tags = []

    out_lines = list(headers)
    out_lines.extend(out_entries)
    if has_endlist:
        out_lines.append("#EXT-X-ENDLIST")
    return "\n".join(out_lines) + "\n"
FORBIDDEN_HLS_TAG_PREFIXES = (
    "#EXT-X-KEY",
    "#EXT-X-MAP",
    "#EXT-X-MEDIA",
    "#EXT-X-STREAM-INF",
    "#EXT-X-I-FRAME-STREAM-INF",
    "#EXT-X-SESSION-KEY",
    "#EXT-X-SESSION-DATA",
    "#EXT-X-PART",
    "#EXT-X-PART-INF",
    "#EXT-X-PRELOAD-HINT",
    "#EXT-X-RENDITION-REPORT",
)
_FORBIDDEN_HLS_TAGS = frozenset(FORBIDDEN_HLS_TAG_PREFIXES)
EXTINF_RE = re.compile(r"^#EXTINF:([0-9.]+)")
TARGETDURATION_RE = re.compile(r"^#EXT-X-TARGETDURATION:([0-9]+)")


def validate_safe_hls_manifest(body: str, *, allow_query: bool = False) -> bool:
    """Validate that an HLS manifest contains only safe local TS/fMP4 entries.

    Blocks FFmpeg HLS LFI/SSRF vectors such as ``#EXT-X-KEY:URI=...``,
    arbitrary ``#EXT-X-MAP:URI=...``, ``file://``/``http://``/``subfile:`` URIs,
    absolute paths, and ``..`` path traversal segments. Only exact relative CMAF
    init filenames (``init.mp4`` / ``init_NNNNN.mp4``) are allowed in ``#EXT-X-MAP``.
    """
    if not body or "\x00" in body:
        return False
    lines = [raw.strip() for raw in body.splitlines() if raw.strip()]
    if not lines or lines[0] != "#EXTM3U":
        return False
    for line in lines[1:]:
        if line.startswith("#"):
            upper = line.upper()
            tag_parts = upper.split(":", 1)[0].split()
            tag_name = tag_parts[0] if tag_parts else ""
            if tag_name == "#EXT-X-MAP":
                if extract_ext_x_map_uri(line, allow_query=allow_query) is None:
                    return False
                continue
            if tag_name in _FORBIDDEN_HLS_TAGS or "URI=" in upper:
                return False
            continue
        candidate = line.split("?", 1)[0].split("#", 1)[0] if allow_query else line
        if not SAFE_HLS_SEGMENT_RE.fullmatch(candidate):
            return False
    return True

# Normal segments are 10-30s; >3 min indicates an upstream PTS jump.
MAX_SANE_SEGMENT_SECONDS = 180.0
# <=10 MPEG-TS packets (188B each) means an empty/header-only stub (e.g. 940B/1128B).
MIN_VALID_SEGMENT_BYTES = 1880
# <64 kbps on a >3 min segment is an empty timeline gap caused by a PTS jump.
MIN_SANE_HUGE_SEGMENT_BPS = 8000.0

TRACK_MAP_HEADER = "#EXT-X-SK-TRACK-MAP:1"
AUDIO_ONLY_EXTINF_TITLE = "sk:audio"
_TS_VIDEO_STREAM_TYPES = frozenset({0x01, 0x02, 0x10, 0x1B, 0x24, 0x42, 0x51, 0xD1})
_TS_AUDIO_STREAM_TYPES = frozenset({0x03, 0x04, 0x0F, 0x11, 0x81, 0x87})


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


def _is_broken_segment(dur: float, size: int | None, *, is_fmp4: bool = False) -> bool:
    if dur <= 0.0:
        return True
    min_bytes = 256 if is_fmp4 else MIN_VALID_SEGMENT_BYTES
    if size is not None and size <= min_bytes:
        return True
    if dur > MAX_SANE_SEGMENT_SECONDS:
        if size is None or (size / dur) < MIN_SANE_HUGE_SEGMENT_BPS:
            return True
    return False


def manifest_has_track_map(body: str) -> bool:
    """True when the manifest already carries `#EXT-X-SK-TRACK-MAP:1` annotations."""
    return TRACK_MAP_HEADER in body


def _parse_mpegts_pes_modes(data: bytes) -> str:
    pmt_pids: set[int] = set()
    has_video = False
    has_audio = False
    for offset in range(0, len(data) - 187, 188):
        if data[offset] != 0x47:
            continue
        b1 = data[offset + 1]
        b2 = data[offset + 2]
        b3 = data[offset + 3]
        pusi = bool(b1 & 0x40)
        pid = ((b1 & 0x1F) << 8) | b2
        afc = (b3 >> 4) & 0x3
        if afc == 1:
            payload_start = 4
        elif afc == 3:
            payload_start = 5 + data[offset + 4]
        else:
            continue
        if not pusi or payload_start >= 188:
            continue
        payload = data[offset + payload_start : offset + 188]
        if not payload:
            continue
        pointer = payload[0]
        payload = payload[1 + pointer :]
        if len(payload) < 8:
            continue
        if pid == 0x0000 and payload[0] == 0x00:
            section_len = ((payload[1] & 0x0F) << 8) | payload[2]
            end = min(len(payload), 3 + section_len - 4)
            pos = 8
            while pos + 4 <= end:
                prog_num = (payload[pos] << 8) | payload[pos + 1]
                pmt_pid = ((payload[pos + 2] & 0x1F) << 8) | payload[pos + 3]
                if prog_num != 0:
                    pmt_pids.add(pmt_pid)
                pos += 4
        elif pid in pmt_pids and payload[0] == 0x02:
            if len(payload) < 12:
                continue
            section_len = ((payload[1] & 0x0F) << 8) | payload[2]
            end = min(len(payload), 3 + section_len - 4)
            prog_info_len = ((payload[10] & 0x0F) << 8) | payload[11]
            pos = 12 + prog_info_len
            while pos + 5 <= end:
                stype = payload[pos]
                es_info_len = ((payload[pos + 3] & 0x0F) << 8) | payload[pos + 4]
                if stype in _TS_VIDEO_STREAM_TYPES:
                    has_video = True
                elif stype in _TS_AUDIO_STREAM_TYPES:
                    has_audio = True
                pos += 5 + es_info_len
    if has_video:
        return "av"
    if has_audio:
        return "audio"
    return "unknown"


def inspect_mpegts_stream_mode(source: bytes | str, max_packets: int = 40) -> str:
    """Zero-subprocess PAT/PMT probe returning `'av'`, `'audio'`, or `'unknown'`."""
    read_limit = max(188, int(max_packets) * 188)
    if isinstance(source, (bytes, bytearray)):
        data = bytes(source[:read_limit])
    else:
        try:
            with open(source, "rb") as fh:
                data = fh.read(read_limit)
        except OSError:
            return "unknown"
    if len(data) < 188:
        return "unknown"
    return _parse_mpegts_pes_modes(data)


def local_ts_segment_modes(directory: str) -> dict[str, str]:
    """Inspect `.ts` segment PAT/PMT headers in `directory` without spawning ffprobe."""
    modes: dict[str, str] = {}
    if not directory:
        return modes
    try:
        with os.scandir(directory) as it:
            for entry in it:
                if entry.is_file() and entry.name.endswith(".ts"):
                    mode = inspect_mpegts_stream_mode(entry.path)
                    if mode in ("av", "audio"):
                        modes[entry.name] = mode
    except OSError:
        pass
    return modes


def infer_segment_track_modes(
    entries: list[tuple[str, float]],
    segment_sizes: dict[str, int] | None = None,
    explicit_modes: dict[str, str] | None = None,
) -> dict[str, str]:
    """Infer `'av'` vs `'audio'` per segment from explicit PMT probes or byte/duration bitrate."""
    resolved: dict[str, str] = {}
    measured: list[tuple[str, float]] = []

    for uri, dur in entries:
        clean_uri = uri.split("?", 1)[0].strip()
        basename = clean_uri.rsplit("/", 1)[-1]
        explicit = None
        if explicit_modes:
            explicit = explicit_modes.get(clean_uri) or explicit_modes.get(basename)
        if explicit in ("av", "audio"):
            resolved[clean_uri] = explicit
            resolved[basename] = explicit
            continue
        if dur >= 2.0 and segment_sizes:
            size = _lookup_segment_size(uri, segment_sizes)
            if size is not None and size > MIN_VALID_SEGMENT_BYTES:
                measured.append((clean_uri, (size * 8.0) / dur))

    av_bps = sorted(bps for _, bps in measured if bps >= 220_000)
    av_ref = av_bps[len(av_bps) // 2] if av_bps else 0.0

    for clean_uri, bps in measured:
        basename = clean_uri.rsplit("/", 1)[-1]
        # Only mark audio-only by bitrate when there is a real AV baseline in the
        # same VOD so synthetic/static streams are never misclassified without PMT proof.
        mode = "audio" if (av_ref > 0.0 and bps <= 135_000 and bps <= av_ref * 0.35) else "av"
        resolved[clean_uri] = mode
        resolved[basename] = mode

    return resolved


def sanitize_vod_manifest(
    body: str,
    *,
    segment_sizes: dict[str, int] | None = None,
    segment_modes: dict[str, str] | None = None,
    annotate_tracks: bool = False,
) -> str:
    """Drop zero-duration / PTS-jump ghost segments and fix discontinuity + target duration tags.

    Inserts `#EXT-X-DISCONTINUITY` across any dropped gap (and AV <-> Audio-only
    transitions when `annotate_tracks=True`), recomputes `#EXT-X-TARGETDURATION`,
    and strips leading/duplicate discontinuities. Fails safe by returning `body`
    unchanged if filtering would leave zero segments.
    """
    needs_sanitize = manifest_needs_sanitization(body)
    if not annotate_tracks:
        if segment_sizes is None and not needs_sanitize:
            return body
    else:
        if (
            segment_sizes is None
            and segment_modes is None
            and manifest_has_track_map(body)
            and not needs_sanitize
        ):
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
            if line.upper().startswith("#EXT-X-MAP:"):
                pending_tags.append(line)
            elif not started_body:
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
    carry_maps: list[str] = []

    for had_discont, extra_tags, extinf_line, dur, uri in entries:
        if had_discont:
            carry_discont = True
        map_tags = [t for t in extra_tags if t.upper().startswith("#EXT-X-MAP:")]
        other_tags = [t for t in extra_tags if not t.upper().startswith("#EXT-X-MAP:")]
        if map_tags:
            carry_maps = map_tags
        size = _lookup_segment_size(uri, segment_sizes)
        is_fmp4 = uri.split("?", 1)[0].lower().endswith(".m4s")
        if _is_broken_segment(dur, size, is_fmp4=is_fmp4):
            if kept:
                dropped_since_last_kept = True
            continue
        need_discont = bool(kept) and (carry_discont or dropped_since_last_kept)
        merged_tags = [*carry_maps, *other_tags]
        kept.append((need_discont, merged_tags, extinf_line, dur, uri))
        dropped_since_last_kept = False
        carry_discont = False
        carry_maps = []

    if not kept:
        return body

    if len(kept) == len(entries) and not needs_sanitize and (not annotate_tracks or manifest_has_track_map(body)):
        return body

    modes: dict[str, str] = {}
    if annotate_tracks:
        modes = infer_segment_track_modes(
            [(uri, dur) for _, _, _, dur, uri in kept],
            segment_sizes=segment_sizes,
            explicit_modes=segment_modes,
        )

    max_dur = max(dur for _, _, _, dur, _ in kept)
    target_duration = max(1, math.ceil(max_dur))

    out_lines: list[str] = []
    replaced_target = False
    has_track_hdr = False
    for hdr in headers:
        if hdr == TRACK_MAP_HEADER:
            has_track_hdr = True
        if hdr.startswith("#EXT-X-TARGETDURATION:"):
            out_lines.append(f"#EXT-X-TARGETDURATION:{target_duration}")
            replaced_target = True
            if annotate_tracks and not has_track_hdr:
                out_lines.append(TRACK_MAP_HEADER)
                has_track_hdr = True
        else:
            out_lines.append(hdr)
    if not replaced_target:
        insert_at = 1 if out_lines and out_lines[0].startswith("#EXTM3U") else 0
        out_lines.insert(insert_at, f"#EXT-X-TARGETDURATION:{target_duration}")
        if annotate_tracks and not has_track_hdr:
            out_lines.insert(insert_at + 1, TRACK_MAP_HEADER)
            has_track_hdr = True
    elif annotate_tracks and not has_track_hdr:
        out_lines.append(TRACK_MAP_HEADER)

    prev_mode: str | None = None
    for need_discont, extra_tags, extinf_line, _dur, uri in kept:
        clean_uri = uri.split("?", 1)[0].strip()
        existing_title = extinf_line.split(",", 1)[1].strip() if "," in extinf_line else ""
        mode = modes.get(clean_uri) or modes.get(clean_uri.rsplit("/", 1)[-1])
        if mode is None:
            mode = (
                "audio"
                if segment_sizes is None and segment_modes is None and existing_title == AUDIO_ONLY_EXTINF_TITLE
                else "av"
            )
        mode_changed = annotate_tracks and prev_mode is not None and mode != prev_mode
        if need_discont or mode_changed:
            out_lines.append("#EXT-X-DISCONTINUITY")
        out_lines.extend(extra_tags)
        if annotate_tracks and mode == "audio":
            prefix_part = extinf_line.split(",", 1)[0]
            out_lines.append(f"{prefix_part},{AUDIO_ONLY_EXTINF_TITLE}")
        else:
            out_lines.append(extinf_line)
        out_lines.append(uri)
        if annotate_tracks:
            prev_mode = mode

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
    """Collect byte sizes of `.ts` and `.m4s` segment files present in `directory`."""
    sizes: dict[str, int] = {}
    if not directory:
        return sizes
    try:
        with os.scandir(directory) as it:
            for entry in it:
                if entry.is_file() and entry.name.lower().endswith((".ts", ".m4s")):
                    sizes[entry.name] = entry.stat().st_size
    except OSError:
        pass
    return sizes

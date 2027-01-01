"""FFmpeg supervision helpers. Commands are always built as argument lists --
never shell=True and never string-interpolated (spec section 12).
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
from urllib.parse import urlsplit
from weakref import WeakKeyDictionary

from packages.adapters.base import StreamRendition
from packages.core.hls import is_safe_hls_init
from packages.core.logging import get_logger
from packages.core.net import is_allowed_tiktok_stream_url, is_safe_url, is_tiktok_stream_host

log = get_logger("recorder.supervisor")

_probe_semaphores: WeakKeyDictionary[asyncio.AbstractEventLoop, tuple[int, asyncio.Semaphore]] = WeakKeyDictionary()


def _get_probe_semaphore() -> asyncio.Semaphore:
    """Limit concurrent ffprobe checks per event loop to prevent CPU/RAM spikes."""
    from packages.core.settings import get_settings

    limit = max(1, int(getattr(get_settings(), "recorder_probe_concurrency", 3)))
    loop = asyncio.get_running_loop()
    entry = _probe_semaphores.get(loop)
    if entry is None or entry[0] != limit:
        sem = asyncio.Semaphore(limit)
        _probe_semaphores[loop] = (limit, sem)
        return sem
    return entry[1]

_QUALITY_ORDER = {"source": 0, "fhd": 1, "hd": 2, "sd": 3, "audio_only": 4}


# FLV is a single continuous stream; HLS needs per-segment .ts fetches that
# TikTok's CDN gates aggressively (segments return "End of file" from datacenter
# IPs even when the .m3u8 manifest loads fine). Prefer FLV at equal quality.
_PROTOCOL_ORDER = {"flv": 0, "hls": 1}


def _protocol_rank(r: StreamRendition) -> int:
    return _PROTOCOL_ORDER.get(getattr(r, "protocol", "") or "", 99)


def _quality_rank(r: StreamRendition) -> int:
    return _QUALITY_ORDER.get(r.quality, 99)


def _dedupe(items: list[StreamRendition]) -> list[StreamRendition]:
    """Keep first occurrence per (quality, protocol, url) so the candidate list
    never spends an ffprobe attempt twice on the same URL.
    """
    seen: set[tuple] = set()
    out: list[StreamRendition] = []
    for r in items:
        key = (r.quality, getattr(r, "protocol", None), r.url)
        if key in seen:
            continue
        seen.add(key)
        out.append(r)
    return out


def rendition_candidates(
    renditions: list[StreamRendition],
    quality_pref: str,
    prefer_quality: bool = False,
    limit: int = 3,
) -> list[StreamRendition]:
    """Ordered list of renditions to try, best first.

    The caller walks this list and keeps the first entry that ffprobe proves is
    actually flowing (see verify_stream_flowing). That is what makes it safe to
    put a *sharper but riskier* stream in front: an empty HLS `source` costs one
    12s probe, not a 0-byte recording.

    prefer_quality=True (P3, default in production):
        1) exactly quality_pref, FLV first then HLS
        2) everything else sorted by quality, FLV before HLS at equal quality
      -> a `source` that only exists on HLS is tried BEFORE an `hd` FLV, which
         is precisely the bug reported on 26/07/2026 (livestream sharp, the
         recording one rung lower).

    prefer_quality=False (legacy rollback path, RECORDER_PREFER_QUALITY=false):
        1) exactly quality_pref on FLV
        2) any FLV, sharpest first
        3) HLS: quality_pref first, then sharpest
      -> reliability over sharpness, the pre-P3 behaviour, byte for byte.
    """
    if not renditions:
        return []
    if prefer_quality:
        exact = [r for r in renditions if r.quality == quality_pref]
        exact.sort(key=_protocol_rank)
        rest = [r for r in renditions if r.quality != quality_pref]
        rest.sort(key=lambda r: (_quality_rank(r), _protocol_rank(r)))
        ordered = exact + rest
    else:
        exact_flv = [
            r for r in renditions
            if r.quality == quality_pref and r.protocol == "flv"
        ]
        flv = sorted(
            (r for r in renditions if r.protocol == "flv"), key=_quality_rank
        )
        exact_other = [r for r in renditions if r.quality == quality_pref]
        rest = sorted(renditions, key=lambda r: (_quality_rank(r), _protocol_rank(r)))
        ordered = exact_flv + flv + exact_other + rest
    return _dedupe(ordered)[: max(1, limit)]


def select_rendition(
    renditions: list[StreamRendition], quality_pref: str
) -> StreamRendition | None:
    if not renditions:
        return None
    # 1) Best case: the requested quality is available as FLV.
    exact_flv = [
        r for r in renditions
        if r.quality == quality_pref and r.protocol == "flv"
    ]
    if exact_flv:
        return exact_flv[0]
    # 2) Prefer ANY FLV over HLS, best quality first. TikTok's per-segment HLS
    #    (the top-level /stage/ .m3u8) frequently serves empty .ts segments
    #    ("End of file") to non-browser clients -> 0-byte recordings, while the
    #    continuous FLV pull streams reliably with -c copy. A slightly
    #    lower-quality FLV that actually records beats a "source" HLS that
    #    yields nothing.
    flv = [r for r in renditions if r.protocol == "flv"]
    if flv:
        return sorted(flv, key=lambda r: _QUALITY_ORDER.get(r.quality, 99))[0]
    # 3) No FLV at all -> fall back to HLS (requested quality first, else best).
    exact_hls = [r for r in renditions if r.quality == quality_pref]
    if exact_hls:
        return exact_hls[0]
    return sorted(
        renditions, key=lambda r: _QUALITY_ORDER.get(r.quality, 99)
    )[0]


def session_dir(scratch: str, session_id) -> str:
    path = os.path.join(scratch, str(session_id))
    os.makedirs(path, exist_ok=True)
    return path


def free_disk_gb(path: str) -> float:
    os.makedirs(path, exist_ok=True)
    usage = shutil.disk_usage(path)
    return usage.free / (1024 ** 3)


def tail_file(path: str, limit: int = 800) -> str | None:
    """Return the last ``limit`` chars of a text file (e.g. an ffmpeg stderr log),
    or None if missing/empty. Used to surface why a segment captured nothing.
    """
    try:
        size = os.path.getsize(path)
        if size == 0:
            return None
        with open(path, "rb") as fh:
            if size > limit * 4:
                fh.seek(-limit * 4, os.SEEK_END)
            data = fh.read().decode("utf-8", errors="replace").strip()
    except OSError:
        return None
    return data[-limit:] if data else None


# --- HLS helpers (Phase A) -------------------------------------------------
# Segments are named seg_00000.ts .. seg_99999.ts inside the session scratch
# dir, alongside a single index.m3u8 that every ffmpeg respawn appends to.

PLAYLIST_NAME = "index.m3u8"
_SEGMENT_RE = re.compile(r"^seg_(\d+)(?:_(?:part\d+|p\d+))?\.(?:ts|m4s)$", re.IGNORECASE)


def normalize_hls_container(raw: str | None) -> str:
    val = (raw or "ts").strip().lower()
    if val in ("fmp4", "cmaf", "m4s"):
        return "fmp4"
    return "ts"


def init_file_names(out_dir: str) -> list[str]:
    """Sorted list of finished CMAF init segment filenames (`init.mp4`, `init_NNNNN.mp4`)."""
    try:
        with os.scandir(out_dir) as it:
            return sorted(
                entry.name
                for entry in it
                if entry.is_file() and is_safe_hls_init(entry.name)
            )
    except OSError:
        return []


def playlist_path(out_dir: str) -> str:
    return os.path.join(out_dir, PLAYLIST_NAME)


def segment_names(out_dir: str) -> list[str]:
    """Sorted list of finished segment filenames. Ignores ffmpeg's in-flight
    `.tmp` files, so a caller never sees a half-written segment.
    """
    try:
        with os.scandir(out_dir) as it:
            return sorted(entry.name for entry in it if entry.is_file() and _SEGMENT_RE.match(entry.name))
    except OSError:
        return []



def segment_names_cached(out_dir: str, cache: dict) -> list[str]:
    """segment_names() with a per-caller cache invalidated by directory mtime.

    ffmpeg renames `.tmp` -> final name (and the uploader deletes uploaded
    segments); both operations change the directory mtime_ns. While mtime is
    unchanged the directory contents cannot have changed, so reusing the last
    sorted list is behaviourally identical to a fresh scandir -- but costs one
    stat syscall instead of scanning every entry.
    """
    try:
        stamp = os.stat(out_dir).st_mtime_ns
    except OSError:
        return []
    hit = cache.get(out_dir)
    if hit is not None and hit[0] == stamp:
        return list(hit[1])
    names = segment_names(out_dir)
    cache[out_dir] = (stamp, names)
    return list(names)


def playlist_segment_names(out_dir: str) -> list[str]:
    """Segment ten trong index.m3u8 -- nguon su that DUY NHAT ve nhung gi da ghi.

    Ke tu khi streaming upload xoa .ts khoi scratch ngay sau khi day len archive
    tier, danh sach file tren dia KHONG con dai dien cho toan bo ban ghi nua.
    Playlist thi co: ffmpeg chay voi hls_flags append_list nen moi respawn deu
    noi them vao cung mot file va khong bao gio cat bot.
    """
    try:
        with open(playlist_path(out_dir), encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    return sorted(n for n in (ln.strip() for ln in lines) if _SEGMENT_RE.match(n))


def all_segment_names(out_dir: str) -> list[str]:
    """Hop cua segment tren dia va segment trong playlist."""
    return sorted(set(segment_names(out_dir)) | set(playlist_segment_names(out_dir)))


def total_segment_count(out_dir: str) -> int:
    """Tong so segment DA GHI, ke ca nhung cai da upload xong va xoa khoi dia."""
    return len(all_segment_names(out_dir))


def next_segment_index(out_dir: str) -> int:
    """Segment number ffmpeg should start from on (re)spawn.

    Without this, a respawn restarts at seg_00000.ts and silently overwrites the
    footage already captured before the stream URL expired.

    Phai tinh tren HOP dia+playlist: neu chi nhin vao dia thi sau khi streaming
    upload don sach cac segment cu, mot lan respawn se quay ve seg_00000.ts va
    ghi de len chinh nhung segment vua duoc luu tru.
    """
    names = all_segment_names(out_dir)
    if not names:
        return 0
    return int(_SEGMENT_RE.match(names[-1]).group(1)) + 1


async def salvage_tmp_segments(out_dir: str) -> int:
    """Cuu segment .tmp con sot lai sau khi ffmpeg bi ket thuc dot ngot.

    Day chinh la nguyen nhan "bam Stop nhung khong luu duoc gi": neu ffmpeg
    khong kip dong segment dang ghi (bi SIGKILL sau timeout, hoac Stop roi vao
    dung khoang giua hai segment khi chua co segment nao hoan tat), ffmpeg de
    lai seg_NNNNN.ts.tmp va KHONG ghi dong nao vao playlist -> he thong ket
    luan "khong bat duoc du lieu nao" va danh dau phien that bai, vut bo toan bo
    thuoc phim.

    Ham nay doi ten .tmp -> .ts va noi them mot muc #EXTINF vao playlist de
    doan phim do van nam trong ban ghi cuoi cung.
    """
    try:
        entries = sorted(os.listdir(out_dir))
    except OSError:
        return 0
    known = set(playlist_segment_names(out_dir))
    rescued = 0
    for entry in entries:
        if not entry.endswith(".ts.tmp"):
            continue
        name = entry[: -len(".tmp")]
        if not _SEGMENT_RE.match(name) or name in known:
            continue
        src = os.path.join(out_dir, entry)
        dst = os.path.join(out_dir, name)
        try:
            if os.path.getsize(src) <= 0 or os.path.exists(dst):
                os.remove(src)
                continue
        except OSError:
            continue
        duration = await _probe_duration(src)
        if duration <= 0:
            # Khong doc duoc do dai => file cut giua chung, khong dua vao ban ghi.
            try:
                os.remove(src)
            except OSError:
                pass
            continue
        try:
            os.replace(src, dst)
        except OSError:
            continue
        try:
            await asyncio.to_thread(_append_playlist_segment, playlist_path(out_dir), name, duration)
        except OSError:
            continue
        rescued += 1
        log.info("segment.salvaged", name=name, duration=round(duration, 2))
    return rescued


def _append_playlist_segment(path: str, name: str, duration: float) -> None:
    needs_header = not os.path.exists(path) or os.path.getsize(path) == 0
    with open(path, "a", encoding="utf-8") as fh:
        if needs_header:
            fh.write(
                "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n"
            )
        fh.write(f"#EXTINF:{duration:.3f},\n{name}\n")


async def _kill_and_reap(proc: asyncio.subprocess.Process | None) -> None:
    if proc is not None and proc.returncode is None:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
        try:
            await proc.wait()
        except Exception:  # noqa: BLE001
            pass


async def _probe_duration(path: str, timeout: float = 10.0) -> float:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        "-i", path,
    ]
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.CancelledError:
        await _kill_and_reap(proc)
        raise
    except (asyncio.TimeoutError, FileNotFoundError, OSError):
        # Khong kill thi tien trinh ffprobe bi treo van song va ngam CPU den
        # khi no tu ket thuc -- moi lan salvage goi ham nay mot lan cho moi
        # segment .tmp, nen mot o dia cham co de lai hang loat ffprobe mo coi.
        await _kill_and_reap(proc)
        return 0.0
    try:
        return float(out.decode().strip())
    except (TypeError, ValueError):
        return 0.0


def _input_stream_args(protocol: str | None) -> list[str]:
    """Input-side reconnect options, chosen by the *source* protocol.

    -reconnect_at_eof MUST NOT be used with an HLS input. An .m3u8 is a small
    file that legitimately ends: the http layer is supposed to return EOF so the
    hls demuxer can parse it and start fetching .ts segments. With
    reconnect_at_eof the http layer treats that normal EOF as an error and
    reopens the playlist instead, forever -- observed in production as
    "Will reconnect at 660 in 0 second(s), error=End of file" repeated 4072
    times with zero segments written, while ffprobe (which never gets these
    flags) validated the very same URL as healthy.

    FLV is the opposite case: an endless progressive stream where EOF really does
    mean the CDN dropped us, so reconnecting there is what keeps long recordings
    alive across network blips.
    """
    args = [
        "-protocol_whitelist", "http,https,tcp,tls,crypto",
        "-rw_timeout", "20000000",  # 20s I/O timeout (us): bail on a dead CDN read
        "-reconnect", "1", "-reconnect_streamed", "1",
        "-reconnect_delay_max", "10",
    ]
    if (protocol or "").lower() == "hls":
        # Segment URLs carry query strings; without this ffmpeg can refuse them.
        return args + ["-allowed_extensions", "ALL"]
    return args + ["-reconnect_at_eof", "1"]


# Fill in a missing PTS instead of passing the gap through to the player.
#
# TikTok's HLS ladder emits exactly one video packet per GOP with neither PTS
# nor DTS -- measured on a real recording as packets 2, 62, 122, 182 ... i.e.
# every 60th frame at 30fps, the packet immediately after each keyframe.
# ffmpeg tolerates that (it decoded the segment with zero warnings), so the
# .ts is fine for ffprobe, VLC and the server-side /export remux. hls.js
# cannot: to build an fMP4 sample table it needs a concrete duration for every
# sample, and an absent timestamp yields an invalid moof. Chrome then rejects
# the whole append with
#   CHUNK_DEMUXER_ERROR_APPEND_FAILED: RunSegmentParserLoop: stream parsing
#   failed
# and the <video> element never buffers a single byte -- readyState 0,
# buffered [], play() rejecting with NotSupportedError, play button greyed out.
#
# The FLV renditions were never affected because ffmpeg rebuilds their
# timestamps while remuxing FLV -> MPEG-TS. The source:hls path is -c copy, so
# it carried TikTok's defect through verbatim. That path only became reachable
# with the P3 "record at true source quality" change, which is why every
# recording made before it plays fine.
#
# Do NOT replace this with the two obvious alternatives, both measured here:
#   -fflags +genpts        no-op, still 10 packets without PTS
#   -fflags +genpts+igndts no-op, still 10
#   -bsf:v setts=pts=DTS   fills all 10, but flattens PTS onto DTS for EVERY
#                          packet. With has_b_frames=2 that destroys B-frame
#                          presentation order: verified pts/dts going from
#                          1.466667/1.400000 to 1.400000/1.400000. It trades an
#                          unplayable file for a subtly out-of-order one.
#
# The conditional form below touches a packet only when its PTS is absent,
# deriving one from the previous output PTS plus the frame duration. Verified
# on the failing segment: 10 missing -> 0, the filled packet landing at 1.500333
# between its neighbours 1.467 and 1.534, and the count of packets where
# pts == dts unchanged at 140, so no reordering. Still -c copy: no re-encode,
# no CPU cost, no loss of the source quality P3 exists to preserve.
#
# The commas must stay backslash-escaped: ffmpeg's bitstream-filter option
# parser splits its argument list on commas, and this is passed straight to
# execve with no shell involved.
_HLS_PTS_REPAIR_BSF = "setts=pts=if(eq(PTS\\,NOPTS)\\,PREV_OUTPTS+DURATION\\,PTS)"


def _video_bsf_args(protocol: str | None) -> list[str]:
    """Output-side video bitstream filters, chosen by the *source* protocol."""
    if (protocol or "").lower() == "hls":
        return ["-bsf:v", _HLS_PTS_REPAIR_BSF]
    return []


async def start_ffmpeg_hls(
    url: str,
    out_dir: str,
    start_number: int,
    discontinuity: bool,
    segment_seconds: int,
    headers: dict[str, str] | None = None,
    proxy: str | None = None,
    input_protocol: str | None = None,
    container: str | None = None,
) -> asyncio.subprocess.Process:
    """Spawn ffmpeg writing MPEG-TS or fMP4/CMAF segments + an appended HLS playlist.

    Flag rationale (do not change without measuring):
      hls_list_size 0        keep every segment in the playlist (this is a VOD
                             archive, not a sliding live window)
      append_list            a respawn appends to index.m3u8 instead of
                             truncating everything recorded so far
      omit_endlist           no #EXT-X-ENDLIST while recording, so the browser
                             can watch the session live and keep polling
      independent_segments   every segment starts on a keyframe -> the player
                             can seek to any segment without decoding backwards
      temp_file              ffmpeg writes seg_x.ts.tmp then renames; readers
                             never open a half-written segment
      discont_start          emits #EXT-X-DISCONTINUITY at this spawn's first
                             segment. Required after a reconnect, otherwise the
                             player's timeline breaks at the join.
    """
    os.makedirs(out_dir, exist_ok=True)
    use_fmp4 = normalize_hls_container(container) == "fmp4"
    flags = "append_list+omit_endlist+independent_segments+temp_file"
    if discontinuity:
        flags += "+discont_start"
    if use_fmp4:
        init_name = (
            f"init_{start_number:05d}.mp4"
            if (start_number > 0 and discontinuity)
            else "init.mp4"
        )
        container_args = [
            "-hls_segment_type", "fmp4",
            "-hls_fmp4_init_filename", init_name,
            "-hls_flags", flags,
            "-hls_start_number_source", "generic",
            "-start_number", str(start_number),
            "-hls_segment_filename", os.path.join(out_dir, "seg_%05d.m4s"),
        ]
    else:
        container_args = [
            "-hls_segment_type", "mpegts",
            "-hls_flags", flags,
            "-hls_start_number_source", "generic",
            "-start_number", str(start_number),
            "-hls_segment_filename", os.path.join(out_dir, "seg_%05d.ts"),
        ]
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        "-threads", "1", "-probesize", "1000000", "-analyzeduration", "2000000",
        *_ffmpeg_header_args(headers),
        *_input_stream_args(input_protocol),
        "-i", url,
        "-c", "copy",
        *_video_bsf_args(input_protocol),
        "-f", "hls",
        "-hls_time", str(segment_seconds),
        # KHÔNG dùng -hls_segment_size: cờ đó ép muxer sang chế độ single-file
        # + EXT-X-BYTERANGE (đã kiểm chứng bằng ffmpeg thật), tức là cả bản ghi
        # dồn vào một file .ts khổng lồ -- không thể đưa lên Telegram và không
        # thể tải về. Giới hạn kích thước được thực thi ở tầng upload
        # (TelegramStorage._split_oversized_segment) chứ không phải ở muxer.
        "-hls_list_size", "0",
        *container_args,
        playlist_path(out_dir),
    ]
    # Same reasoning as start_ffmpeg: stderr must never be an unread PIPE or a
    # long recording deadlocks. Append (not truncate) so every respawn's errors
    # accumulate in one diagnosable log.
    err = await asyncio.to_thread(open, os.path.join(out_dir, "ffmpeg.log"), "ab")
    try:
        return await asyncio.create_subprocess_exec(
            *cmd, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=err,
            env=_proxy_env(proxy),
        )
    finally:
        await asyncio.to_thread(err.close)


_ORIG_START_FFMPEG_HLS = start_ffmpeg_hls


async def start_hls_recording(
    url: str,
    out_dir: str,
    start_number: int,
    discontinuity: bool,
    segment_seconds: int,
    headers: dict[str, str] | None = None,
    proxy: str | None = None,
    input_protocol: str | None = None,
    settings=None,
):
    """Start HLS recording using the native Rust transmuxer daemon when available,
    falling back transparently to `start_ffmpeg_hls` when disabled, mocked, or absent.
    """
    from apps.recorder_worker import transmuxer

    if settings is None:
        from packages.core.settings import get_settings

        settings = get_settings()

    guarded = await asyncio.to_thread(_guard_stream_url_and_headers, url, headers, settings)
    if guarded is None:
        raise ValueError("stream URL blocked by SSRF allowlist")
    headers = guarded
    container = normalize_hls_container(getattr(settings, "hls_container", "ts"))
    if start_ffmpeg_hls is _ORIG_START_FFMPEG_HLS and transmuxer.should_use_rust_transmuxer(settings):
        try:
            rust_kwargs = {"container": container} if container == "fmp4" else {}
            return await transmuxer.start_rust_hls(
                settings=settings,
                url=url,
                out_dir=out_dir,
                start_number=start_number,
                discontinuity=discontinuity,
                segment_seconds=segment_seconds,
                headers=headers,
                proxy=proxy,
                input_protocol=input_protocol,
                **rust_kwargs,
            )
        except Exception as exc:  # noqa: BLE001
            if getattr(settings, "recorder_engine", "auto") == "rust":
                raise
            log.warning("transmuxer.start_fallback_ffmpeg", err=str(exc))

    ffmpeg_kwargs = {"container": container} if container == "fmp4" else {}
    return await start_ffmpeg_hls(
        url,
        out_dir,
        start_number=start_number,
        discontinuity=discontinuity,
        segment_seconds=segment_seconds,
        headers=headers,
        proxy=proxy,
        input_protocol=input_protocol,
        **ffmpeg_kwargs,
    )


def _ffmpeg_header_args(headers: dict[str, str] | None) -> list[str]:
    """Translate an HTTP header dict into ffmpeg/ffprobe *input* options (they must
    appear before -i). TikTok's CDN stalls or 403s requests without a browser
    User-Agent + Referer, which is why a bare ffprobe/ffmpeg call times out.
    """
    if not headers:
        return []
    hdrs = dict(headers)
    args: list[str] = []
    ua = hdrs.pop("User-Agent", None) or hdrs.pop("user-agent", None)
    ref = hdrs.pop("Referer", None) or hdrs.pop("referer", None)
    if ua:
        args += ["-user_agent", ua]
    if ref:
        args += ["-referer", ref]
    if hdrs:
        blob = "".join(f"{k}: {v}\r\n" for k, v in hdrs.items())
        args += ["-headers", blob]
    return args


def _proxy_env(proxy: str | None) -> dict[str, str] | None:
    """Route ffmpeg/ffprobe HTTP(S) through a proxy via the environment. Setting
    http_proxy/https_proxy (rather than -http_proxy) also covers the child .ts
    segment connections that ffmpeg's HLS demuxer opens, not just the manifest.
    """
    if not proxy:
        return None
    return {
        **os.environ,
        "http_proxy": proxy, "https_proxy": proxy,
        "HTTP_PROXY": proxy, "HTTPS_PROXY": proxy,
    }


def _guard_stream_url_and_headers(url, headers, settings):
    """Production SSRF guard + Cookie host binding for ffmpeg/ffprobe/Rust.

    Returns sanitized headers, or None when the URL must not be fetched.
    Non-production keeps local test servers working.
    """
    clean = dict(headers or {})
    host = urlsplit(url).hostname if isinstance(url, str) else None
    extra = getattr(settings, "tiktok_stream_host_suffixes", "")
    if not is_tiktok_stream_host(host, extra):
        for key in list(clean):
            if key.strip().lower() in ("cookie", "authorization", "proxy-authorization"):
                clean.pop(key, None)
    if str(getattr(settings, "env", "")).lower() == "production":
        if not is_allowed_tiktok_stream_url(url, extra_suffixes=extra, resolve=True):
            # Also allow other public HTTPS hosts only if explicitly added
            # via the suffix setting (handled above); otherwise block.
            log.warning("stream.blocked_unsafe_url", host=host or "?")
            return None
    return clean

async def verify_stream_flowing(
    url: str, headers: dict[str, str] | None = None, timeout: float = 12.0,
    proxy: str | None = None, protocol: str | None = None,
) -> bool:
    """Quick head-check that bytes are actually flowing before we commit
    to a recording -- avoids saving 0-byte / blank files (spec section 6.4).

    Uses the shared native Rust transmuxer daemon (~1 MiB marginal RAM, zero
    subprocess spawn) when available, falling back seamlessly to `ffprobe` for
    unsupported containers/encryption or when `RECORDER_ENGINE=ffmpeg`.
    """
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        return False

    from apps.recorder_worker import transmuxer
    from packages.core.settings import get_settings

    settings = get_settings()
    guarded = await asyncio.to_thread(_guard_stream_url_and_headers, url, headers, settings)
    if guarded is None:
        return False
    headers = guarded
    host = urlsplit(url).netloc or "?"
    is_real_subprocess = (
        getattr(asyncio.create_subprocess_exec, "__module__", "") == "asyncio.subprocess"
    )
    if is_real_subprocess and transmuxer.should_use_rust_transmuxer(settings):
        try:
            async with _get_probe_semaphore():
                has_video, unsupported = await transmuxer.probe_stream_rust(
                    settings=settings,
                    url=url,
                    protocol=protocol,
                    headers=headers,
                    proxy=proxy,
                    timeout=min(timeout, 10.0),
                )
            if has_video:
                return True
            if not unsupported:
                log.warning(
                    "verify.failed",
                    host=host,
                    engine="rust",
                    has_headers=bool(headers),
                )
                return False
            log.info("verify.rust_unsupported_fallback_ffprobe", host=host)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("verify.rust_probe_error_fallback_ffprobe", host=host, err=str(exc))

    cmd = [
        "ffprobe", "-v", "error",
        "-protocol_whitelist", "http,https,tcp,tls,crypto",
        "-probesize", "1000000", "-analyzeduration", "2000000",
        *_ffmpeg_header_args(headers),
        "-rw_timeout", "8000000",  # 8s I/O timeout (us) -> fail fast if the CDN stalls
        "-select_streams", "v",
        "-show_entries", "stream=codec_type",
        "-of", "csv=p=0",
        "-i", url,
    ]
    proc = None
    try:
        async with _get_probe_semaphore():
            proc = await asyncio.create_subprocess_exec(
                *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                env=_proxy_env(proxy),
            )
            out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.CancelledError:
        await _kill_and_reap(proc)
        raise
    except asyncio.TimeoutError:
        # Kill thay vi bo ffprobe chay tiep: -rw_timeout chi ap dung cho I/O
        # da mo, khong chan truong hop DNS/treo connect, nen tien trinh co
        # the song lau hon cua so verify va ngam tai CPU tren VPS 1 nhan.
        await _kill_and_reap(proc)
        log.warning("verify.timeout", host=host, timeout=timeout, has_headers=bool(headers))
        return False
    except FileNotFoundError as exc:
        log.warning("verify.failed", err=str(exc), host=host)
        return False
    if proc.returncode == 0 and b"video" in out:
        return True
    log.warning(
        "verify.failed",
        host=host,
        returncode=proc.returncode,
        stderr=(err.decode("utf-8", "replace").strip()[:300] or None),
        has_headers=bool(headers),
    )
    return False


async def start_ffmpeg(
    url: str, out_path: str, headers: dict[str, str] | None = None,
    proxy: str | None = None, input_protocol: str | None = None,
) -> asyncio.subprocess.Process:
    """Spawn the recording process. .mkv tolerates a killed process without the
    file-corruption risk .mp4 has; -reconnect* absorbs transient network drops.
    """
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        "-threads", "1", "-probesize", "1000000", "-analyzeduration", "2000000",
        *_ffmpeg_header_args(headers),
        *_input_stream_args(input_protocol),
        "-i", url,
        "-c", "copy", "-f", "matroska",
        out_path,
    ]
    # stderr must NOT be an unread PIPE: over a long recording ffmpeg fills the
    # ~64KB OS pipe buffer, blocks on write(), stops pulling the stream, ignores
    # SIGTERM, and proc.wait() deadlocks (this froze the old "stop now" path).
    # DEVNULL avoids that but throws away the reason a recording captured nothing,
    # so redirect stderr to a per-segment log file on the scratch volume instead:
    # no pipe to fill (no deadlock) AND the CDN error is preserved for diagnosis.
    err = await asyncio.to_thread(open, f"{out_path}.log", "wb")
    try:
        return await asyncio.create_subprocess_exec(
            *cmd, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=err,
            env=_proxy_env(proxy),
        )
    finally:
        await asyncio.to_thread(err.close)


async def terminate(proc, timeout: float = 4.0) -> None:
    """Stop a running ffmpeg process on demand (manual "stop recording now").

    SIGTERM lets ffmpeg finish the segment in flight and flush the playlist (or
    the Matroska trailer on the legacy mkv path), so what is on disk stays
    playable; if it does not exit within ``timeout`` we hard-kill it. With HLS a
    hard kill only costs the single unfinished .ts segment -- every earlier
    segment is already complete and independently playable.

    Vi sao timeout la 4 giay chu khong phai 10: ffmpeg dang chan tren mot
    lenh doc socket tu CDN chi nhan ra SIGTERM khi co goi tin ke tiep, nen
    cho 10 giay hau nhu luon la cho du 10 giay roi van phai SIGKILL. Doan
    phim dang do khong mat: salvage_tmp_segments() nhat lai segment con lai
    tren dia va noi no vao playlist ngay sau khi ham nay tra ve.
    Safe to call if the process already exited.
    """
    if proc is None:
        return
    if hasattr(proc, "stop_graceful"):
        await proc.stop_graceful(timeout=timeout)
        return
    if proc.returncode is not None:
        return
    try:
        proc.terminate()
    except ProcessLookupError:
        return
    try:
        await asyncio.wait_for(proc.wait(), timeout=timeout)
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except ProcessLookupError:
            return
        try:
            await asyncio.wait_for(proc.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            log.warning("ffmpeg.kill_wait_timeout")

"""Low ABR rendition: async gated transcode of one ~480p rung after finalize.

Design (phase2 report): transcode from the stored source playlist so the low
rung shares t=0/duration with the source; publish master.m3u8 last, only
after EXTINF alignment validation. A failed/skipped low rung never touches
the source recording. Disabled by default (LOW_RENDITION_ENABLED=false) --
enable only after benchmarking on the real 2 vCPU / 1 GB VPS.

Safety rails: concurrency 1, ffmpeg -threads 1 + nice, idle gate (no
recording/finalizing session; re-checked during encode, yields by killing
ffmpeg and returning the row to pending), duration/resolution/codec gates,
timeout 2.5x duration, scratch cleanup, upload low/* then master last.
"""
from __future__ import annotations

import asyncio
import os
import re
import shutil
import tempfile

from sqlalchemy import func, select, update

from packages.core.hls import parse_extinf_segments
from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.db.models import RecordingFile, RecordingSession
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("low_rendition")

LOW_DIR = "low"
MASTER_NAME = "master.m3u8"


# ---------------------------------------------------------------- pure parts
def gate_decision(row, settings) -> str | None:
    """Return 'skipped' when the row can never get a low rung, else None."""
    if getattr(row, "format", None) != "hls":
        return "skipped"
    if getattr(row, "start_seg_idx", None) is not None:
        return "skipped"  # clips: no ABR in phase 1
    duration = int(getattr(row, "duration_seconds", 0) or 0)
    max_dur = int(getattr(settings, "low_rendition_max_duration_seconds", 10800) or 10800)
    if duration < 60 or duration > max_dur:
        return "skipped"
    codec = (getattr(row, "video_codec", None) or "").lower()
    if codec and codec not in ("h264", "hevc", "h265", "avc1"):
        return "skipped"
    resolution = getattr(row, "resolution", None) or ""
    m = re.match(r"(\d+)x(\d+)", resolution)
    if m and min(int(m.group(1)), int(m.group(2))) <= 480:
        return "skipped"  # source already low; a second rung buys nothing
    return None


def validate_alignment(src_durs: list[float], low_durs: list[float]) -> str | None:
    """None = aligned. Cumulative EXTINF drift must stay <=1s at every index
    so hls.js level switches land on the same timeline."""
    if not src_durs or not low_durs:
        return "empty playlist"
    if abs(len(src_durs) - len(low_durs)) > 1:
        return f"segment count {len(low_durs)} vs source {len(src_durs)}"
    if abs(sum(src_durs) - sum(low_durs)) > 1.0:
        return "total duration drift > 1s"
    cum_src = cum_low = 0.0
    for i in range(min(len(src_durs), len(low_durs))):
        cum_src += src_durs[i]
        cum_low += low_durs[i]
        if abs(cum_src - cum_low) > 1.0:
            return f"cumulative drift > 1s at segment {i}"
    return None


def peak_bitrate_bps(sizes: list[int], durations: list[float]) -> int:
    """HLS BANDWIDTH = peak segment bitrate (incl. audio), not the average."""
    peak = 0
    for size, dur in zip(sizes, durations):
        if size > 0 and dur > 0:
            peak = max(peak, int(size * 8 / dur))
    return peak


def average_bitrate_bps(total_bytes: int, total_duration: float) -> int:
    if total_bytes <= 0 or total_duration <= 0:
        return 0
    return int(total_bytes * 8 / total_duration)


def build_master_playlist(
    *,
    source_bandwidth: int,
    source_average: int,
    source_resolution: str | None,
    low_bandwidth: int,
    low_average: int,
    low_resolution: str | None,
    codecs: str | None = None,
) -> str:
    def variant(bandwidth: int, average: int, resolution: str | None, uri: str) -> list[str]:
        attrs = [f"BANDWIDTH={max(bandwidth, 1)}"]
        if average:
            attrs.append(f"AVERAGE-BANDWIDTH={average}")
        if resolution and re.fullmatch(r"\d+x\d+", resolution):
            attrs.append(f"RESOLUTION={resolution}")
        if codecs:
            attrs.append(f'CODECS="{codecs}"')
        return ["#EXT-X-STREAM-INF:" + ",".join(attrs), uri]

    lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
    # Low rung first: players that pick the first variant start safe on weak
    # networks; ABR (startLevel=-1) still estimates from throughput.
    lines += variant(low_bandwidth, low_average, low_resolution, "low/index.m3u8")
    lines += variant(source_bandwidth, source_average, source_resolution, "index.m3u8")
    return "\n".join(lines) + "\n"


def ffmpeg_low_args(
    input_playlist: str,
    out_dir: str,
    *,
    segment_seconds: int,
    maxrate_kbps: int,
    audio_copy: bool,
) -> list[str]:
    seg = max(2, int(segment_seconds or 8))
    maxrate = max(200, int(maxrate_kbps or 850))
    return [
        "nice", "-n", "10",
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", input_playlist,
        "-map", "0:v:0", "-map", "0:a?",
        "-vf", "scale='if(gt(iw,ih),-2,480)':'if(gt(iw,ih),480,-2)',fps=fps=30",
        "-c:v", "libx264", "-preset", "superfast", "-profile:v", "main",
        "-level", "4.0", "-pix_fmt", "yuv420p",
        "-maxrate", f"{maxrate}k", "-bufsize", f"{maxrate * 2}k",
        "-g", str(seg * 30), "-sc_threshold", "0",
        "-force_key_frames", f"expr:gte(t,n_forced*{seg})",
        "-threads", "1",
        *(["-c:a", "copy"] if audio_copy else ["-c:a", "aac", "-b:a", "96k"]),
        "-f", "hls",
        "-hls_time", str(seg),
        "-hls_segment_type", "mpegts",
        "-hls_flags", "independent_segments+temp_file",
        "-hls_segment_filename", os.path.join(out_dir, "seg_%05d.ts"),
        os.path.join(out_dir, "index.m3u8"),
    ]


def low_keys(base: str, segment_names: list[str]) -> list[str]:
    return [f"{base}/{LOW_DIR}/{name}" for name in segment_names]


# ------------------------------------------------------------------ job loop
async def _any_session_busy() -> bool:
    async with session_scope() as session:
        count = (
            await session.execute(
                select(func.count())
                .select_from(RecordingSession)
                .where(RecordingSession.status.in_(("recording", "finalizing", "pending")))
            )
        ).scalar_one()
    return bool(count)


async def _set_state(recording_id, state: str, bytes_: int | None = None) -> None:
    values: dict = {"low_variant_state": state}
    if bytes_ is not None:
        values["low_variant_bytes"] = bytes_
    async with session_scope() as session:
        await session.execute(
            update(RecordingFile).where(RecordingFile.id == recording_id).values(**values)
        )
        await session.commit()


async def _cleanup_low_objects(storage, base: str, names: list[str]) -> None:
    keys = low_keys(base, names) + [f"{base}/{LOW_DIR}/index.m3u8", f"{base}/{MASTER_NAME}"]
    delete_exact = getattr(storage, "delete_exact_keys", None)
    try:
        if delete_exact is not None:
            await delete_exact(keys)
        else:
            await storage.delete(*keys)
    except Exception as exc:  # noqa: BLE001 - best effort, source untouched
        log.warning("low_rendition.cleanup_failed", base=base, err=str(exc))


async def _source_playlist(storage, row, settings, work_dir: str) -> str | None:
    if getattr(storage, "supports_local_path", True):
        path = storage.resolve(row.storage_key)
        return path if os.path.isfile(path) else None
    if getattr(storage, "cache_dir", None):
        # Telegram backend: warm every segment, then a local playlist.
        from apps.api.export_engine import write_cached_export_playlist
        from apps.api.routers._telegram_media import warm_export_cache

        await warm_export_cache(storage, row.storage_key, settings)
        return await write_cached_export_playlist(
            storage, row.storage_key, work_dir, settings
        )
    return None


async def process_one_low_rendition(settings=None) -> str:
    """Process at most one pending row. Returns outcome for tests/logging."""
    settings = settings or get_settings()
    if not getattr(settings, "low_rendition_enabled", False):
        return "disabled"
    async with session_scope() as session:
        row = (
            await session.execute(
                select(RecordingFile)
                .where(
                    RecordingFile.low_variant_state == "pending",
                    RecordingFile.state == "active",
                )
                .order_by(RecordingFile.created_at)
                .limit(1)
            )
        ).scalar_one_or_none()
        if row is None:
            return "idle"
        # Detach plain values; the session closes before long work.
        session.expunge(row)

    skip = gate_decision(row, settings)
    if skip:
        await _set_state(row.id, skip)
        return skip
    if getattr(settings, "low_rendition_require_idle", True) and await _any_session_busy():
        return "busy"

    storage = get_storage(settings)
    base = row.storage_key.rsplit("/", 1)[0] if "/" in row.storage_key else ""
    if not base:
        await _set_state(row.id, "skipped")
        return "skipped"
    scratch_root = getattr(settings, "recorder_local_scratch_dir", "/data/tmp")
    work_dir = tempfile.mkdtemp(prefix="sk-low-", dir=scratch_root if os.path.isdir(scratch_root) else None)
    uploaded_names: list[str] = []
    try:
        playlist = await _source_playlist(storage, row, settings, work_dir)
        if not playlist:
            await _set_state(row.id, "skipped")
            return "skipped"
        with open(playlist, encoding="utf-8", errors="replace") as fh:
            src_body = fh.read()
        src_durs = [d for _uri, d in parse_extinf_segments(src_body)]
        if "#EXT-X-SK-TRACK-MAP:1" in src_body:
            await _set_state(row.id, "skipped")  # audio-only ranges: phase 2
            return "skipped"

        out_dir = os.path.join(work_dir, "low")
        os.makedirs(out_dir, exist_ok=True)
        audio_copy = (row.audio_codec or "").lower() in ("aac", "mp4a", "")
        args = ffmpeg_low_args(
            playlist,
            out_dir,
            segment_seconds=int(getattr(settings, "hls_segment_seconds", 8) or 8),
            maxrate_kbps=int(getattr(settings, "low_rendition_maxrate_kbps", 850) or 850),
            audio_copy=audio_copy,
        )
        proc = await asyncio.create_subprocess_exec(
            *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE
        )
        timeout = max(300.0, 2.5 * float(row.duration_seconds or 0))
        elapsed = 0.0
        while True:
            try:
                _out, err = await asyncio.wait_for(proc.communicate(), timeout=10.0)
                break
            except asyncio.TimeoutError:
                elapsed += 10.0
                if elapsed > timeout:
                    proc.kill()
                    await proc.wait()
                    raise RuntimeError("low rendition encode timeout")
                if getattr(settings, "low_rendition_require_idle", True) and await _any_session_busy():
                    # Recording wins the VPS: yield, retry when idle again.
                    proc.kill()
                    await proc.wait()
                    return "yielded"
        if proc.returncode != 0:
            raise RuntimeError(f"ffmpeg failed rc={proc.returncode}: {(err or b'')[-400:]!r}")

        low_playlist = os.path.join(out_dir, "index.m3u8")
        with open(low_playlist, encoding="utf-8", errors="replace") as fh:
            low_body = fh.read()
        low_entries = parse_extinf_segments(low_body)
        low_durs = [d for _uri, d in low_entries]
        problem = validate_alignment(src_durs, low_durs)
        if problem:
            log.warning("low_rendition.alignment_failed", recording_id=str(row.id), problem=problem)
            await _set_state(row.id, "skipped")
            return "skipped"

        seg_names = [os.path.basename(uri.split("?")[0]) for uri, _d in low_entries]
        seg_sizes = [os.path.getsize(os.path.join(out_dir, name)) for name in seg_names]
        total_low = sum(seg_sizes)
        for name in seg_names:
            await storage.upload_file(
                os.path.join(out_dir, name), f"{base}/{LOW_DIR}/{name}", "video/mp2t"
            )
            uploaded_names.append(name)
        await storage.upload_file(
            low_playlist, f"{base}/{LOW_DIR}/index.m3u8", "application/vnd.apple.mpegurl"
        )
        # Source peak from stored size/duration is an average; BANDWIDTH for
        # the source rung uses 1.5x average as a peak estimate (documented),
        # low rung peak is measured exactly from its segments.
        src_avg = average_bitrate_bps(int(row.file_size_bytes or 0), float(row.duration_seconds or 0))
        low_res = None
        m = re.match(r"(\d+)x(\d+)", row.resolution or "")
        if m:
            w, h = int(m.group(1)), int(m.group(2))
            if w > h:
                low_res = f"{max(2, round(w * 480 / h / 2) * 2)}x480"
            else:
                low_res = f"480x{max(2, round(h * 480 / w / 2) * 2)}"
        master = build_master_playlist(
            source_bandwidth=int(src_avg * 1.5) if src_avg else 6_000_000,
            source_average=src_avg,
            source_resolution=row.resolution,
            low_bandwidth=peak_bitrate_bps(seg_sizes, low_durs),
            low_average=average_bitrate_bps(total_low, sum(low_durs)),
            low_resolution=low_res,
        )
        master_path = os.path.join(work_dir, MASTER_NAME)
        with open(master_path, "w", encoding="utf-8") as fh:
            fh.write(master)
        # Publish master LAST, then flip state in one transaction.
        await storage.upload_file(
            master_path, f"{base}/{MASTER_NAME}", "application/vnd.apple.mpegurl"
        )
        await _set_state(row.id, "ready", total_low)
        log.info("low_rendition.ready", recording_id=str(row.id), bytes=total_low)
        return "ready"
    except Exception as exc:  # noqa: BLE001 - isolation: source keeps playing
        log.warning("low_rendition.failed", recording_id=str(row.id), err=str(exc))
        await _cleanup_low_objects(storage, base, uploaded_names)
        # Flood/circuit = transient infra: retry later instead of failing.
        if "flood" in str(exc).lower() or "circuit" in str(exc).lower():
            return "retry"
        await _set_state(row.id, "failed")
        return "failed"
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


async def enqueue_low_rendition(recording_id, settings=None) -> bool:
    """Mark a freshly finalized recording pending (best-effort, gated)."""
    settings = settings or get_settings()
    if not getattr(settings, "low_rendition_enabled", False):
        return False
    async with session_scope() as session:
        result = await session.execute(
            update(RecordingFile)
            .where(
                RecordingFile.id == recording_id,
                RecordingFile.low_variant_state.is_(None),
                RecordingFile.format == "hls",
                RecordingFile.start_seg_idx.is_(None),
            )
            .values(low_variant_state="pending")
        )
        await session.commit()
        return bool(result.rowcount)


async def low_rendition_loop() -> None:
    settings = get_settings()
    if not getattr(settings, "low_rendition_enabled", False):
        log.info("low_rendition.disabled")
        await asyncio.Event().wait()
    interval = max(5.0, float(getattr(settings, "low_rendition_interval_seconds", 120.0) or 120.0))
    while True:
        try:
            outcome = await process_one_low_rendition(settings)
            if outcome in ("idle", "busy", "yielded"):
                await asyncio.sleep(interval)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.warning("low_rendition.loop_error", err=str(exc))
            await asyncio.sleep(interval)

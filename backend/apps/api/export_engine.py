"""HLS -> MP4 export remux engine, hardware encoder probe, and fallback VTT builder."""
from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import tempfile
from collections.abc import Awaitable
from typing import Any
from uuid import UUID

from sqlalchemy import select

from apps.api.export_jobs import export_jobs
from packages.core.hls import (
    SAFE_HLS_SEGMENT_RE,
    extract_ext_x_map_uri,
    local_ts_segment_sizes,
    manifest_needs_sanitization,
    parse_extinf_segments,
    sanitize_vod_manifest,
    validate_safe_hls_manifest,
)
from packages.core.logging import get_logger
from packages.core.security import sign_scoped_ticket, verify_scoped_ticket
from packages.core.storyboard import format_vtt_ts
from packages.db.models import TelegramObject
from packages.db.session import session_scope
from packages.storage import get_storage

log = get_logger("api.recordings")

EXPORT_TTL_SECONDS = 300
_export_slot = asyncio.Semaphore(1)
_ACTIVE_EXPORT_TASKS: set[asyncio.Task[Any]] = set()
_ACTIVE_BACKGROUND_TASKS: set[asyncio.Task[Any]] = set()
_HW_ENCODER_CACHE: str | None | bool = None  # None=unprobed, False=software-only

# Re-encode fallback runs inside the API container (256m / 0.75 CPU), so cap
# the output at 1080p-class pixels: no side may exceed 1920 px, aspect ratio
# preserved. Portrait 1080x1920 (TikTok) and landscape 1920x1080 pass through
# unchanged; 4K sources scale down instead of letting x264 allocate 4K frame
# buffers. force_divisible_by=2 also fixes odd dimensions that libx264
# (yuv420p) would otherwise reject outright.
EXPORT_REENCODE_SCALE_FILTER = (
    "scale=w='if(gt(iw,1920),1920,iw)':h='if(gt(ih,1920),1920,ih)'"
    ":force_original_aspect_ratio=decrease:force_divisible_by=2"
)


def spawn_background_task(coro: Awaitable[Any]) -> asyncio.Task[Any]:
    """Create a background task and retain a strong reference until completion."""
    task = asyncio.create_task(coro)
    _ACTIVE_BACKGROUND_TASKS.add(task)
    task.add_done_callback(_ACTIVE_BACKGROUND_TASKS.discard)
    return task


def export_sign(recording_id: str, exp: int, secret: str) -> str:
    return sign_scoped_ticket("export", recording_id, exp, secret or "change-me")


def export_verify(recording_id: str, exp: str, sig: str, secret: str) -> bool:
    return verify_scoped_ticket("export", recording_id, exp, sig, secret or "change-me")


def export_tmp_root(settings: Any) -> str:
    """Prefer `/dev/shm` for export workdirs when enabled and writable, else system tempdir."""
    try:
        if settings.export_tmp_prefer_shm:
            shm = "/dev/shm"
            if os.path.isdir(shm) and os.access(shm, os.W_OK | os.X_OK):
                return shm
    except Exception:  # noqa: BLE001
        pass
    return tempfile.gettempdir()


def _ffmpeg_encoder_list() -> str:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return ""
    try:
        return (
            subprocess.run(
                [ffmpeg, "-hide_banner", "-encoders"],
                capture_output=True,
                text=True,
                timeout=10,
            ).stdout
            or ""
        )
    except Exception:  # noqa: BLE001
        return ""


def detect_hw_h264_encoder(settings: Any | None = None) -> str | None:
    """Probe available hardware H.264 encoder (nvenc/qsv/vaapi) once per process."""
    global _HW_ENCODER_CACHE
    if _HW_ENCODER_CACHE is not None:
        return _HW_ENCODER_CACHE or None
    try:
        mode = (getattr(settings, "export_hwaccel", None) or "auto").strip().lower()
    except Exception:  # noqa: BLE001
        mode = "auto"
    if mode in ("off", "none", "disable", "disabled"):
        _HW_ENCODER_CACHE = False
        return None
    encoders = _ffmpeg_encoder_list()
    if mode not in ("auto", ""):
        if mode.startswith("h264_") and mode in encoders:
            _HW_ENCODER_CACHE = mode
            return mode
        log.warning("export.hwaccel_unavailable", requested=mode)
        _HW_ENCODER_CACHE = False
        return None
    for cand in ("h264_nvenc", "h264_qsv", "h264_vaapi"):
        if cand in encoders:
            _HW_ENCODER_CACHE = cand
            return cand
    _HW_ENCODER_CACHE = False
    return None


def _ffmpeg_input_protocol_whitelist(playlist: str, *, allow_http: bool = False) -> str:
    """Restrict FFmpeg input protocols to match local vs HTTP/hybrid playlist source."""
    if allow_http or playlist.startswith(("http://", "https://")):
        return "file,http,https,tcp,tls,crypto"
    return "file,crypto"


def export_ffmpeg_args(
    playlist: str, out_path: str, copy_audio: bool = True, *, allow_http: bool = False
) -> list[str]:
    """Build ffmpeg argv to remux an HLS playlist into a faststart MP4 file."""
    audio_args = (
        ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
        if copy_audio
        else ["-c:a", "aac", "-b:a", "128k"]
    )
    return [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-allowed_extensions",
        "ts,m3u8,m4s,mp4",
        "-protocol_whitelist",
        _ffmpeg_input_protocol_whitelist(playlist, allow_http=allow_http),
        "-i",
        playlist,
        "-c:v",
        "copy",
        *audio_args,
        "-movflags",
        "+faststart",
        "-threads",
        "1",
        "-max_muxing_queue_size",
        "1024",
        "-f",
        "mp4",
        out_path,
    ]


def export_reencode_args(
    playlist: str,
    out_path: str,
    hw_encoder: str | None = None,
    *,
    allow_http: bool = False,
) -> list[str]:
    """Build ffmpeg fallback argv when video stream copy fails.

    Single-threaded decode+encode with the ``superfast`` preset: this path
    runs in the 256m API container after two copy attempts already failed,
    so bounded RAM/CPU beats encode speed (``-threads 0`` let x264 spawn a
    thread pool sized to the host and allocate per-thread frame buffers).
    Trade-off: a long re-encode takes longer; the export slot is 1 anyway
    and playback/recording keep their CPU.
    """
    video_args = (
        ["-c:v", hw_encoder]
        if hw_encoder and hw_encoder.startswith("h264_")
        else ["-c:v", "libx264", "-preset", "superfast", "-crf", "23"]
    )
    return [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-allowed_extensions",
        "ts,m3u8,m4s,mp4",
        "-protocol_whitelist",
        _ffmpeg_input_protocol_whitelist(playlist, allow_http=allow_http),
        # Input option: cap decoder frame-threading buffers too.
        "-threads",
        "1",
        "-i",
        playlist,
        "-vf",
        EXPORT_REENCODE_SCALE_FILTER,
        *video_args,
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-threads",
        "1",
        "-max_muxing_queue_size",
        "1024",
        "-f",
        "mp4",
        out_path,
    ]


def export_ffmpeg_args_with_progress(
    playlist: str,
    out_path: str,
    copy_audio: bool = True,
    *,
    allow_http: bool = False,
) -> list[str]:
    argv = export_ffmpeg_args(playlist, out_path, copy_audio=copy_audio, allow_http=allow_http)
    return [argv[0], "-progress", "pipe:1", "-nostats", *argv[1:]]


def parse_ffmpeg_progress_line(line: str) -> float | None:
    """Return processed seconds from an ffmpeg `-progress` `out_time_ms=` line."""
    line = line.strip()
    if line.startswith("out_time_ms="):
        val = line.split("=", 1)[1].strip()
        if val == "N/A":
            return None
        try:
            return float(val) / 1000000.0
        except ValueError:
            return None
    return None


def _read_tail_bytes(path: str, max_bytes: int = 16384) -> bytes:
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            if size > max_bytes:
                fh.seek(size - max_bytes)
            return fh.read(max_bytes)
    except OSError:
        return b""


async def run_export_ffmpeg(job_id: str, args: list[str], *, timeout: float | None = None):
    """Run ffmpeg and report `-progress` seconds; returns `(proc, stderr_bytes)`.

    Redirects `stderr` to a temporary log file instead of an unread OS `PIPE`
    so verbose FFmpeg warnings (>64 KiB) can never deadlock `stdout.readline()`.
    """
    from apps.api.export_jobs import EXPORT_JOB_MAX_RUNTIME_SECONDS

    effective_timeout = (
        timeout if timeout is not None else float(EXPORT_JOB_MAX_RUNTIME_SECONDS)
    )
    job = export_jobs.get(job_id)
    log_dir = job.work_dir if (job and job.work_dir and os.path.isdir(job.work_dir)) else None

    def _open_stderr_log() -> tuple[str, Any]:
        fh = tempfile.NamedTemporaryFile(
            mode="wb", delete=False, prefix="ffmpeg-export-", suffix=".log", dir=log_dir
        )
        return fh.name, fh

    stderr_path, stderr_fh = await asyncio.to_thread(_open_stderr_log)
    proc = None
    try:
        try:
            proc = await asyncio.create_subprocess_exec(
                *args,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=stderr_fh,
            )
        finally:
            await asyncio.to_thread(stderr_fh.close)

        async def _pump_progress() -> None:
            last_written = -1.0
            assert proc is not None and proc.stdout is not None
            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                secs = parse_ffmpeg_progress_line(line_bytes.decode("utf-8", "replace"))
                if secs is not None and secs - last_written >= 1.0:
                    export_jobs.set_progress(job_id, secs)
                    last_written = secs
            await proc.wait()

        await asyncio.wait_for(_pump_progress(), timeout=effective_timeout)
        err = await asyncio.to_thread(_read_tail_bytes, stderr_path)
        return proc, err
    except BaseException:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise
    finally:
        try:
            await asyncio.to_thread(os.unlink, stderr_path)
        except OSError:
            pass


def _write_text_sync(path: str, content: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)


async def write_cached_export_playlist(
    storage: Any,
    storage_key: str,
    out_dir: str,
    settings: Any,
    *,
    seg_range: tuple[int, int] | None = None,
    fallback_http_base: str | None = None,
    fallback_query: str = "",
) -> str | None:
    """Build a local (or hybrid local + loopback HTTP) ffmpeg playlist reusing warmed segments."""
    from apps.api.routers import _telegram_media as tm
    from packages.core.hls import filter_hls_manifest_by_range, parse_hls_segment_index

    try:
        body = await tm._load_clean_manifest_body(storage, storage_key, settings)
        if not validate_safe_hls_manifest(body, allow_query=True):
            log.warning("export.unsafe_manifest_rejected", storage_key=storage_key)
            return None
        if seg_range is not None:
            body = filter_hls_manifest_by_range(body, seg_range)
        prefix = storage.prefix_of(storage_key)
        rewritten: list[str] = []
        found = 0
        for line in body.splitlines():
            uri = line.strip()
            if not uri:
                rewritten.append(line)
                continue
            if uri.upper().startswith("#EXT-X-MAP:"):
                init_rel = extract_ext_x_map_uri(uri, allow_query=True)
                if not init_rel:
                    return None
                init_path = storage.cache_path_for(f"{prefix}/{init_rel}")
                if await asyncio.to_thread(os.path.isfile, init_path):
                    rewritten.append(f'#EXT-X-MAP:URI="{init_path.replace(os.sep, "/")}"')
                elif fallback_http_base and fallback_query:
                    rewritten.append(
                        f'#EXT-X-MAP:URI="{fallback_http_base}/{init_rel}?{fallback_query}"'
                    )
                else:
                    return None
                continue
            if uri.startswith("#"):
                rewritten.append(line)
                continue
            relative = uri.split("?", 1)[0].split("#", 1)[0]
            if not SAFE_HLS_SEGMENT_RE.fullmatch(relative):
                return None
            if seg_range is not None:
                s_idx = parse_hls_segment_index(relative)
                if s_idx is None or not (seg_range[0] <= s_idx <= seg_range[1]):
                    continue
            key = f"{prefix}/{relative}"
            segment_path = storage.cache_path_for(key)
            if await asyncio.to_thread(os.path.isfile, segment_path):
                rewritten.append(segment_path)
                found += 1
            elif fallback_http_base and fallback_query:
                rewritten.append(f"{fallback_http_base}/{relative}?{fallback_query}")
                found += 1
            else:
                return None
        if not found:
            return None
        local_playlist = os.path.join(out_dir, "export.m3u8")
        await asyncio.to_thread(_write_text_sync, local_playlist, "\n".join(rewritten) + "\n")
        return local_playlist
    except Exception as exc:  # noqa: BLE001
        log.debug("export.local_playlist_unavailable", error=str(exc))
        return None


async def write_botapi_export_playlist(
    storage: Any,
    storage_key: str,
    out_dir: str,
    settings: Any,
    *,
    seg_range: tuple[int, int] | None = None,
) -> str | None:
    """Build a local playlist pointing directly at Telegram Bot API shared-volume files."""
    from apps.api.routers import _telegram_media as tm
    from packages.core.hls import filter_hls_manifest_by_range, parse_hls_segment_index

    try:
        body = await tm._load_clean_manifest_body(storage, storage_key, settings)
        if not validate_safe_hls_manifest(body, allow_query=True):
            log.warning("export.unsafe_manifest_rejected", storage_key=storage_key)
            return None
        if seg_range is not None:
            body = filter_hls_manifest_by_range(body, seg_range)
        prefix = storage.prefix_of(storage_key)
        entries: list[tuple[str, str, bool]] = []
        for line in body.splitlines():
            uri = line.strip()
            if not uri:
                entries.append((line, "", False))
                continue
            if uri.upper().startswith("#EXT-X-MAP:"):
                init_rel = extract_ext_x_map_uri(uri, allow_query=True)
                if not init_rel:
                    return None
                entries.append((line, f"{prefix}/{init_rel}", True))
                continue
            if uri.startswith("#"):
                entries.append((line, "", False))
                continue
            relative = uri.split("?", 1)[0].split("#", 1)[0]
            if not SAFE_HLS_SEGMENT_RE.fullmatch(relative):
                return None
            if seg_range is not None:
                s_idx = parse_hls_segment_index(relative)
                if s_idx is None or not (seg_range[0] <= s_idx <= seg_range[1]):
                    continue
            entries.append((line, f"{prefix}/{relative}", False))

        # Manifest order, deduplicated: the first key doubles as the local
        # probe below, so keep it deterministic.
        keys = list(dict.fromkeys(key for _, key, _ in entries if key))
        if not keys:
            return None
        async with session_scope() as session:
            requested_keys = list(keys)
            rows = []
            for start in range(0, len(requested_keys), 500):
                rows.extend(
                    (
                        await session.execute(
                            select(TelegramObject).where(
                                TelegramObject.storage_key.in_(requested_keys[start : start + 500]),
                                TelegramObject.state == "uploaded",
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
        objects = {obj.storage_key: obj for obj in rows}
        local_paths: dict[str, str] = {}
        slots = asyncio.Semaphore(max(1, settings.export_prewarm_concurrency))

        async def resolve_local_path(key: str) -> tuple[str, str] | None:
            obj = objects.get(key)
            if not obj or not obj.file_id:
                return None
            async with slots:
                path = await tm.get_or_refresh_file_path(obj, storage.client, settings)
                if not os.path.isabs(path) or not await asyncio.to_thread(os.path.isfile, path):
                    return None
                return key, path.replace("\\", "/")

        # A-R5: probe the first segment before resolving the rest. On the
        # public Bot API (or any missing local file) the old code paid a
        # getFile (~2.3s each, concurrency 2) for EVERY segment, then threw
        # the whole result away and warmed from scratch. One probe decides
        # the common all-remote case; if it is local, resolve the remainder
        # and cancel outstanding resolves at the first None instead of
        # waiting for the full gather.
        probe = await resolve_local_path(keys[0])
        if probe is None:
            return None
        local_paths[probe[0]] = probe[1]
        remaining = keys[1:]
        if remaining:
            tasks = {
                asyncio.create_task(resolve_local_path(key)) for key in remaining
            }
            try:
                while tasks:
                    done, tasks = await asyncio.wait(
                        tasks, return_when=asyncio.FIRST_COMPLETED
                    )
                    for task in done:
                        item = task.result()
                        if item is None:
                            for pending in tasks:
                                pending.cancel()
                            if tasks:
                                await asyncio.gather(*tasks, return_exceptions=True)
                            return None
                        local_paths[item[0]] = item[1]
            except BaseException:
                for pending in tasks:
                    pending.cancel()
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
                raise

        rewritten = [
            f'#EXT-X-MAP:URI="{local_paths[key]}"' if (key and is_map) else (local_paths[key] if key else line)
            for line, key, is_map in entries
        ]
        local_playlist = os.path.join(out_dir, "export-local.m3u8")
        await asyncio.to_thread(_write_text_sync, local_playlist, "\n".join(rewritten) + "\n")
        return local_playlist
    except Exception as exc:  # noqa: BLE001
        log.debug("export.botapi_playlist_unavailable", error=str(exc))
        return None


def export_disk_needed_bytes(file_size_bytes: int | None) -> int:
    """Free bytes an export must have before it starts (A-R7).

    Warming every segment into tg_cache (~1.0x source) + the remux output
    (~1.0x) + faststart moov relocation headroom puts the real peak near
    2.2x the source size; the old 1.5x check let exports start on disks
    that then filled mid-remux. The flat 512 MiB covers playlist/scratch
    and size-estimate error. Zero-copy botapi/local exports need less, but
    that is only known after the slot is acquired, so the check stays
    conservative rather than failing halfway.
    """
    size = max(0, int(file_size_bytes or 0))
    return (size * 22) // 10 + 512 * 1024 * 1024


def export_job_cancelled(job_id: str) -> bool:
    """Return True if an export job reached terminal `failed` before ffmpeg began."""
    job = export_jobs.get(job_id)
    return job is not None and job.state == "failed"


async def _remove_if_exists(path: str) -> None:
    if await asyncio.to_thread(os.path.exists, path):
        await asyncio.to_thread(os.remove, path)


async def run_export_job(
    job_id: str,
    recording_id: UUID,
    storage_key: str,
    file_size_bytes: int | None,
    settings: Any,
    *,
    seg_range: tuple[int, int] | None = None,
) -> None:
    """Execute serialized HLS -> MP4 export job with audio/video fallback and scratch cleanup."""
    acquired = False

    async def _acquire_export_slot() -> bool:
        nonlocal acquired
        try:
            await _export_slot.acquire()
        except Exception as exc:
            log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
            export_jobs.set_failed(job_id, str(exc))
            return False
        acquired = True
        return True

    tmp_dir: str | None = None
    success = False
    botapi_local_playlist = False
    signed_query = ""
    playlist_uses_http = False
    try:
        def _free_bytes(path: str) -> int:
            return shutil.disk_usage(path).free

        tmp_root = export_tmp_root(settings)
        try:
            free_bytes = await asyncio.to_thread(_free_bytes, tmp_root)
        except OSError:
            free_bytes = 0
        needed = export_disk_needed_bytes(file_size_bytes)
        if free_bytes and free_bytes < needed:
            default_tmp = tempfile.gettempdir()
            if tmp_root != default_tmp:
                try:
                    fallback_free = await asyncio.to_thread(_free_bytes, default_tmp)
                    if fallback_free >= needed:
                        tmp_root = default_tmp
                        free_bytes = fallback_free
                    else:
                        export_jobs.set_failed(job_id, "not enough disk space to build the export file")
                        return
                except OSError as exc:
                    export_jobs.set_failed(job_id, f"cannot verify disk space for export: {exc}")
                    return
            else:
                export_jobs.set_failed(job_id, "not enough disk space to build the export file")
                return

        storage = get_storage()
        local_manifest_dir: str | None = None
        if getattr(storage, "supports_local_path", False) or hasattr(storage, "resolve"):
            playlist = storage.resolve(storage_key)
            if not await asyncio.to_thread(os.path.isfile, playlist):
                export_jobs.set_failed(job_id, "manifest not found")
                return
            local_manifest_dir = os.path.dirname(playlist)
        else:
            if not hasattr(storage, "presign_prefix"):
                export_jobs.set_failed(job_id, "export is not supported by this storage backend")
                return
            signed = (
                await storage.presign_prefix(storage_key, seg_range=seg_range)
                if seg_range is not None
                else await storage.presign_prefix(storage_key)
            )
            signed_query = signed.split("?", 1)[1] if "?" in signed else ""
            playlist = f"http://127.0.0.1:{settings.api_internal_port}{signed}"

            if not await _acquire_export_slot():
                return
            if export_job_cancelled(job_id):
                log.info("export.cancelled_while_queued", job_id=job_id)
                return
            export_jobs.set_running(job_id)
            log.info("export.local_processing_started", job_id=job_id)
            tmp_dir = await asyncio.to_thread(tempfile.mkdtemp, prefix="sk-export-", dir=tmp_root)
            export_jobs.set_work_dir(job_id, tmp_dir)
            botapi_playlist = (
                await write_botapi_export_playlist(
                    storage, storage_key, tmp_dir, settings, seg_range=seg_range
                )
                if seg_range is not None
                else await write_botapi_export_playlist(storage, storage_key, tmp_dir, settings)
            )
            if botapi_playlist:
                playlist = botapi_playlist
                botapi_local_playlist = True
                export_jobs.set_download_progress(job_id, 1, 1)
                log.info("export.botapi_local_playlist_enabled", job_id=job_id)
            else:
                try:
                    from apps.api.routers._telegram_media import warm_export_cache

                    if seg_range is not None:
                        await warm_export_cache(
                            storage,
                            storage_key,
                            settings,
                            on_progress=lambda d, tot: export_jobs.set_download_progress(job_id, d, tot),
                            seg_range=seg_range,
                        )
                    else:
                        await warm_export_cache(
                            storage,
                            storage_key,
                            settings,
                            on_progress=lambda d, tot: export_jobs.set_download_progress(job_id, d, tot),
                        )
                except Exception as exc:  # noqa: BLE001
                    log.warning("export.warm_skipped", job_id=job_id, error=str(exc))
            if export_job_cancelled(job_id):
                log.info("export.cancelled_during_warm", job_id=job_id)
                return

        if not acquired and not await _acquire_export_slot():
            return
        if export_job_cancelled(job_id):
            log.info("export.cancelled_while_queued", job_id=job_id)
            return

        if tmp_dir is None:
            tmp_dir = await asyncio.to_thread(tempfile.mkdtemp, prefix="sk-export-", dir=tmp_root)
            export_jobs.set_work_dir(job_id, tmp_dir)
        out_path = os.path.join(tmp_dir, f"recording-{recording_id}.mp4")

        if local_manifest_dir is not None:
            from packages.core.hls import filter_hls_manifest_by_range, parse_hls_segment_index

            def _read_local_manifest() -> str:
                with open(playlist, encoding="utf-8") as fh:
                    return fh.read()

            raw_manifest = await asyncio.to_thread(_read_local_manifest)
            if not validate_safe_hls_manifest(raw_manifest, allow_query=True):
                log.warning("export.unsafe_local_manifest_rejected", job_id=job_id, storage_key=storage_key)
                export_jobs.set_failed(job_id, "invalid hls manifest")
                return
            if seg_range is not None:
                raw_manifest = filter_hls_manifest_by_range(raw_manifest, seg_range)
            if manifest_needs_sanitization(raw_manifest) or seg_range is not None:
                seg_sizes = await asyncio.to_thread(local_ts_segment_sizes, local_manifest_dir)
                cleaned_manifest = (
                    sanitize_vod_manifest(raw_manifest, segment_sizes=seg_sizes or None)
                    if manifest_needs_sanitization(raw_manifest)
                    else raw_manifest
                )
                base_real = os.path.realpath(local_manifest_dir)
                rewritten_lines: list[str] = []
                for line in cleaned_manifest.splitlines():
                    uri = line.strip()
                    if not uri:
                        rewritten_lines.append(line)
                        continue
                    if uri.upper().startswith("#EXT-X-MAP:"):
                        init_rel = extract_ext_x_map_uri(uri, allow_query=True)
                        if not init_rel:
                            export_jobs.set_failed(job_id, "invalid hls manifest init segment")
                            return
                        abs_init = os.path.realpath(os.path.join(local_manifest_dir, init_rel))
                        if not abs_init.startswith(base_real + os.sep):
                            export_jobs.set_failed(job_id, "invalid hls manifest path")
                            return
                        rewritten_lines.append(f'#EXT-X-MAP:URI="{abs_init.replace(chr(92), "/")}"')
                        continue
                    if uri.startswith("#"):
                        rewritten_lines.append(line)
                        continue
                    rel = uri.split("?", 1)[0].split("#", 1)[0]
                    if not SAFE_HLS_SEGMENT_RE.fullmatch(rel):
                        export_jobs.set_failed(job_id, "invalid hls manifest segment")
                        return
                    if seg_range is not None:
                        s_idx = parse_hls_segment_index(rel)
                        if s_idx is None or not (seg_range[0] <= s_idx <= seg_range[1]):
                            continue
                    abs_seg = os.path.realpath(os.path.join(local_manifest_dir, rel))
                    if not abs_seg.startswith(base_real + os.sep):
                        export_jobs.set_failed(job_id, "invalid hls manifest path")
                        return
                    rewritten_lines.append(abs_seg.replace("\\", "/"))
                sanitized_playlist = os.path.join(tmp_dir, "export-sanitized.m3u8")
                await asyncio.to_thread(
                    _write_text_sync, sanitized_playlist, "\n".join(rewritten_lines) + "\n"
                )
                playlist = sanitized_playlist
                log.info("export.local_manifest_sanitized", job_id=job_id)

        if (
            not getattr(storage, "supports_local_path", False)
            and hasattr(storage, "cache_path_for")
            and not botapi_local_playlist
        ):
            prefix_http_base = (
                f"http://127.0.0.1:{settings.api_internal_port}/media/{storage.prefix_of(storage_key)}"
                if signed_query
                else None
            )
            local_playlist = await write_cached_export_playlist(
                storage,
                storage_key,
                tmp_dir,
                settings,
                seg_range=seg_range,
                fallback_http_base=prefix_http_base,
                fallback_query=signed_query,
            )
            if local_playlist:
                playlist = local_playlist
                playlist_content = await asyncio.to_thread(
                    lambda p: open(p, encoding="utf-8").read(), local_playlist
                )
                playlist_uses_http = "http://127.0.0.1:" in playlist_content
                log.info(
                    "export.local_playlist_enabled",
                    job_id=job_id,
                    hybrid_http=playlist_uses_http,
                )

        args = export_ffmpeg_args_with_progress(
            playlist, out_path, copy_audio=True, allow_http=playlist_uses_http
        )
        if botapi_local_playlist:
            # Bot API segments are extensionless file_NNNNN; ffmpeg 8.x HLS
            # rejects them via allowed_segment_extensions. Allow any extension
            # for this self-generated local playlist (keeps zero-copy source paths).
            _i = args.index("-allowed_extensions")
            args[_i + 1] = "ALL"
            args[_i:_i] = ["-allowed_segment_extensions", "ALL"]
        proc, err = await run_export_ffmpeg(job_id, args)

        if proc.returncode != 0 or not await asyncio.to_thread(os.path.isfile, out_path):
            log.warning(
                "export.copy_audio_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-800:],
            )
            try:
                await _remove_if_exists(out_path)
            except OSError:
                pass
            _retry_args = export_ffmpeg_args_with_progress(
                playlist, out_path, copy_audio=False, allow_http=playlist_uses_http
            )
            if botapi_local_playlist:
                _j = _retry_args.index("-allowed_extensions")
                _retry_args[_j + 1] = "ALL"
                _retry_args[_j:_j] = ["-allowed_segment_extensions", "ALL"]
            proc, err = await run_export_ffmpeg(job_id, _retry_args)

        if proc.returncode != 0 or not await asyncio.to_thread(os.path.isfile, out_path):
            try:
                await _remove_if_exists(out_path)
            except OSError:
                pass
            hw = await asyncio.to_thread(detect_hw_h264_encoder, settings)
            re_argv = export_reencode_args(
                playlist, out_path, hw_encoder=hw, allow_http=playlist_uses_http
            )
            re_argv = [re_argv[0], "-progress", "pipe:1", "-nostats", *re_argv[1:]]
            log.warning("export.retry_full_reencode", recording_id=str(recording_id), hw=hw or "libx264")
            proc, err = await run_export_ffmpeg(job_id, re_argv)

        if proc.returncode != 0 or not await asyncio.to_thread(os.path.isfile, out_path):
            log.error(
                "export.ffmpeg_failed",
                recording_id=str(recording_id),
                returncode=proc.returncode,
                stderr=err.decode("utf-8", "replace")[-2000:],
            )
            export_jobs.set_failed(job_id, "export failed")
        else:
            out_size = await asyncio.to_thread(os.path.getsize, out_path)
            export_jobs.set_done(job_id, out_path, out_size)
            success = True

    except Exception as exc:
        log.error("export.job_failed", job_id=job_id, recording_id=str(recording_id), error=str(exc))
        export_jobs.set_failed(job_id, str(exc))
    finally:
        if acquired:
            _export_slot.release()
        if not success and tmp_dir and await asyncio.to_thread(os.path.exists, tmp_dir):
            await asyncio.to_thread(shutil.rmtree, tmp_dir, ignore_errors=True)


def build_fallback_storyboard_vtt(manifest_body: str, thumb_url: str | None) -> str | None:
    """Build per-segment fallback WebVTT using shared `#EXTINF` parser and VTT timestamp formatter."""
    segments = parse_extinf_segments(manifest_body)
    if not segments:
        return None
    cues: list[tuple[float, float]] = []
    cursor = 0.0
    for _uri, dur in segments[:500]:
        cues.append((cursor, cursor + dur))
        cursor += dur
    payload = thumb_url or ""
    out = ["WEBVTT", ""]
    for start, end in cues:
        out.append(f"{format_vtt_ts(start)} --> {format_vtt_ts(end)}")
        out.append(payload)
        out.append("")
    return "\n".join(out) + "\n"

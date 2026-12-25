"""FFmpeg-based segment splitting for objects exceeding Telegram's 20 MB getFile limit."""
from __future__ import annotations

import asyncio
import glob
import math
import os
from collections.abc import Awaitable, Callable
from typing import Any

from packages.core.logging import get_logger
from packages.media_errors import SubprocessFailedError, SubprocessTimeoutError

log = get_logger(__name__)

# Aim below the Telegram ceiling so keyframe-aligned copy-splits never land
# just above the limit (a 20s 36 MB segment previously produced an 18-20 MB
# part that still failed upload). Retry up to this many times with a smaller
# target when a rare long-GOP part still overshoots.
_SPLIT_TARGET_RATIO = 0.72
_SPLIT_MAX_ATTEMPTS = 3
_SPLIT_MIN_RATIO = 0.15


def _cleanup_parts(part_paths: list[str]) -> None:
    for p_path in part_paths:
        try:
            os.remove(p_path)
        except OSError:
            pass


async def _run_ffmpeg_split(
    path: str,
    split_template: str,
    seg_seconds: float,
    split_timeout: float,
) -> list[str]:
    cmd = [
        "ffmpeg",
        "-y",
        "-i",
        path,
        "-c",
        "copy",
        "-f",
        "segment",
        "-segment_time",
        f"{seg_seconds:.2f}",
        "-segment_format",
        "mpegts",
        split_template,
    ]

    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        _stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=split_timeout)
    except TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise SubprocessTimeoutError(f"ffmpeg split timed out after {split_timeout:.0f}s") from None
    except BaseException:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise

    if proc.returncode != 0:
        raise SubprocessFailedError(
            f"ffmpeg split failed ({proc.returncode}): {stderr.decode(errors='replace')[:400]}"
        )

    return sorted(glob.glob(split_template.replace("%02d", "*")))


def _write_split_sidecar(path: str, orig: str, parts: list[tuple[str, float]]) -> None:
    """Persist a split mapping (Finding 17b) so finalize can re-apply it after the
    recorder clobbers the live playlist (ffmpeg's hls muxer is a black box)."""
    import json

    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump({"orig": orig, "parts": [[n, float(d)] for n, d in parts]}, fh)
    os.replace(tmp, path)


async def split_oversized_segment(
    path: str,
    key: str,
    content_type: str,
    sha_orig: str | None,
    *,
    max_object_bytes: int,
    split_timeout: float,
    get_duration_fn: Callable[[str], Awaitable[float]],
    rewrite_manifest_fn: Callable[[str, str, list[tuple[str, float]]], Any],
    upload_single_fn: Callable[..., Awaitable[Any]],
    mark_uploaded_fn: Callable[[str, int, str | None], Awaitable[None]],
    chat_id: str | None = None,
    bot_token: str | None = None,
) -> Any:
    """Split an oversized `.ts` segment into <18 MB sub-segments and upload each."""
    from packages.storage.base import UploadResult

    size = await asyncio.to_thread(os.path.getsize, path)
    duration = await get_duration_fn(path)

    dir_name = os.path.dirname(path)
    base_name = os.path.basename(path)
    part_prefix = base_name.rsplit(".", 1)[0]
    split_template = os.path.join(dir_name, f"{part_prefix}_p%02d.ts")
    part_pattern = os.path.join(dir_name, f"{part_prefix}_p*.ts")

    part_paths: list[str] = []
    used_attempts = 0
    try:
        if duration <= 0:
            raise RuntimeError(f"cannot split {key}: invalid duration {duration!r}")
        target_ratio = _SPLIT_TARGET_RATIO
        for attempt in range(1, _SPLIT_MAX_ATTEMPTS + 1):
            used_attempts = attempt
            _cleanup_parts(glob.glob(part_pattern))
            seg_seconds = math.floor(duration * max_object_bytes * target_ratio / max(size, 1))
            if seg_seconds < 1.0:
                seg_seconds = 1.0

            part_paths = await _run_ffmpeg_split(path, split_template, seg_seconds, split_timeout)
            if not part_paths:
                raise RuntimeError(
                    f"ffmpeg split succeeded but no parts were found for pattern {part_pattern}"
                )

            part_sizes = [await asyncio.to_thread(os.path.getsize, p) for p in part_paths]
            max_part_size = max(part_sizes)
            if max_part_size <= max_object_bytes:
                break

            if attempt >= _SPLIT_MAX_ATTEMPTS:
                worst_idx = part_sizes.index(max_part_size)
                worst_name = os.path.basename(part_paths[worst_idx])
                raise RuntimeError(
                    f"cannot split {key} below the {max_object_bytes} byte Telegram"
                    f" limit: part {worst_name} is still {max_part_size} bytes. Lower"
                    " HLS_SEGMENT_SECONDS or force a shorter keyframe interval."
                )

            # Long-GOP copy splits can overshoot the requested target by one
            # keyframe interval. Scale the next attempt down proportionally.
            target_ratio = min(target_ratio * 0.85, target_ratio * (max_object_bytes / max_part_size) * 0.9)
            target_ratio = max(_SPLIT_MIN_RATIO, target_ratio)
            _cleanup_parts(part_paths)

        dtos = await asyncio.gather(*(get_duration_fn(p_path) for p_path in part_paths))
        parts: list[tuple[str, float]] = [
            (os.path.basename(p_path), float(p_dur))
            for p_path, p_dur in zip(part_paths, dtos, strict=True)
        ]

        manifest_path = os.path.join(dir_name, "index.m3u8")
        await asyncio.to_thread(rewrite_manifest_fn, manifest_path, base_name, parts)
        # Finding 17b: persist the mapping so finalize re-applies it even if the
        # recorder later clobbers the part-renames in the live playlist.
        sidecar = os.path.join(dir_name, f"{base_name}.sk_parts.json")
        await asyncio.to_thread(_write_split_sidecar, sidecar, base_name, parts)

        log.warning(
            "telegram.segment_split",
            key=key,
            parts=len(parts),
            original_mb=round(size / (1024 * 1024), 2),
            attempts=used_attempts,
        )

        total_size = 0
        key_dir = key.rsplit("/", 1)[0] if "/" in key else ""
        for p_path, (p_name, _) in zip(part_paths, parts, strict=True):
            part_key = f"{key_dir}/{p_name}" if key_dir else p_name
            p_size = await asyncio.to_thread(os.path.getsize, p_path)
            if p_size > max_object_bytes:
                raise RuntimeError(
                    f"cannot split {key} below the {max_object_bytes} byte Telegram"
                    f" limit: part {p_name} is still {p_size} bytes. Lower"
                    " HLS_SEGMENT_SECONDS or force a shorter keyframe interval."
                )
            res = await upload_single_fn(
                p_path, part_key, content_type, chat_id=chat_id, bot_token=bot_token
            )
            total_size += res.size_bytes
    finally:
        _cleanup_parts(part_paths)

    await mark_uploaded_fn(key, size, sha_orig)
    return UploadResult(key=key, size_bytes=total_size)

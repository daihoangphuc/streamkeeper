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

    seg_seconds = math.floor(duration * 18.0 * 1024 * 1024 / size)
    if seg_seconds < 1.0:
        seg_seconds = 1.0

    dir_name = os.path.dirname(path)
    base_name = os.path.basename(path)
    part_prefix = base_name.rsplit(".", 1)[0]
    split_template = os.path.join(dir_name, f"{part_prefix}_p%02d.ts")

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
        str(seg_seconds),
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

    part_pattern = os.path.join(dir_name, f"{part_prefix}_p*.ts")
    part_paths = sorted(glob.glob(part_pattern))
    if not part_paths:
        raise RuntimeError(
            f"ffmpeg split succeeded but no parts were found for pattern {part_pattern}"
        )

    try:
        parts: list[tuple[str, float]] = []
        for p_path in part_paths:
            p_name = os.path.basename(p_path)
            p_dur = await get_duration_fn(p_path)
            parts.append((p_name, p_dur))

        manifest_path = os.path.join(dir_name, "index.m3u8")
        await asyncio.to_thread(rewrite_manifest_fn, manifest_path, base_name, parts)

        log.warning(
            "telegram.segment_split",
            key=key,
            parts=len(parts),
            original_mb=size / (1024 * 1024),
        )

        total_size = 0
        key_dir = key.rsplit("/", 1)[0] if "/" in key else ""
        for p_name, _ in parts:
            part_key = f"{key_dir}/{p_name}" if key_dir else p_name
            p_path = os.path.join(dir_name, p_name)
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
        for p_path in part_paths:
            try:
                if os.path.exists(p_path):
                    os.remove(p_path)
            except OSError:
                pass

    await mark_uploaded_fn(key, size, sha_orig)
    return UploadResult(key=key, size_bytes=total_size)

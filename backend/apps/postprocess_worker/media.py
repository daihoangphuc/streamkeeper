"""Shared subprocess helpers for ffmpeg/ffprobe, with hard timeouts.

Tach khoi jobs.py: ca finalize, thumbnail va storage (telegram split) deu can
chay subprocess voi tran thoi gian tuyet doi. Khong co timeout thi MOT ffmpeg
treo se giu vinh vien nut thanh toan duy nhat cua hang doi postprocess
(postprocess_concurrency=1) ma khong ai phan biet duoc "dang cham" voi "da chet".
"""
from __future__ import annotations

import asyncio
import json

from packages.media_errors import SubprocessFailedError, SubprocessTimeoutError


async def kill_proc(proc: asyncio.subprocess.Process) -> None:
    """SIGKILL roi cho tien trinh tha hat -- khong de ffmpeg zombie treo slot."""
    if proc.returncode is not None:
        return
    try:
        proc.kill()
    except ProcessLookupError:
        return
    try:
        await proc.wait()
    except Exception:  # noqa: BLE001
        pass


async def run_capture(cmd: list[str], *, timeout: float | None = None) -> str:
    """Like ``run`` but return stderr text (ffmpeg prints stream info there)."""
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE
    )
    try:
        _, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.CancelledError:
        await kill_proc(proc)
        raise
    except asyncio.TimeoutError:
        await kill_proc(proc)
        raise SubprocessTimeoutError(f"{cmd[0]} timed out after {timeout:.0f}s") from None
    text = stderr.decode(errors="replace")
    if proc.returncode != 0:
        raise SubprocessFailedError(f"{cmd[0]} failed ({proc.returncode}): {text[:400]}")
    return text


async def run(cmd: list[str], *, timeout: float | None = None) -> None:
    """Chay lenh va doi ket qua, voi tran thoi gian tuyet doi."""
    await run_capture(cmd, timeout=timeout)


async def ffprobe(path: str, *, timeout: float | None = None) -> dict:
    cmd = [
        "ffprobe", "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", "-i", path,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.CancelledError:
        await kill_proc(proc)
        raise
    except asyncio.TimeoutError:
        await kill_proc(proc)
        raise SubprocessTimeoutError(f"ffprobe timed out after {timeout:.0f}s on {path}") from None
    if isinstance(proc.returncode, int) and proc.returncode != 0:
        err_text = stderr.decode(errors="replace") if stderr else ""
        raise SubprocessFailedError(
            f"ffprobe failed ({proc.returncode}) on {path}: {err_text[:400]}"
        )
    data = json.loads(out.decode() or "{}")
    fmt = data.get("format", {})
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), {})
    audio = next((s for s in streams if s.get("codec_type") == "audio"), {})
    width, height = video.get("width"), video.get("height")
    return {
        "duration": float(fmt.get("duration", 0) or 0),
        "resolution": f"{width}x{height}" if width and height else None,
        "video_codec": video.get("codec_name"),
        "audio_codec": audio.get("codec_name"),
    }

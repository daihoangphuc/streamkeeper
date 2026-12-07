"""Thumbnail rendering (WebP preferred, JPG fallback).

WebP nhe hon JPG ~25-35% cho cung mot muc do net. Chi doi tham so dau ra cua
ffmpeg, khong dung tai logic nghiep vu nao: neu encode that bai thi chi mat
thumbnail, video goc va toan bo luong upload khong bi anh huong.
"""
from __future__ import annotations

import os
import re

from apps.postprocess_worker.media import run, run_capture
from packages.core.logging import get_logger

log = get_logger("postprocess")

_THUMB_MIME = {"webp": "image/webp", "jpg": "image/jpeg"}
_THUMB_FILTER_ARGS = ["-vf", "scale=w='min(640,iw)':h=-2"]

# ffmpeg luôn in thông tin stream (duration / codec / WxH) ra stderr dù chỉ trích
# 1 frame. Ta tận dụng chính lần chạy đó thay vì gọi thêm một ffprobe subprocess.
# Ví dụ: "Duration: 00:00:42.10" / "Stream #0:0: Video: h264 (...), 1920x1080"
_STREAM_LINE_RE = re.compile(r"Stream #\d+:\d+")
_VIDEO_CODEC_RE = re.compile(r"Video:\s*([A-Za-z0-9_.-]+)")
_VIDEO_RES_RE = re.compile(r",\s*(\d{2,5})x(\d{2,5})")
_AUDIO_CODEC_RE = re.compile(r"Audio:\s*([A-Za-z0-9_.-]+)")
_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")


def source_probe_from_ffmpeg_log(log: str) -> dict:
    """Extract duration/resolution/codecs from ffmpeg's own stderr banner.

    Returns the same keys as ``media.ffprobe`` so callers can drop a redundant
    probe. Missing values are ``None``/0; the caller already tolerates that.
    """
    video_codec: str | None = None
    resolution: str | None = None
    audio_codec: str | None = None
    seconds = 0.0
    duration_found = False

    for line in log.splitlines():
        if not duration_found and (duration := _DURATION_RE.search(line)):
            h, m, s = duration.groups()
            seconds = int(h) * 3600 + int(m) * 60 + float(s)
            duration_found = True
        stream_match = _STREAM_LINE_RE.search(line)
        if not stream_match:
            continue
        rest = line[stream_match.end() :]
        if video_codec is None and (vm := _VIDEO_CODEC_RE.search(rest)):
            if rm := _VIDEO_RES_RE.search(rest, vm.end()):
                video_codec = vm.group(1)
                resolution = f"{rm.group(1)}x{rm.group(2)}"
        if audio_codec is None and (am := _AUDIO_CODEC_RE.search(rest)):
            audio_codec = am.group(1)

    return {
        "duration": seconds,
        "resolution": resolution,
        "video_codec": video_codec,
        "audio_codec": audio_codec,
    }


def thumb_encode_args(fmt: str, settings) -> list[str]:
    """ffmpeg output args for one still frame in ``fmt``.

    compression_level 4 (mac dinh libwebp la 6) la diem can bang do tren VPS
    1 core: nhanh hon dang ke ma dung luong gan nhu khong doi. Thumbnail chi
    tao 1 lan/ban ghi va postprocess_concurrency=1, nen tai CPU them la mot
    xung nhip ngan, khong phai tai lien tuc. Cap chieu rong 640px (khong phong
    to video nho hon) de danh sach khong phai tai frame 1080p/4K lam anh preview.
    """
    if fmt == "webp":
        return [
            "-frames:v", "1",
            *_THUMB_FILTER_ARGS,
            "-c:v", "libwebp",
            "-quality", str(settings.thumbnail_webp_quality),
            "-compression_level", str(settings.thumbnail_webp_compression_level),
            "-preset", "picture",
        ]
    return ["-frames:v", "1", *_THUMB_FILTER_ARGS, "-q:v", "4"]


async def make_thumbnail(
    sdir: str,
    base: str,
    source: str,
    settings,
    seek: float | None = None,
    *,
    with_metadata: bool = False,
):
    """Render one thumbnail; optionally return source metadata as a 5th value.

    With ``with_metadata=True`` the ffmpeg stderr banner is parsed for
    duration/resolution/codecs, so finalize can skip a separate ffprobe of the
    very same segment. Default 4-tuple return keeps all existing callers/tests
    unchanged. Falls back to JPG when the WebP encoder is unavailable.
    """
    order = [settings.thumbnail_format]
    if settings.thumbnail_format != "jpg":
        order.append("jpg")
    seek_args = ["-ss", str(seek)] if seek is not None else []
    timeout = float(getattr(settings, "ffmpeg_thumbnail_timeout_seconds", 120.0))
    runner = run_capture if with_metadata else run
    last_log = ""
    for fmt in order:
        path = os.path.join(sdir, f"thumb.{fmt}")
        try:
            output = await runner(
                [
                    "ffmpeg",
                    "-y",
                    "-threads",
                    "1",
                    "-skip_frame",
                    "nokey",
                    *seek_args,
                    "-i",
                    source,
                    *thumb_encode_args(fmt, settings),
                    path,
                ],
                timeout=timeout,
            )
            if output:
                last_log = output
        except Exception as exc:  # noqa: BLE001
            log.warning("thumbnail.failed", fmt=fmt, err=str(exc))
            continue
        if os.path.exists(path) and os.path.getsize(path) > 0:
            if fmt != settings.thumbnail_format:
                log.warning("thumbnail.fallback_used", fmt=fmt, wanted=settings.thumbnail_format)
            result = (path, f"{base}/thumb.{fmt}", _THUMB_MIME[fmt], True)
            return (*result, source_probe_from_ffmpeg_log(last_log)) if with_metadata else result
        log.warning("thumbnail.empty_output", fmt=fmt)
    # Khong tao duoc thumbnail nao: van tra ve key mac dinh nhung ok=False, ban
    # ghi se co thumbnail_key=None (UI da xu ly truong hop nay tu truoc).
    fmt = settings.thumbnail_format
    result = (
        os.path.join(sdir, f"thumb.{fmt}"),
        f"{base}/thumb.{fmt}",
        _THUMB_MIME[fmt],
        False,
    )
    if with_metadata:
        return (*result, source_probe_from_ffmpeg_log(last_log))
    return result

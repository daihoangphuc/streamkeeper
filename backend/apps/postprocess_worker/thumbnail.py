"""Thumbnail rendering (WebP preferred, JPG fallback).

WebP nhe hon JPG ~25-35% cho cung mot muc do net. Chi doi tham so dau ra cua
ffmpeg, khong dung tai logic nghiep vu nao: neu encode that bai thi chi mat
thumbnail, video goc va toan bo luong upload khong bi anh huong.
"""
from __future__ import annotations

import os

from apps.postprocess_worker.media import run
from packages.core.logging import get_logger

log = get_logger("postprocess")

_THUMB_MIME = {"webp": "image/webp", "jpg": "image/jpeg"}
_THUMB_FILTER_ARGS = ["-vf", "scale=w='min(640,iw)':h=-2"]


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
    sdir: str, base: str, source: str, settings, seek: float | None = None
) -> tuple[str, str, str, bool]:
    """Render one thumbnail and return ``(path, storage_key, content_type, ok)``.

    Falls back to JPG when the WebP encoder is unavailable or fails, so a build
    of ffmpeg without libwebp degrades to the old behaviour instead of shipping
    recordings with no thumbnail at all.
    """
    order = [settings.thumbnail_format]
    if settings.thumbnail_format != "jpg":
        order.append("jpg")
    seek_args = ["-ss", str(seek)] if seek is not None else []
    timeout = float(getattr(settings, "ffmpeg_thumbnail_timeout_seconds", 120.0))
    for fmt in order:
        path = os.path.join(sdir, f"thumb.{fmt}")
        try:
            await run(
                ["ffmpeg", "-y", *seek_args, "-i", source, *thumb_encode_args(fmt, settings), path],
                timeout=timeout,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("thumbnail.failed", fmt=fmt, err=str(exc))
            continue
        if os.path.exists(path) and os.path.getsize(path) > 0:
            if fmt != settings.thumbnail_format:
                log.warning("thumbnail.fallback_used", fmt=fmt, wanted=settings.thumbnail_format)
            return path, f"{base}/thumb.{fmt}", _THUMB_MIME[fmt], True
        log.warning("thumbnail.empty_output", fmt=fmt)
    # Khong tao duoc thumbnail nao: van tra ve key mac dinh nhung ok=False, ban
    # ghi se co thumbnail_key=None (UI da xu ly truong hop nay tu truoc).
    fmt = settings.thumbnail_format
    return (
        os.path.join(sdir, f"thumb.{fmt}"),
        f"{base}/thumb.{fmt}",
        _THUMB_MIME[fmt],
        False,
    )

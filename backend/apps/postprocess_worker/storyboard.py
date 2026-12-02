"""Sinh sprite sheet storyboard (scrubbing preview) luc finalize.

Thumbnail tinh chi cho biet video LOOK nhu the nao o 10% dau; sprite sheet cho
biet moi luc trong video dien ra dieu gi -- do la du lieu de thanh hover preview
tren timeline cua /recordings/{id} (phat qua /storyboard.vtt).

Chi chay khi HLS da upload xong toan bo: playlist trong storage la nguon duy
nhat con du segment (streaming upload da xoa phan lon khoi scratch tu luc ghi).
Backend Telegram duoc bo qua co chu dich: sinh sprite phai keo toan bo ban ghi
ve qua Bot API (giai han ~1 object/giay) chi vi ly do preview la khong can
thiet; VTT tu dong roi ve kieu 1-thumbnail-cu nen UI van hoat dong.
"""
from __future__ import annotations

import asyncio
import os
import re
import tempfile

import httpx

from apps.postprocess_worker.media import run
from packages.core.logging import get_logger
from packages.core.storyboard import (
    StoryboardLayout,
    storyboard_ffmpeg_args,
    storyboard_layout,
)

log = get_logger("postprocess")


def jpeg_dimensions(path: str) -> tuple[int, int] | None:
    """Read width/height from a JPEG SOFn marker without spawning ffprobe.

    ffmpeg writes a baseline JPEG sprite; its SOF marker is within the first
    few KB. Returning ``None`` means "could not parse" and is treated as an
    unknown size (never blocks an otherwise valid sprite).
    """
    try:
        with open(path, "rb") as fh:
            data = fh.read(65536)
    except OSError:
        return None
    if not data.startswith(b"\xff\xd8"):
        return None
    pos = 2
    while pos + 9 < len(data):
        if data[pos] != 0xFF:
            pos += 1
            continue
        marker = data[pos + 1]
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
            pos += 2
            continue
        if pos + 4 > len(data):
            return None
        length = int.from_bytes(data[pos + 2 : pos + 4], "big")
        if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
            height = int.from_bytes(data[pos + 5 : pos + 7], "big")
            width = int.from_bytes(data[pos + 7 : pos + 9], "big")
            return width, height
        if length < 2:
            return None
        pos += 2 + length
    return None

# `#EXT-X-MAP:URI="init.mp4"` (fMP4): URI nam trong attribute, khong phai dong
# rieng nen can rewrite rieng -- neu khong ffmpeg khong resolve duoc init
# segment doi voi playlist tam trong /tmp.
_MAP_URI_RE = re.compile(r'^(#EXT-X-MAP:[^"]*URI=")([^"]+)(".*)$')


def _strip_query(name: str) -> str:
    q = name.find("?")
    return name[:q] if q >= 0 else name


def _is_segment_uri(stripped: str) -> bool:
    """True for relative VOD segment lines (seg_00001.ts/.m4s/.mp4 with optional query)."""
    if not stripped or stripped.startswith("#"):
        return False
    base_part = _strip_query(stripped)
    return ":" not in base_part and base_part.endswith((".ts", ".m4s", ".mp4"))


def build_presigned_manifest(body: str, presigned: dict[str, str]) -> str:
    """Playlist VOD -> playlist voi moi dong segment la URL presigned tuyet doi.

    ffmpeg HLS demuxer resolve URI tuong doi theo URL manifest goc, ma presigned
    S3 URL chi thanh cong dung mot lan cho dung key do -> phai thay tan noi tung
    dong ngay tu dau. Cac dong the #EXT* giu nguyen, ngoai tru #EXT-X-MAP:URI
    duoc rewrite trong attribute.
    """
    out: list[str] = []
    for line in body.splitlines():
        stripped = line.strip()
        m = _MAP_URI_RE.match(stripped)
        if m:
            raw_uri = _strip_query(m.group(2))
            if raw_uri in presigned:
                out.append(f"{m.group(1)}{presigned[raw_uri]}{m.group(3)}")
            else:
                out.append(line)
        elif _is_segment_uri(stripped) and (seg_key := _strip_query(stripped)) in presigned:
            out.append(presigned[seg_key])
        else:
            out.append(line)
    return "\n".join(out) + "\n"


def _resolve_layout(duration_seconds: float | None, settings) -> StoryboardLayout | None:
    return storyboard_layout(
        float(duration_seconds or 0),
        max_tiles=int(getattr(settings, "storyboard_max_tiles", 250)),
        min_duration_seconds=float(getattr(settings, "storyboard_min_duration_seconds", 30.0)),
    )


def _write_presigned_playlist(manifest_body: str, presigned: dict[str, str]) -> str:
    fd, path = tempfile.mkstemp(prefix="sk-storyboard-", suffix=".m3u8")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(build_presigned_manifest(manifest_body, presigned))
    return path


def _fetch_manifest_text(url: str) -> str:
    # Ham sync rieng de chay trong to_thread: httpx.get co `params` la
    # keyword-only nen KHONG duoc truyen timeout theo vi tri (TypeError).
    resp = httpx.get(url, timeout=30.0)
    resp.raise_for_status()
    return resp.text


async def _presigned_playlist_for_object_storage(storage, base: str, video_key: str) -> str:
    """S3 khong co duong dan dia phuong: tai playlist qua presigned URL roi viet
    ban tam ma moi segment da tro thanh URL tuyet doi da ky."""
    manifest_url = await storage.presign_download(video_key)
    body = await asyncio.to_thread(_fetch_manifest_text, manifest_url)
    names: list[str] = []
    for ln in body.splitlines():
        stripped = ln.strip()
        mm = _MAP_URI_RE.match(stripped)
        if mm:
            names.append(_strip_query(mm.group(2)))
        elif _is_segment_uri(stripped):
            names.append(_strip_query(stripped))
    # Loai trung + loai URL tuyet doi (da co scheme http... khong can presign).
    seen: set[str] = set()
    uniq = [n for n in names if not (n in seen or seen.add(n)) and "://" not in n]  # type: ignore[func-returns-value]
    presigned = {name: await storage.presign_download(f"{base}/{name}") for name in uniq}
    return await asyncio.to_thread(_write_presigned_playlist, body, presigned)


async def make_storyboard(
    storage, base: str, video_key: str, duration_seconds: float | None, settings
) -> tuple[str, str, bool]:
    """Render sprite sheet cho ban ghi HLS `video_key`.

    Tra ve ``(local_path, storage_key, ok)``. Khi ok=True caller SO HUU
    local_path (thu muc temp) va phai xoa sau khi upload; khi ok=False khong co
    gi de lai o phia sau -- ban ghi khong bi anh huong: storyboard.vtt tu roi
    ve kieu thumbnail tinh cu, player van hover duoc.
    """
    key = f"{base}/storyboard.jpg"
    layout = (
        _resolve_layout(duration_seconds, settings)
        if getattr(settings, "storyboard_enabled", True)
        else None
    )
    if layout is None:
        return "", key, False

    backend = (getattr(settings, "storage_backend", "local") or "local").strip().lower()
    temp_playlist: str | None = None
    out_path = ""
    ok = False
    try:
        # `is True` that chuan: AsyncMock() trong test tra ve Mock truthy cho
        # moi attribute, phai loai truong hop do de khong coi mock storage nhu
        # local disk (resolve() tra ve coroutine khong bao gio duoc await).
        playlist = ""
        if getattr(storage, "supports_local_path", False) is True and hasattr(storage, "resolve"):
            raw_playlist = storage.resolve(video_key)
            # Ho tro ca storage co resolve() bat dong bo (tra ve awaitable).
            if not isinstance(raw_playlist, str):
                maybe = await raw_playlist  # type: ignore[no-redef]
                playlist = str(maybe) if maybe is not None else ""
            else:
                playlist = raw_playlist
        elif backend == "telegram":
            base_url = (getattr(settings, "storyboard_media_base_url", "") or "").rstrip("/")
            if not base_url:
                log.info("storyboard.skipped_telegram", key=video_key)
            else:
                # Prefix grant (p=1, TTL 6h) va route /media tu rewrite moi dong
                # segment trong manifest -> ffmpeg doc duoc ca ban ghi chi voi mot
                # URL; chi chay qua mang noi bo cua compose.
                signed = await storage.presign_prefix(video_key)
                playlist = f"{base_url}{signed}"
        else:
            temp_playlist = await _presigned_playlist_for_object_storage(
                storage, base, video_key
            )
            playlist = temp_playlist

        if playlist:
            fd, out_path = tempfile.mkstemp(prefix="sk-storyboard-", suffix=".jpg")
            os.close(fd)
            timeout = float(getattr(settings, "ffmpeg_storyboard_timeout_seconds", 600.0))
            await run(storyboard_ffmpeg_args(playlist, out_path, layout), timeout=timeout)
            if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
                log.warning("storyboard.empty_output", key=key)
            else:
                # Keep the dimension guard: missing keyframes / fps rounding can produce a
                # sheet smaller than the layout, which misaligns every background-position.
                # Read the JPEG SOF marker directly (no ffprobe subprocess on 1 CPU).
                actual = await asyncio.to_thread(jpeg_dimensions, out_path)
                if actual is not None and actual != (layout.sheet_width, layout.sheet_height):
                    log.warning(
                        "storyboard.dim_mismatch",
                        key=key,
                        got=f"{actual[0]}x{actual[1]}",
                        want=f"{layout.sheet_width}x{layout.sheet_height}",
                    )
                else:
                    ok = True
    except Exception as exc:  # noqa: BLE001
        # Sprite la tinh nang phu: khong bao gio duoc lam hong finalize.
        log.warning("storyboard.failed", key=key, err=str(exc))
    finally:
        for path in (temp_playlist, out_path if not ok else ""):
            if not path:
                continue
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass
    return (out_path, key, True) if ok else ("", key, False)

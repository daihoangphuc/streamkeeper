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

from apps.postprocess_worker.media import ffprobe, run
from packages.core.logging import get_logger
from packages.core.storyboard import (
    StoryboardLayout,
    storyboard_ffmpeg_args,
    storyboard_layout,
)

log = get_logger("postprocess")

# Dong URI tuong doi trong playlist VOD (seg_00001.ts, seg_00001.m4s kem query
# presigned); khong match dong #EXT* va cung khong match URL tuyet doi
# (da co dau `:` protocol).
_SEG_URI_RE = re.compile(r"^(?!#)[^:]*\.(ts|m4s|mp4)(\?.*)?$")
# `#EXT-X-MAP:URI="init.mp4"` (fMP4): URI nam trong attribute, khong phai dong
# rieng nen can rewrite rieng -- neu khong ffmpeg khong resolve duoc init
# segment doi voi playlist tam trong /tmp.
_MAP_URI_RE = re.compile(r'^(#EXT-X-MAP:[^"]*URI=")([^"]+)(".*)$')


def _strip_query(name: str) -> str:
    q = name.find("?")
    return name[:q] if q >= 0 else name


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
        elif _SEG_URI_RE.match(stripped) and _strip_query(stripped) in presigned:
            out.append(presigned[_strip_query(stripped)])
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
        elif _SEG_URI_RE.match(stripped):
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
    if not getattr(settings, "storyboard_enabled", True):
        return "", key, False
    layout = _resolve_layout(duration_seconds, settings)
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
        if getattr(storage, "supports_local_path", False) is True and hasattr(storage, "resolve"):
            playlist = storage.resolve(video_key)
            # Ho tro ca storage co resolve() bat dong bo (tra ve awaitable).
            if not isinstance(playlist, str):
                try:
                    maybe = await playlist  # type: ignore[no-redef]
                    playlist = str(maybe) if maybe is not None else ""
                except Exception:
                    return "", key, False
            if not playlist or not isinstance(playlist, str):
                return "", key, False
        elif backend == "telegram":
            base_url = (getattr(settings, "storyboard_media_base_url", "") or "").rstrip("/")
            if not base_url:
                log.info("storyboard.skipped_telegram", key=video_key)
                return "", key, False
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
        fd, out_path = tempfile.mkstemp(prefix="sk-storyboard-", suffix=".jpg")
        os.close(fd)
        timeout = float(getattr(settings, "ffmpeg_storyboard_timeout_seconds", 600.0))
        await run(storyboard_ffmpeg_args(playlist, out_path, layout), timeout=timeout)
        if not os.path.exists(out_path) or os.path.getsize(out_path) == 0:
            log.warning("storyboard.empty_output", key=key)
            return "", key, False
        # VTT quang ba sheet_width/height tu layout, FE tin de tinh
        # background-size: neu ffmpeg thuc te ra anh nho hon (thieu keyframe,
        # fps lam tron thieu frame) thi moi background-position sau diem hut
        # deu sai. Do ffprobe, lech -> bo sprite, roi ve thumbnail tinh.
        try:
            probe = await ffprobe(out_path, timeout=30.0)
            res = probe.get("resolution") or ""
            if "x" in res:
                w_str, h_str = res.split("x", 1)
                if int(w_str) != layout.sheet_width or int(h_str) != layout.sheet_height:
                    log.warning(
                        "storyboard.dim_mismatch",
                        key=key,
                        got=res,
                        want=f"{layout.sheet_width}x{layout.sheet_height}",
                    )
                    return "", key, False
        except Exception:
            # ffprobe khong doc duoc anh? Khong chan: giu sprite vi file ton
            # tai va khac 0 byte; crop sai trong truong hop hiem hon mat preview.
            pass
        ok = True
        return out_path, key, True
    except Exception as exc:  # noqa: BLE001
        # Sprite la tinh nang phu: khong bao gio duoc lam hong finalize.
        log.warning("storyboard.failed", key=key, err=str(exc))
        return "", key, False
    finally:
        for path in (temp_playlist, out_path if not ok else ""):
            if not path:
                continue
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass

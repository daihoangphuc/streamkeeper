"""FFmpeg supervision helpers. Commands are always built as argument lists --
never shell=True and never string-interpolated (spec section 12).
"""
from __future__ import annotations

import asyncio
import os
import shutil
from urllib.parse import urlsplit

from packages.adapters.base import StreamRendition
from packages.core.logging import get_logger

log = get_logger("recorder.supervisor")

_QUALITY_ORDER = {"source": 0, "fhd": 1, "hd": 2, "sd": 3, "audio_only": 4}


# FLV is a single continuous stream; HLS needs per-segment .ts fetches that
# TikTok's CDN gates aggressively (segments return "End of file" from datacenter
# IPs even when the .m3u8 manifest loads fine). Prefer FLV at equal quality.
_PROTOCOL_ORDER = {"flv": 0, "hls": 1}


def _protocol_rank(r: StreamRendition) -> int:
    return _PROTOCOL_ORDER.get(getattr(r, "protocol", "") or "", 99)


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
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            data = fh.read().strip()
    except OSError:
        return None
    return data[-limit:] if data else None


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


async def verify_stream_flowing(
    url: str, headers: dict[str, str] | None = None, timeout: float = 12.0,
    proxy: str | None = None,
) -> bool:
    """Quick ffprobe head-check that bytes are actually flowing before we commit
    to a recording -- avoids saving 0-byte / blank files (spec section 6.4).
    """
    cmd = [
        "ffprobe", "-v", "error",
        *_ffmpeg_header_args(headers),
        "-rw_timeout", "8000000",  # 8s I/O timeout (us) -> fail fast if the CDN stalls
        "-select_streams", "v",
        "-show_entries", "stream=codec_type",
        "-of", "csv=p=0",
        url,
    ]
    host = urlsplit(url).netloc or "?"
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=_proxy_env(proxy),
        )
        out, err = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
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
    proxy: str | None = None,
) -> asyncio.subprocess.Process:
    """Spawn the recording process. .mkv tolerates a killed process without the
    file-corruption risk .mp4 has; -reconnect* absorbs transient network drops.
    """
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        *_ffmpeg_header_args(headers),
        "-rw_timeout", "20000000",  # 20s I/O timeout (us): bail on a dead CDN read
        "-reconnect", "1", "-reconnect_streamed", "1",
        "-reconnect_delay_max", "10", "-reconnect_at_eof", "1",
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
    err = open(f"{out_path}.log", "wb")  # noqa: SIM115 -- fd handed to the child
    try:
        return await asyncio.create_subprocess_exec(
            *cmd, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=err,
            env=_proxy_env(proxy),
        )
    finally:
        err.close()


async def terminate(proc, timeout: float = 10.0) -> None:
    """Stop a running ffmpeg process on demand (manual "stop recording now").

    SIGTERM lets ffmpeg flush the Matroska trailer so the partial .mkv stays
    playable/concat-able; if it does not exit within ``timeout`` we hard-kill it.
    Safe to call if the process already exited.
    """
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

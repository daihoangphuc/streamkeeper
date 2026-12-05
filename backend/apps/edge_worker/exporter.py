"""Distributed FFmpeg MP4 export runner for Edge Worker."""
from __future__ import annotations

import asyncio
import contextlib
import os
import re
import shutil
import time
from typing import Any
from urllib.parse import urlparse

import httpx

from apps.edge_worker.config import SCRATCH_DIR, log

_SAFE_JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _should_attach_node_auth(playlist_url: str, master_url: str) -> bool:
    """Only attach x-node-auth when playlist_url targets the trusted master origin."""
    try:
        p_play = urlparse(playlist_url)
        p_master = urlparse(master_url)
    except ValueError:
        return False
    if p_play.scheme.lower() not in ("http", "https"):
        return False
    return (
        p_play.scheme.lower() == p_master.scheme.lower()
        and p_play.netloc.lower() == p_master.netloc.lower()
        and bool(p_master.netloc)
    )

_EXPORT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
)


async def _terminate_proc(proc: asyncio.subprocess.Process | None) -> None:
    if proc is None or proc.returncode is not None:
        return
    try:
        proc.terminate()
        await asyncio.wait_for(proc.wait(), timeout=5.0)
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except ProcessLookupError:
            return
        with contextlib.suppress(Exception):
            await proc.wait()


async def _run_ffmpeg_remux(
    cmd: list[str],
    client: httpx.AsyncClient,
    job_id: str,
    log_path: str,
) -> int | None:
    """Run FFmpeg remux with stderr redirected to file (avoids 64KB PIPE deadlock)."""
    proc: asyncio.subprocess.Process | None = None
    last_report = 0.0
    log_fh = await asyncio.to_thread(open, log_path, "ab")
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=log_fh,
        )
        assert proc.stdout is not None
        while True:
            line_bytes = await proc.stdout.readline()
            if not line_bytes:
                break
            line = line_bytes.decode("utf-8", "replace").strip()
            if not line.startswith("out_time_ms="):
                continue
            val = line.split("=", 1)[1].strip()
            if val == "N/A":
                continue
            try:
                secs = float(val) / 1_000_000.0
                now_m = time.monotonic()
                if now_m - last_report >= 1.5:
                    last_report = now_m
                    await client.post(
                        "/api/v1/nodes/report-export-progress",
                        json={
                            "job_id": job_id,
                            "out_time_seconds": secs,
                            "phase": "remuxing",
                        },
                    )
            except (ValueError, httpx.HTTPError) as exc:
                log.debug("edge.export_progress_report_failed", job_id=job_id, error=str(exc))
            except Exception as exc:  # noqa: BLE001
                log.warning("edge.export_progress_unexpected_error", job_id=job_id, error=str(exc))
        await proc.wait()
        return proc.returncode
    finally:
        await _terminate_proc(proc)
        with contextlib.suppress(OSError):
            await asyncio.to_thread(log_fh.close)


async def run_export_job(node: Any, job_data: dict[str, Any]) -> None:
    """Execute distributed MP4 remuxing on an edge worker node."""
    job_id = str(job_data.get("job_id") or "").strip()
    if not _SAFE_JOB_ID_RE.fullmatch(job_id):
        log.warning("rejected_invalid_export_job_id", job_id=job_id[:64])
        raise ValueError("Invalid export job_id")
    playlist_path = str(job_data.get("playlist_url") or "").strip()
    if playlist_path.startswith("/media/"):
        playlist_path = f"/api/v1{playlist_path}"
    if playlist_path.startswith("/"):
        playlist_url = f"{node.master_url}{playlist_path}"
    else:
        playlist_url = playlist_path

    client = node._get_client()
    log.info("starting_distributed_export_job", job_id=job_id, playlist_url=playlist_url)

    edir = os.path.join(SCRATCH_DIR, f"export-{job_id}")
    await asyncio.to_thread(os.makedirs, edir, exist_ok=True)
    out_mp4 = os.path.join(edir, f"recording-{job_id}.mp4")
    log_path = os.path.join(edir, "ffmpeg_export.log")

    try:
        await client.post(
            "/api/v1/nodes/report-export-progress",
            json={"job_id": job_id, "percent": 5.0, "phase": "remuxing"},
        )

        headers_str = (
            f"x-node-auth: {node.token}\r\n"
            if node.token and _should_attach_node_auth(playlist_url, str(getattr(node, "master_url", "") or ""))
            else ""
        )
        base_cmd = [
            "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "warning",
            "-progress", "pipe:1", "-nostats",
            "-allowed_extensions", "ts,m3u8",
            "-protocol_whitelist", "http,https,tcp,tls,crypto",
            "-user_agent", _EXPORT_UA,
        ]
        if headers_str:
            base_cmd.extend(["-headers", headers_str])

        copy_cmd = [
            *base_cmd,
            "-i", playlist_url,
            "-c:v", "copy",
            "-c:a", "copy", "-bsf:a", "aac_adtstoasc",
            "-movflags", "+faststart",
            "-threads", "0",
            "-max_muxing_queue_size", "4096",
            "-f", "mp4",
            out_mp4,
        ]
        rc = await _run_ffmpeg_remux(copy_cmd, client, job_id, log_path)

        if rc != 0 or not await asyncio.to_thread(os.path.exists, out_mp4):
            fallback_cmd = [
                *base_cmd,
                "-i", playlist_url,
                "-c:v", "copy",
                "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart",
                "-threads", "0",
                "-f", "mp4",
                out_mp4,
            ]
            rc = await _run_ffmpeg_remux(fallback_cmd, client, job_id, log_path)

        if rc != 0 or not await asyncio.to_thread(os.path.exists, out_mp4):
            raise RuntimeError(f"FFmpeg export exited with code {rc}")

        file_size = await asyncio.to_thread(os.path.getsize, out_mp4)
        await client.post(
            "/api/v1/nodes/report-export-progress",
            json={"job_id": job_id, "percent": 95.0, "phase": "uploading"},
        )

        log.info("uploading_exported_mp4_to_master", job_id=job_id, size_bytes=file_size)
        fh = await asyncio.to_thread(open, out_mp4, "rb")
        try:
            res = await client.post(
                "/api/v1/nodes/upload-export-file",
                data={"job_id": job_id},
                files={"file": (f"{job_id}.mp4", fh, "video/mp4")},
                timeout=600.0,
            )
        finally:
            await asyncio.to_thread(fh.close)
        if res.status_code != 200:
            raise RuntimeError(f"Master rejected uploaded export: {res.text}")

        log.info("distributed_export_job_completed", job_id=job_id)

    except Exception as exc:  # noqa: BLE001
        log.error("distributed_export_job_failed", job_id=job_id, error=str(exc))
        with contextlib.suppress(Exception):
            await client.post(
                "/api/v1/nodes/fail-export-job",
                json={"job_id": job_id, "error": str(exc)},
            )
    finally:
        await asyncio.to_thread(shutil.rmtree, edir, True)

"""Measure the real recorder ffmpeg path against a local HLS source.

Usage:
  PERF_PYTHONPATH=<backend> PERF_OUT=<json> python scripts/perf_recorder_ffmpeg.py
"""
from __future__ import annotations

import asyncio
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, os.environ["PERF_PYTHONPATH"])
os.environ.setdefault("ENV", "development")
os.environ.setdefault("SECRET_KEY", "perf-ffmpeg-only-key")

import psutil  # noqa: E402

from apps.recorder_worker import supervisor  # noqa: E402

TMP = Path(tempfile.mkdtemp(prefix="sk-ffmpeg-bench-"))
SOURCE = TMP / "src"
OUT = TMP / "out"
SOURCE.mkdir()
OUT.mkdir()
DURATION = int(os.environ.get("PERF_FFMPEG_SECONDS", "120"))
PORT = 8902


def run(cmd: list[str]) -> str:
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed: {proc.stderr[-800:]}")
    return proc.stdout


def make_source() -> None:
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=size=320x180:rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100",
        "-t", str(DURATION), "-c:v", "libx264", "-preset", "ultrafast",
        "-c:a", "aac", "-b:a", "32k", "-pix_fmt", "yuv420p",
        str(SOURCE / "live.mp4"),
    ])
    run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(SOURCE / "live.mp4"), "-c", "copy", "-f", "hls",
        "-hls_time", "2", "-hls_list_size", "0",
        str(SOURCE / "index.m3u8"),
    ])


async def main() -> None:
    make_source()
    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *_args):
            pass

    handler = partial(QuietHandler, directory=str(SOURCE))
    server = ThreadingHTTPServer(("127.0.0.1", PORT), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    # Exact production arg set from supervisor.start_ffmpeg_hls, plus `-re`
    # so the local source is consumed in realtime (a CDN delivers at ~live pace).
    err_path = OUT / "ffmpeg.log"
    cmd = [
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "warning",
        *supervisor._input_stream_args("hls"),
        "-re", "-i", f"http://127.0.0.1:{PORT}/index.m3u8",
        "-c", "copy", *supervisor._video_bsf_args("hls"),
        "-f", "hls", "-hls_time", "2", "-hls_list_size", "0",
        "-hls_segment_type", "mpegts",
        "-hls_flags", "append_list+omit_endlist+independent_segments+temp_file",
        "-hls_start_number_source", "generic", "-start_number", "0",
        "-hls_segment_filename", str(OUT / "seg_%05d.ts"),
        str(OUT / "index.m3u8"),
    ]
    with open(err_path, "wb") as err:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL, stderr=err,
        )
    assert proc.pid
    p = psutil.Process(proc.pid)
    samples = []
    t0 = time.monotonic()
    while proc.returncode is None:
        try:
            cpu = p.cpu_percent(interval=0.5)
            samples.append({"cpu": cpu, "rss_mb": p.memory_info().rss / 1024 / 1024})
        except psutil.NoSuchProcess:
            break
        if time.monotonic() - t0 > DURATION + 20:
            await supervisor.terminate(proc)
            break
    await proc.wait()
    server.shutdown()

    segments = sorted(OUT.glob("seg_*.ts"))
    stderr = (OUT / "ffmpeg.log").read_bytes().decode("utf-8", "replace")
    report = {
        "source_seconds": DURATION,
        "elapsed_s": round(time.monotonic() - t0, 1),
        "segments": len(segments),
        "bytes": sum(s.stat().st_size for s in segments),
        "ffmpeg_cpu_percent_median": round(statistics.median(s["cpu"] for s in samples), 2) if samples else None,
        "ffmpeg_cpu_percent_max": round(max(s["cpu"] for s in samples), 2) if samples else None,
        "ffmpeg_rss_mb_median": round(statistics.median(s["rss_mb"] for s in samples), 1) if samples else None,
        "stderr_has_reencode_marker": any(x in stderr.lower() for x in ("encoding", "libx264", "rawvideo")),
        "stderr_tail": stderr[-300:],
    }
    print(json.dumps(report, indent=2))
    Path(os.environ["PERF_OUT"]).write_text(json.dumps(report, indent=2), encoding="utf-8")


asyncio.run(main())

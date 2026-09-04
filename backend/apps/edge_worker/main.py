"""Distributed Edge Worker Daemon for StreamKeeper.

Runs standalone on any remote VPS node, registers with the Master API,
claims pending recording jobs for its region/capacity, supervises FFmpeg,
and reports realtime heartbeat telemetry & progress.
"""
from __future__ import annotations

import asyncio
import os
import platform
import shutil
import signal
import socket
import sys
import time
import uuid
from typing import Any

import httpx

try:
    import psutil
except ImportError:
    psutil = None

from packages.core.logging import configure_logging, get_logger

configure_logging()
log = get_logger("edge_worker")

# Configuration from Environment Variables
MASTER_API_URL = os.environ.get("MASTER_API_URL", "http://localhost:9000").rstrip("/")
WORKER_AUTH_TOKEN = os.environ.get("WORKER_AUTH_TOKEN", "").strip()
NODE_NAME = os.environ.get("NODE_NAME") or f"edge-{socket.gethostname()}-{uuid.uuid4().hex[:6]}"
NODE_REGION = os.environ.get("NODE_REGION", "default")
MAX_CONCURRENT_SLOTS = int(os.environ.get("MAX_CONCURRENT_SLOTS", "5"))
SCRATCH_DIR = os.environ.get("SCRATCH_DIR", "/tmp/streamkeeper-edge")
HEARTBEAT_INTERVAL = int(os.environ.get("HEARTBEAT_INTERVAL", "10"))
CLAIM_POLL_INTERVAL = float(os.environ.get("CLAIM_POLL_INTERVAL", "1.5"))


class EdgeWorkerNode:
    def __init__(self) -> None:
        self.node_name = NODE_NAME
        self.region = NODE_REGION
        self.max_slots = MAX_CONCURRENT_SLOTS
        self.master_url = MASTER_API_URL
        self.token = WORKER_AUTH_TOKEN
        self.active_jobs: dict[str, asyncio.Task] = {}
        self.is_running = True
        self._client: httpx.AsyncClient | None = None

        os.makedirs(SCRATCH_DIR, exist_ok=True)

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            headers = {"User-Agent": f"StreamKeeper-EdgeWorker/{self.node_name}"}
            if self.token:
                headers["x-node-auth"] = self.token
            self._client = httpx.AsyncClient(
                base_url=self.master_url,
                headers=headers,
                timeout=20.0,
            )
        return self._client

    def get_system_telemetry(self) -> dict[str, float]:
        cpu = 0.0
        mem = 0.0
        disk_free = 10.0
        
        # 1. Try psutil if available
        if psutil:
            try:
                cpu = psutil.cpu_percent(interval=None)
                mem = psutil.virtual_memory().percent
                disk = psutil.disk_usage(SCRATCH_DIR)
                disk_free = disk.free / (1024 * 1024 * 1024)  # GB
                return {"cpu": round(cpu, 1), "mem": round(mem, 1), "disk_free": round(disk_free, 1)}
            except Exception:
                pass
                
        # 2. Pure Python Linux fallback (works in any Docker container without extra dependencies)
        try:
            # Memory from /proc/meminfo
            if os.path.exists("/proc/meminfo"):
                with open("/proc/meminfo", "r") as f:
                    mem_data = {}
                    for line in f:
                        parts = line.split(":")
                        if len(parts) == 2:
                            mem_data[parts[0].strip()] = int(parts[1].split()[0])
                    total = mem_data.get("MemTotal", 1)
                    avail = mem_data.get("MemAvailable", total)
                    mem = max(0.1, round((1.0 - (avail / total)) * 100.0, 1))
        except Exception:
            pass

        try:
            # CPU from load average
            if hasattr(os, "getloadavg"):
                load1, _, _ = os.getloadavg()
                cpu_count = os.cpu_count() or 1
                cpu = round(min(100.0, (load1 / cpu_count) * 100.0), 1)
        except Exception:
            pass

        try:
            # Disk from shutil
            import shutil
            usage = shutil.disk_usage(SCRATCH_DIR)
            disk_free = round(usage.free / (1024 * 1024 * 1024), 1)
        except Exception:
            pass

        return {"cpu": round(cpu, 1), "mem": round(mem, 1), "disk_free": round(disk_free, 1)}

    async def register(self) -> bool:
        """Registers node with Master Control Plane."""
        client = self._get_client()
        payload = {
            "node_name": self.node_name,
            "hostname": socket.gethostname(),
            "region": self.region,
            "max_slots": self.max_slots,
            "version": "1.0.0",
            "auth_token": self.token,
        }
        try:
            res = await client.post("/api/v1/nodes/register", json=payload)
            if res.status_code == 200:
                log.info("edge_node_registered_success", node_name=self.node_name, master=self.master_url)
                return True
            if res.status_code == 401:
                log.error(
                    "edge_node_auth_unauthorized",
                    node_name=self.node_name,
                    hint="WORKER_AUTH_TOKEN does not match EDGE_NODE_AUTH_SECRET or a valid User API Key on Master",
                )
            else:
                log.error("edge_node_register_failed", status_code=res.status_code, body=res.text)
            return False
        except Exception as exc:
            log.error("edge_node_register_connection_error", error=str(exc))
            return False

    async def heartbeat_loop(self) -> None:
        """Continuously reports CPU, RAM, Disk and active session IDs."""
        client = self._get_client()
        while self.is_running:
            try:
                telemetry = self.get_system_telemetry()
                payload = {
                    "node_name": self.node_name,
                    "cpu_usage_pct": telemetry["cpu"],
                    "memory_usage_pct": telemetry["mem"],
                    "disk_free_gb": telemetry["disk_free"],
                    "active_slots": len(self.active_jobs),
                    "active_session_ids": list(self.active_jobs.keys()),
                }
                res = await client.post("/api/v1/nodes/heartbeat", json=payload)
                if res.status_code == 200:
                    hb_data = res.json()
                    new_slots = hb_data.get("max_slots")
                    if isinstance(new_slots, int) and new_slots > 0 and self.max_slots != new_slots:
                        log.info("sync_max_slots_from_master", old_slots=self.max_slots, new_slots=new_slots)
                        self.max_slots = new_slots
            except Exception as exc:
                log.warning("heartbeat_failed", error=str(exc))
            await asyncio.sleep(HEARTBEAT_INTERVAL)

    async def claim_and_run_loop(self) -> None:
        """Periodically polls master API to claim pending recording sessions and export jobs."""
        client = self._get_client()
        while self.is_running:
            available_slots = self.max_slots - len(self.active_jobs)
            if available_slots > 0:
                # 1. First priority: check for distributed export jobs (fast remuxing)
                try:
                    exp_res = await client.post(
                        "/api/v1/nodes/claim-export-job",
                        json={"node_name": self.node_name},
                    )
                    if exp_res.status_code == 200:
                        exp_data = exp_res.json()
                        if exp_data.get("has_job") and "job" in exp_data:
                            job_info = exp_data["job"]
                            export_id = f"export-{job_info['job_id']}"
                            log.info("claimed_export_job", job_id=job_info["job_id"])
                            task = asyncio.create_task(self.run_export_job(job_info))
                            self.active_jobs[export_id] = task
                            task.add_done_callback(lambda t, eid=export_id: self.active_jobs.pop(eid, None))
                            continue
                except Exception as exc:
                    log.debug("claim_export_poll_error", error=str(exc))

                # 2. Second priority: check for pending live recording jobs
                try:
                    res = await client.post(
                        "/api/v1/nodes/claim-job",
                        json={
                            "node_name": self.node_name,
                            "region": self.region,
                            "available_slots": available_slots,
                        },
                    )
                    if res.status_code == 200:
                        data = res.json()
                        if data.get("has_job") and "session" in data:
                            sess = data["session"]
                            session_id = sess["id"]
                            log.info("claimed_job", session_id=session_id, username=sess.get("external_username"))
                            task = asyncio.create_task(self.run_recording_job(sess))
                            self.active_jobs[session_id] = task
                            task.add_done_callback(lambda t, sid=session_id: self.active_jobs.pop(sid, None))
                except Exception as exc:
                    log.warning("claim_job_poll_error", error=str(exc))
            await asyncio.sleep(CLAIM_POLL_INTERVAL)

    async def run_export_job(self, job_data: dict[str, Any]) -> None:
        """Executes distributed MP4 remuxing on the edge worker node."""
        job_id = job_data["job_id"]
        playlist_path = job_data["playlist_url"]
        if playlist_path.startswith("/media/"):
            playlist_path = f"/api/v1{playlist_path}"
        if playlist_path.startswith("/"):
            playlist_url = f"{self.master_url}{playlist_path}"
        else:
            playlist_url = playlist_path

        client = self._get_client()
        log.info("starting_distributed_export_job", job_id=job_id, playlist_url=playlist_url)

        edir = os.path.join(SCRATCH_DIR, f"export-{job_id}")
        os.makedirs(edir, exist_ok=True)
        out_mp4 = os.path.join(edir, f"recording-{job_id}.mp4")

        try:
            # 1. Report initial progress
            await client.post(
                "/api/v1/nodes/report-export-progress",
                json={"job_id": job_id, "percent": 5.0, "phase": "remuxing"},
            )

            # 2. Run FFmpeg remux directly from playlist
            headers_str = f"x-node-auth: {self.token}\r\n" if self.token else ""
            ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"

            cmd = [
                "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "warning",
                "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
                "-user_agent", ua,
            ]
            if headers_str:
                cmd.extend(["-headers", headers_str])
            cmd.extend([
                "-i", playlist_url,
                "-c:v", "copy",
                "-c:a", "copy", "-bsf:a", "aac_adtstoasc",
                "-movflags", "+faststart",
                "-threads", "0",
                "-max_muxing_queue_size", "4096",
                "-f", "mp4",
                out_mp4,
            ])
            proc = await asyncio.create_subprocess_exec(*cmd)
            await proc.wait()

            if proc.returncode != 0 or not os.path.exists(out_mp4):
                # Fallback: re-encode audio if copy failed
                cmd_fallback = [
                    "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "warning",
                    "-protocol_whitelist", "file,http,https,tcp,tls,crypto",
                    "-user_agent", ua,
                ]
                if headers_str:
                    cmd_fallback.extend(["-headers", headers_str])
                cmd_fallback.extend([
                    "-i", playlist_url,
                    "-c:v", "copy",
                    "-c:a", "aac", "-b:a", "128k",
                    "-movflags", "+faststart",
                    "-threads", "0",
                    "-f", "mp4",
                    out_mp4,
                ])
                proc = await asyncio.create_subprocess_exec(*cmd_fallback)
                await proc.wait()

            if proc.returncode != 0 or not os.path.exists(out_mp4):
                raise RuntimeError(f"FFmpeg export exited with code {proc.returncode}")

            file_size = os.path.getsize(out_mp4)

            # 3. Report near-done
            await client.post(
                "/api/v1/nodes/report-export-progress",
                json={"job_id": job_id, "percent": 95.0, "phase": "uploading"},
            )

            # 4. Upload finished MP4 back to Master
            log.info("uploading_exported_mp4_to_master", job_id=job_id, size_bytes=file_size)
            with open(out_mp4, "rb") as fh:
                res = await client.post(
                    "/api/v1/nodes/upload-export-file",
                    data={"job_id": job_id},
                    files={"file": (f"{job_id}.mp4", fh, "video/mp4")},
                    timeout=600.0,
                )
            if res.status_code != 200:
                raise RuntimeError(f"Master rejected uploaded export: {res.text}")

            log.info("distributed_export_job_completed", job_id=job_id)

        except Exception as exc:
            log.error("distributed_export_job_failed", job_id=job_id, error=str(exc))
            try:
                await client.post(
                    "/api/v1/nodes/fail-export-job",
                    json={"job_id": job_id, "error": str(exc)},
                )
            except Exception:
                pass
        finally:
            if os.path.exists(edir):
                shutil.rmtree(edir, ignore_errors=True)

    async def run_recording_job(self, session_data: dict[str, Any]) -> None:
        """Executes the real FFmpeg recording lifecycle for one session."""
        session_id = session_data["id"]
        username = session_data.get("external_username", "unknown")
        client = self._get_client()
        log.info("starting_recording_job", session_id=session_id, target=username)

        sdir = os.path.join(SCRATCH_DIR, session_id)
        os.makedirs(sdir, exist_ok=True)
        out_m3u8 = os.path.join(sdir, "index.m3u8")

        proc = None
        try:
            # 1. Report initial progress
            await client.post(
                "/api/v1/nodes/report-progress",
                json={
                    "session_id": session_id,
                    "node_name": self.node_name,
                    "phase": "recording",
                    "progress_done": 1,
                    "progress_total": 100,
                },
            )

            # 2. Get live stream URL from TikTok resolver
            resolver_url = f"https://tiktok-resolver.nguyendaihoangphuc24.workers.dev/?username={username}"
            stream_url = None
            try:
                res = await client.get(resolver_url, timeout=15.0)
                if res.status_code == 200:
                    stream_url = res.json().get("stream_url")
            except Exception as exc:
                log.warning("resolve_stream_url_error", error=str(exc))

            if not stream_url:
                raise RuntimeError(f"Could not resolve live stream URL for @{username}")

            # 3. Launch real FFmpeg process
            cmd = [
                "ffmpeg", "-y", "-loglevel", "warning",
                "-headers", "User-Agent: Mozilla/5.0\r\nReferer: https://www.tiktok.com/\r\n",
                "-i", stream_url,
                "-c", "copy",
                "-f", "hls",
                "-hls_time", "3",
                "-hls_list_size", "0",
                "-hls_segment_filename", os.path.join(sdir, "seg_%05d.ts"),
                out_m3u8,
            ]
            proc = await asyncio.create_subprocess_exec(*cmd)
            log.info("ffmpeg_process_started", session_id=session_id, pid=proc.pid)

            # 4. Supervise FFmpeg, stream segments in Realtime, and monitor stop requests
            recorded_seconds = 0
            uploaded_segments: set[str] = set()
            thumbnail_key = None
            total_bytes = 0

            async def _upload_seg(seg_filename: str) -> bool:
                nonlocal total_bytes, thumbnail_key
                seg_file = os.path.join(sdir, seg_filename)
                if not os.path.exists(seg_file):
                    return False
                seg_size = os.path.getsize(seg_file)
                try:
                    # If thumbnail not yet extracted, grab from the first segment
                    if not thumbnail_key:
                        thumb_file = os.path.join(sdir, "thumb.jpg")
                        try:
                            t_proc = await asyncio.create_subprocess_exec(
                                "ffmpeg", "-y", "-i", seg_file, "-ss", "00:00:01", "-vframes", "1", "-q:v", "2", thumb_file
                            )
                            await t_proc.wait()
                            if os.path.exists(thumb_file):
                                with open(thumb_file, "rb") as tf:
                                    await client.post(
                                        "/api/v1/nodes/upload-segment",
                                        data={"session_id": session_id, "filename": "thumb.jpg"},
                                        files={"file": ("thumb.jpg", tf, "image/jpeg")},
                                        timeout=30.0,
                                    )
                                thumbnail_key = f"{session_id}/thumb.jpg"
                                os.unlink(thumb_file)
                        except Exception as t_err:
                            log.warning("thumbnail_error", error=str(t_err))

                    # Upload .ts segment to Master Telegram Storage
                    with open(seg_file, "rb") as fh:
                        res = await client.post(
                            "/api/v1/nodes/upload-segment",
                            data={"session_id": session_id, "filename": seg_filename},
                            files={"file": (seg_filename, fh, "video/mp2t")},
                            timeout=60.0,
                        )
                        if res.status_code == 200:
                            uploaded_segments.add(seg_filename)
                            total_bytes += seg_size
                            # Remove uploaded local segment to maintain zero disk footprint
                            try:
                                os.unlink(seg_file)
                            except OSError:
                                pass
                            return True
                except Exception as up_err:
                    log.warning("realtime_upload_segment_error", seg=seg_filename, error=str(up_err))
                return False

            while proc.returncode is None:
                await asyncio.sleep(4.0)
                recorded_seconds += 4

                # Get all completed segments (all except the last one currently being written by FFmpeg)
                current_segs = sorted([f for f in os.listdir(sdir) if f.endswith(".ts")])
                if len(current_segs) > 1:
                    completed_segs = current_segs[:-1]
                    for seg in completed_segs:
                        if seg not in uploaded_segments:
                            await _upload_seg(seg)

                try:
                    prog_res = await client.post(
                        "/api/v1/nodes/report-progress",
                        json={
                            "session_id": session_id,
                            "node_name": self.node_name,
                            "phase": "recording",
                            "progress_done": recorded_seconds,
                            "progress_bytes_done": total_bytes,
                        },
                    )
                    # Check if user requested stop or deleted the target
                    if prog_res.status_code in (400, 404) or prog_res.json().get("should_stop"):
                        log.info("stop_signal_received", session_id=session_id)
                        proc.terminate()
                        break
                except Exception as exc:
                    log.warning("report_progress_failed", error=str(exc))

            # 5. FFmpeg finished - flush all remaining segments
            remaining_segs = sorted([f for f in os.listdir(sdir) if f.endswith(".ts")])
            for seg in remaining_segs:
                if seg not in uploaded_segments:
                    await _upload_seg(seg)

            # 6. Upload final playlist manifest
            if os.path.exists(out_m3u8):
                try:
                    with open(out_m3u8, "r", encoding="utf-8") as fh:
                        manifest_content = fh.read()
                    await client.post(
                        "/api/v1/nodes/upload-manifest",
                        data={"session_id": session_id, "manifest_content": manifest_content},
                        timeout=30.0,
                    )
                except Exception as man_exc:
                    log.warning("upload_manifest_error", error=str(man_exc))

            # 7. Finish recording session cleanly
            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": self.node_name,
                    "status": "finished",
                    "file_size_bytes": total_bytes,
                    "duration_seconds": recorded_seconds,
                    "resolution": "1080x1920",
                    "storage_key": f"{session_id}/index.m3u8",
                    "thumbnail_key": thumbnail_key,
                    "format": "hls",
                    "segment_count": len(uploaded_segments),
                },
            )
            log.info("recording_job_finished", session_id=session_id, duration=recorded_seconds, size_bytes=total_bytes, segments=len(uploaded_segments), thumbnail=bool(thumbnail_key))
            # Cleanup local scratch files
            shutil.rmtree(sdir, ignore_errors=True)
        except asyncio.CancelledError:
            log.info("recording_job_cancelled", session_id=session_id)
            if proc and proc.returncode is None:
                proc.terminate()
            remaining_segs = sorted([f for f in os.listdir(sdir) if f.endswith(".ts")]) if os.path.exists(sdir) else []
            for seg in remaining_segs:
                if 'uploaded_segments' in locals() and seg not in uploaded_segments:
                    try:
                        with open(os.path.join(sdir, seg), "rb") as fh:
                            await client.post(
                                "/api/v1/nodes/upload-segment",
                                data={"session_id": session_id, "filename": seg},
                                files={"file": (seg, fh, "video/mp2t")},
                                timeout=30.0,
                            )
                        uploaded_segments.add(seg)
                    except Exception:
                        pass

            if os.path.exists(out_m3u8):
                try:
                    with open(out_m3u8, "r", encoding="utf-8") as fh:
                        manifest_content = fh.read()
                    await client.post(
                        "/api/v1/nodes/upload-manifest",
                        data={"session_id": session_id, "manifest_content": manifest_content},
                        timeout=30.0,
                    )
                except Exception:
                    pass

            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": self.node_name,
                    "status": "finished",
                    "file_size_bytes": total_bytes if 'total_bytes' in locals() else 0,
                    "duration_seconds": recorded_seconds if 'recorded_seconds' in locals() else 0,
                    "storage_key": f"{session_id}/index.m3u8",
                    "thumbnail_key": thumbnail_key if 'thumbnail_key' in locals() else None,
                    "format": "hls",
                    "segment_count": len(uploaded_segments) if 'uploaded_segments' in locals() else 0,
                },
            )
            shutil.rmtree(sdir, ignore_errors=True)
        except Exception as exc:
            log.error("recording_job_error", session_id=session_id, error=str(exc))
            if proc and proc.returncode is None:
                proc.terminate()
            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": self.node_name,
                    "status": "failed",
                    "error_message": str(exc),
                },
            )

    async def run(self) -> None:
        log.info("starting_edge_worker_daemon", node=self.node_name, region=self.region, master=self.master_url)
        # 1. Register with Master
        registered = False
        while self.is_running and not registered:
            registered = await self.register()
            if not registered:
                log.warning("retry_register_in_5s")
                await asyncio.sleep(5.0)

        # 2. Run background loops
        heartbeat_task = asyncio.create_task(self.heartbeat_loop())
        claim_task = asyncio.create_task(self.claim_and_run_loop())

        try:
            await asyncio.gather(heartbeat_task, claim_task)
        except asyncio.CancelledError:
            log.info("edge_worker_shutting_down")
        finally:
            if self._client and not self._client.is_closed:
                await self._client.aclose()


def main() -> None:
    worker = EdgeWorkerNode()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    def _stop() -> None:
        worker.is_running = False
        for t in asyncio.all_tasks(loop):
            t.cancel()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _stop)
        except NotImplementedError:
            pass

    try:
        loop.run_until_complete(worker.run())
    except KeyboardInterrupt:
        pass
    finally:
        loop.close()


if __name__ == "__main__":
    main()

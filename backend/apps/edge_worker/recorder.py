"""FFmpeg recording session lifecycle for Edge Worker."""
from __future__ import annotations

import asyncio
import contextlib
import os
import re
import shutil
import time
from typing import Any

import httpx

from apps.edge_worker.config import (
    _SEG_RE,
    BROWSER_USER_AGENT,
    EDGE_HLS_SEGMENT_SECONDS,
    FLOOD_MAX_RESPECT_SECONDS,
    MAX_FAILED_SPAWNS,
    RESOLVER_KEY,
    RESOLVER_URL,
    SCRATCH_DIR,
    log,
)
from apps.edge_worker.retained import (
    _post_segment,
    _write_retained_marker,
    parse_retry_after,
)
from apps.edge_worker.tiktok_resolver import (
    resolve_candidates_via_worker_url,
    resolve_tiktok_direct,
)
from packages.core.hls import total_hls_duration_seconds

# Repair TikTok HLS GOP packets missing PTS without disturbing B-frame order.
_HLS_PTS_REPAIR_BSF = "setts=pts=if(eq(PTS\\,NOPTS)\\,PREV_OUTPTS+DURATION\\,PTS)"
_SAFE_SESSION_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _list_ts_files(sdir: str) -> list[str]:
    if not os.path.isdir(sdir):
        return []
    try:
        return sorted(f for f in os.listdir(sdir) if f.endswith(".ts"))
    except OSError:
        return []


def _list_finished_segs(sdir: str) -> list[str]:
    if not os.path.isdir(sdir):
        return []
    try:
        return sorted(f for f in os.listdir(sdir) if _SEG_RE.match(f))
    except OSError:
        return []


async def _terminate_proc(proc: asyncio.subprocess.Process | None, *, wait_seconds: float = 10.0) -> None:
    if proc is None or proc.returncode is not None:
        return
    try:
        proc.terminate()
        await asyncio.wait_for(proc.wait(), timeout=wait_seconds)
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except ProcessLookupError:
            return
        with contextlib.suppress(Exception):
            await proc.wait()


async def _probe_duration(path: str, timeout: float = 10.0) -> float:
    cmd = [
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        path,
    ]
    proc: asyncio.subprocess.Process | None = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        return float(out.decode().strip())
    except asyncio.CancelledError:
        await _terminate_proc(proc, wait_seconds=1.0)
        raise
    except Exception:  # noqa: BLE001
        await _terminate_proc(proc, wait_seconds=1.0)
        return 0.0


async def _salvage_tmp_segments(sdir: str, playlist_path: str) -> int:
    """Rescue playable `.ts.tmp` left behind when FFmpeg stops mid-segment."""
    try:
        entries = sorted(os.listdir(sdir))
    except OSError:
        return 0
    rescued = 0
    for name in entries:
        if not name.endswith(".ts.tmp"):
            continue
        final_name = name[:-4]
        if not _SEG_RE.match(final_name):
            continue
        tmp_path = os.path.join(sdir, name)
        final_path = os.path.join(sdir, final_name)
        duration = await _probe_duration(tmp_path)
        if duration <= 0.0:
            with contextlib.suppress(OSError):
                os.remove(tmp_path)
            continue
        try:
            os.replace(tmp_path, final_path)
        except OSError:
            continue
        if os.path.exists(playlist_path):
            try:
                await asyncio.to_thread(
                    _append_salvaged_playlist_entry, playlist_path, final_name, duration
                )
            except OSError:
                pass
        rescued += 1
    return rescued


def _append_salvaged_playlist_entry(playlist_path: str, final_name: str, duration: float) -> None:
    with open(playlist_path, "r+", encoding="utf-8", errors="ignore") as fh:
        body = fh.read()
        if final_name not in body:
            if body and not body.endswith("\n"):
                fh.write("\n")
            fh.write(f"#EXTINF:{duration:.6f},\n{final_name}\n")


def _read_file_bytes(path: str) -> bytes:
    with open(path, "rb") as fh:
        return fh.read()


def _read_text_file(path: str) -> str:
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def _measure_hls_duration(playlist_path: str, fallback_seconds: int) -> int:
    if not os.path.isfile(playlist_path):
        return fallback_seconds
    try:
        with open(playlist_path, encoding="utf-8", errors="ignore") as fh:
            total = int(total_hls_duration_seconds(fh.read()))
        return total if total > 0 else fallback_seconds
    except OSError:
        return fallback_seconds


async def _extract_and_upload_thumbnail(
    client: httpx.AsyncClient,
    session_id: str,
    sdir: str,
    seg_file: str,
    seg_filename: str,
) -> str | None:
    thumb_file = os.path.join(sdir, "thumb.jpg")
    try:
        for ss_args in (["-ss", "0.5"], []):
            proc: asyncio.subprocess.Process | None = None
            try:
                proc = await asyncio.create_subprocess_exec(
                    "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
                    *ss_args, "-i", seg_file, "-frames:v", "1", "-q:v", "2", thumb_file,
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await asyncio.wait_for(proc.wait(), timeout=15.0)
            except asyncio.CancelledError:
                await _terminate_proc(proc, wait_seconds=1.0)
                raise
            except Exception:  # noqa: BLE001
                await _terminate_proc(proc, wait_seconds=1.0)
            if os.path.exists(thumb_file) and os.path.getsize(thumb_file) > 0:
                break

        if os.path.exists(thumb_file) and os.path.getsize(thumb_file) > 0:
            thumb_bytes = await asyncio.to_thread(_read_file_bytes, thumb_file)
            await client.post(
                "/api/v1/nodes/upload-segment",
                data={"session_id": session_id, "filename": "thumb.jpg"},
                files={"file": ("thumb.jpg", thumb_bytes, "image/jpeg")},
                timeout=30.0,
            )
            log.info("thumbnail_extracted_and_uploaded", session_id=session_id, seg=seg_filename)
            return f"{session_id}/thumb.jpg"
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        log.warning("thumbnail_error", error=str(exc))
    finally:
        with contextlib.suppress(OSError):
            if os.path.exists(thumb_file):
                os.unlink(thumb_file)
    return None


def _build_ffmpeg_record_cmd(
    stream_url: str,
    is_hls: bool,
    sdir: str,
    out_m3u8: str,
    next_start: int,
    headers_str: str,
    ref: str,
) -> list[str]:
    seg_flags = "append_list+omit_endlist+independent_segments+temp_file"
    if next_start > 0:
        seg_flags += "+discont_start"

    cmd = [
        "ffmpeg", "-nostdin", "-loglevel", "warning",
        "-protocol_whitelist", "http,https,tcp,tls,crypto",
        "-user_agent", BROWSER_USER_AGENT,
        "-referer", ref,
        "-headers", headers_str,
        "-rw_timeout", "15000000",
        "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10",
    ]
    if is_hls:
        cmd.extend(["-allowed_extensions", "ALL"])
    else:
        cmd.extend(["-reconnect_at_eof", "1"])

    cmd.extend(["-i", stream_url, "-c", "copy"])
    if is_hls:
        cmd.extend(["-bsf:v", _HLS_PTS_REPAIR_BSF])

    cmd.extend([
        "-f", "hls",
        "-hls_time", str(EDGE_HLS_SEGMENT_SECONDS),
        "-hls_list_size", "0",
        "-hls_segment_type", "mpegts",
        "-hls_flags", seg_flags,
        "-hls_start_number_source", "generic",
        "-start_number", str(next_start),
        "-hls_segment_filename", os.path.join(sdir, "seg_%05d.ts"),
        out_m3u8,
    ])
    return cmd


async def _gather_initial_candidates(
    session_data: dict[str, Any],
    platform_str: str,
    username: str,
    room_id: str | None,
    session_id: str,
    *,
    resolver_url: str = "",
    resolver_key: str = "",
) -> tuple[list[dict[str, Any]], str | None]:
    candidates: list[dict[str, Any]] = []
    if session_data.get("stream_urls"):
        for entry in session_data["stream_urls"]:
            if isinstance(entry, dict) and entry.get("url"):
                candidates.append(entry)
    elif session_data.get("stream_url"):
        u = session_data["stream_url"]
        candidates.append({"url": u, "protocol": "hls" if ".m3u8" in u else "flv"})

    effective_resolver = (resolver_url or RESOLVER_URL).strip()
    effective_key = (resolver_key or RESOLVER_KEY).strip()

    if not candidates and effective_resolver and (platform_str == "tiktok" or not platform_str):
        worker_cands, worker_room_id, _ = await resolve_candidates_via_worker_url(
            effective_resolver, username, room_id, resolver_key=effective_key
        )
        if worker_cands:
            candidates.extend(worker_cands)
            if worker_room_id and not room_id:
                room_id = worker_room_id
            log.info(
                "worker_resolver_edge_resolution_succeeded",
                session_id=session_id,
                count=len(candidates),
                room_id=room_id,
            )

    if not candidates and (platform_str == "tiktok" or not platform_str):
        direct_cands, new_room_id = await resolve_tiktok_direct(username, room_id)
        if direct_cands:
            candidates.extend(direct_cands)
            if new_room_id and not room_id:
                room_id = new_room_id
            log.info(
                "direct_edge_resolution_succeeded",
                session_id=session_id,
                count=len(candidates),
                room_id=room_id,
            )

    candidates.sort(
        key=lambda c: 0 if c.get("protocol") == "flv" or ".flv" in c.get("url", "") else 1
    )
    return candidates, room_id


async def _upload_manifest_to_master(
    client: httpx.AsyncClient,
    session_id: str,
    out_m3u8: str,
) -> tuple[bool, float]:
    """Upload `index.m3u8` to master. Returns ``(uploaded, retry_after_if_429)``."""
    if not os.path.exists(out_m3u8):
        return False, 0.0
    try:
        manifest_content = await asyncio.to_thread(_read_text_file, out_m3u8)
    except Exception as exc:  # noqa: BLE001
        log.warning("upload_manifest_read_error", session_id=session_id, error=str(exc))
        return False, 0.0

    for attempt in range(1, 4):
        try:
            res = await client.post(
                "/api/v1/nodes/upload-manifest",
                data={"session_id": session_id, "manifest_content": manifest_content},
                timeout=60.0,
            )
            if res.status_code == 200:
                return True, 0.0
            if res.status_code == 429:
                return False, parse_retry_after(res)
            log.warning(
                "upload_manifest_rejected",
                session_id=session_id,
                status=res.status_code,
                detail=(res.text or "")[:200],
                attempt=attempt,
            )
            if res.status_code < 500:
                return False, 0.0
        except Exception as exc:  # noqa: BLE001
            log.warning(
                "upload_manifest_error",
                session_id=session_id,
                error=str(exc)[:200],
                attempt=attempt,
            )
        if attempt < 3:
            await asyncio.sleep(float(attempt))
    return False, 0.0


async def _retain_and_report(
    node: Any,
    client: httpx.AsyncClient,
    *,
    sdir: str,
    session_id: str,
    uploaded_sizes: dict[str, int],
    duration_seconds: int,
    thumbnail_key: str | None,
    manifest_uploaded: bool,
    unuploaded_count: int,
    reason: str,
) -> None:
    _write_retained_marker(
        sdir,
        session_id,
        node.node_name,
        uploaded=dict(uploaded_sizes),
        duration_seconds=duration_seconds,
        thumbnail_key=thumbnail_key,
        reason=reason,
        manifest_uploaded=manifest_uploaded,
    )
    total_local_bytes = 0
    for f in _list_ts_files(sdir):
        with contextlib.suppress(OSError):
            total_local_bytes += os.path.getsize(os.path.join(sdir, f))
    log.warning(
        "recording_footage_retained",
        session_id=session_id,
        unuploaded_segments=unuploaded_count,
        uploaded_segments=len(uploaded_sizes),
        local_bytes=total_local_bytes,
    )
    with contextlib.suppress(Exception):
        await client.post(
            "/api/v1/nodes/finish-job",
            json={
                "session_id": session_id,
                "node_name": node.node_name,
                "status": "failed",
                "error_message": (
                    f"{reason}: {unuploaded_count} unuploaded segments retained on node scratch"
                ),
            },
            timeout=15.0,
        )


async def run_recording_job(node: Any, session_data: dict[str, Any]) -> None:
    """Execute one FFmpeg recording lifecycle on an edge worker node."""
    session_id = str(session_data.get("id") or "").strip()
    if not _SAFE_SESSION_ID_RE.fullmatch(session_id):
        log.warning("rejected_invalid_session_id", session_id=session_id[:64])
        raise ValueError("Invalid recording session_id")
    username = session_data.get("external_username", "unknown")
    room_id = session_data.get("room_id")
    platform_str = session_data.get("platform", "tiktok")
    client = node._get_client()
    log.info("starting_recording_job", session_id=session_id, target=username, room_id=room_id)

    sdir = os.path.join(SCRATCH_DIR, session_id)
    os.makedirs(sdir, exist_ok=True)
    out_m3u8 = os.path.join(sdir, "index.m3u8")

    proc: asyncio.subprocess.Process | None = None
    recorded_seconds = 0
    uploaded_segments: set[str] = set()
    uploaded_sizes: dict[str, int] = {}
    thumbnail_key: str | None = None
    total_bytes = 0
    flood_until = 0.0

    def _record_flood(retry_after: float) -> None:
        nonlocal flood_until
        pause = min(retry_after, FLOOD_MAX_RESPECT_SECONDS)
        if pause <= 0:
            return
        until = time.monotonic() + pause
        flood_until = max(flood_until, until)
        node._sweeper_flood_until = max(getattr(node, "_sweeper_flood_until", 0.0), until)

    async def _upload_seg(seg_filename: str) -> bool:
        nonlocal total_bytes, thumbnail_key
        seg_file = os.path.join(sdir, seg_filename)
        if not os.path.exists(seg_file) or time.monotonic() < flood_until:
            return False
        seg_size = os.path.getsize(seg_file)
        try:
            if not thumbnail_key:
                thumbnail_key = await _extract_and_upload_thumbnail(
                    client, session_id, sdir, seg_file, seg_filename
                )
            outcome, retry_after = await _post_segment(client, session_id, seg_file, seg_filename)
            if outcome == "ok":
                uploaded_segments.add(seg_filename)
                uploaded_sizes[seg_filename] = seg_size
                total_bytes += seg_size
                with contextlib.suppress(OSError):
                    os.unlink(seg_file)
                return True
            if outcome == "flood":
                _record_flood(retry_after)
                log.warning(
                    "upload_paused_flood_wait",
                    session_id=session_id,
                    seg=seg_filename,
                    pause_seconds=round(min(retry_after, FLOOD_MAX_RESPECT_SECONDS), 1),
                )
            else:
                log.warning("realtime_upload_segment_error", seg=seg_filename)
        except Exception as up_err:  # noqa: BLE001
            log.warning("realtime_upload_segment_error", seg=seg_filename, error=str(up_err))
        return False

    try:
        await client.post(
            "/api/v1/nodes/report-progress",
            json={
                "session_id": session_id,
                "node_name": node.node_name,
                "phase": "recording",
                "progress_done": 1,
                "progress_total": 100,
            },
        )

        effective_resolver = (getattr(node, "resolver_url", "") or RESOLVER_URL).strip()
        effective_resolver_key = (getattr(node, "resolver_key", "") or RESOLVER_KEY).strip()

        candidates, room_id = await _gather_initial_candidates(
            session_data,
            platform_str,
            username,
            room_id,
            session_id,
            resolver_url=effective_resolver,
            resolver_key=effective_resolver_key,
        )
        if not candidates:
            log.warning("initial_candidates_empty", session_id=session_id, target=username)
        log.info("stream_candidates_ready", session_id=session_id, count=len(candidates))

        ref = "https://www.tiktok.com/"
        headers_str = f"User-Agent: {BROWSER_USER_AGENT}\r\nReferer: {ref}\r\n"
        failed_urls: set[str] = set()
        known_segs: set[str] = set()
        next_start = 0
        failed_spawns = 0
        respawns = 0
        stopped = False

        async def _refresh_candidates() -> tuple[list[dict[str, Any]], bool | None]:
            cands: list[dict[str, Any]] = []
            live: bool | None = None
            try:
                res = await client.post(
                    "/api/v1/nodes/refresh-stream",
                    json={"node_name": node.node_name, "session_id": session_id},
                    timeout=20.0,
                )
                if res.status_code == 200:
                    data = res.json()
                    cands = [
                        c for c in (data.get("candidates") or [])
                        if isinstance(c, dict) and c.get("url")
                    ]
                    live = data.get("is_live")
                else:
                    log.warning("refresh_stream_rejected", session_id=session_id, status=res.status_code)
            except Exception as exc:  # noqa: BLE001
                log.warning("refresh_stream_error", session_id=session_id, error=str(exc))

            if (
                not cands
                and live is not False
                and effective_resolver
                and (platform_str == "tiktok" or not platform_str)
            ):
                worker_cands, _w_room, w_live = await resolve_candidates_via_worker_url(
                    effective_resolver,
                    username,
                    room_id,
                    resolver_key=effective_resolver_key,
                    nocache=True,
                )
                if worker_cands:
                    cands = worker_cands
                    live = True
                    log.info("refresh_stream_worker_recovered", session_id=session_id, count=len(cands))
                elif w_live is False:
                    live = False

            if not cands and live is not False and (platform_str == "tiktok" or not platform_str):
                direct_cands, _ = await resolve_tiktok_direct(username, room_id)
                if direct_cands:
                    cands = direct_cands
                    live = True
                    log.info("refresh_stream_direct_recovered", session_id=session_id, count=len(cands))
            return cands, (bool(live) if live is not None else None)

        while True:
            usable = [c for c in candidates if c["url"] not in failed_urls]
            if not usable:
                refreshed, is_live_now = await _refresh_candidates()
                if is_live_now is False:
                    log.info("live_ended_by_master", session_id=session_id, respawns=respawns)
                    break
                if refreshed:
                    candidates = refreshed
                    usable = [c for c in refreshed if c["url"] not in failed_urls]
                if not usable:
                    log.warning("no_usable_stream_candidates", session_id=session_id, respawns=respawns)
                    break

            cand = usable[0]
            stream_url = cand["url"]
            is_hls = cand.get("protocol") == "hls" or ".m3u8" in stream_url
            cmd = _build_ffmpeg_record_cmd(
                stream_url, is_hls, sdir, out_m3u8, next_start, headers_str, ref
            )
            proc = await asyncio.create_subprocess_exec(*cmd)
            spawn_known = set(known_segs)
            log.info(
                "ffmpeg_process_started",
                session_id=session_id,
                pid=proc.pid,
                attempt=respawns + 1,
                protocol=cand.get("protocol"),
                start_number=next_start,
            )

            await asyncio.sleep(4.0)
            disk_segs = _list_finished_segs(sdir)
            if proc.returncode is not None and proc.returncode != 0 and not disk_segs:
                log.warning("candidate_failed_early", url=stream_url[:70], exit_code=proc.returncode)
                failed_urls.add(stream_url)
                failed_spawns += 1
                if failed_spawns >= MAX_FAILED_SPAWNS:
                    log.warning("spawn_fail_cap_reached", session_id=session_id)
                    break
                continue

            for fname in disk_segs:
                known_segs.add(fname)
                match = _SEG_RE.match(fname)
                if match:
                    next_start = max(next_start, int(match.group(1)) + 1)

            last_seg_count = len(known_segs)
            last_seg_progress = time.monotonic()
            while proc.returncode is None:
                await asyncio.sleep(4.0)
                recorded_seconds += 4

                disk_segs = _list_finished_segs(sdir)
                for fname in disk_segs:
                    known_segs.add(fname)
                    match = _SEG_RE.match(fname)
                    if match:
                        next_start = max(next_start, int(match.group(1)) + 1)

                if len(known_segs) > last_seg_count:
                    last_seg_count = len(known_segs)
                    last_seg_progress = time.monotonic()
                elif time.monotonic() - last_seg_progress > 90.0:
                    log.warning(
                        "ffmpeg_no_data_watchdog",
                        session_id=session_id,
                        no_data_seconds=90.0,
                        segments_so_far=last_seg_count,
                    )
                    await _terminate_proc(proc)
                    break

                for seg in disk_segs:
                    if seg not in uploaded_segments:
                        await _upload_seg(seg)

                try:
                    prog_res = await client.post(
                        "/api/v1/nodes/report-progress",
                        json={
                            "session_id": session_id,
                            "node_name": node.node_name,
                            "phase": "recording",
                            "progress_done": recorded_seconds,
                            "progress_bytes_done": total_bytes,
                        },
                    )
                    if prog_res.status_code in (400, 404) or prog_res.json().get("should_stop"):
                        log.info("stop_signal_received", session_id=session_id)
                        stopped = True
                        await _terminate_proc(proc)
                        break
                except Exception as exc:  # noqa: BLE001
                    log.warning("report_progress_failed", error=str(exc))

            new_count = len(known_segs - spawn_known)
            if new_count > 0:
                failed_spawns = 0
            else:
                failed_spawns += 1
                failed_urls.add(stream_url)
            if stopped:
                break
            if failed_spawns >= MAX_FAILED_SPAWNS:
                log.warning("spawn_fail_cap_reached", session_id=session_id, failed_spawns=failed_spawns)
                break

            respawns += 1
            refreshed, is_live_now = await _refresh_candidates()
            if is_live_now is False:
                log.info("live_ended_by_master", session_id=session_id, respawns=respawns)
                break
            if refreshed:
                candidates = refreshed
            await asyncio.sleep(3.0)

        await _salvage_tmp_segments(sdir, out_m3u8)
        for seg in _list_ts_files(sdir):
            if seg not in uploaded_segments:
                await _upload_seg(seg)

        duration_seconds = _measure_hls_duration(out_m3u8, recorded_seconds)
        local_segs = _list_ts_files(sdir)
        unuploaded_segs = [s for s in local_segs if s not in uploaded_segments]

        manifest_uploaded = False
        if not unuploaded_segs and uploaded_segments and os.path.exists(out_m3u8):
            manifest_uploaded, m_retry = await _upload_manifest_to_master(client, session_id, out_m3u8)
            if m_retry > 0:
                _record_flood(m_retry)

        must_retain = bool(unuploaded_segs) or (
            bool(uploaded_segments) and os.path.exists(out_m3u8) and not manifest_uploaded
        )
        if must_retain:
            await _retain_and_report(
                node,
                client,
                sdir=sdir,
                session_id=session_id,
                uploaded_sizes=uploaded_sizes,
                duration_seconds=duration_seconds,
                thumbnail_key=thumbnail_key,
                manifest_uploaded=manifest_uploaded,
                unuploaded_count=len(unuploaded_segs),
                reason="telegram flood wait" if time.monotonic() < flood_until else "incomplete segment/manifest upload",
            )
            return

        if len(uploaded_segments) == 0 or total_bytes == 0:
            log.warning("recording_produced_zero_bytes", session_id=session_id)
            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": node.node_name,
                    "status": "failed",
                    "error_message": f"FFmpeg exited with code {proc.returncode if proc else 'unknown'}; 0 segments captured",
                },
            )
        else:
            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": node.node_name,
                    "status": "finished",
                    "file_size_bytes": total_bytes,
                    "duration_seconds": duration_seconds,
                    "storage_key": f"{session_id}/index.m3u8",
                    "thumbnail_key": thumbnail_key,
                    "format": "hls",
                    "segment_count": len(uploaded_segments),
                },
            )
            log.info(
                "recording_job_finished",
                session_id=session_id,
                duration=duration_seconds,
                size_bytes=total_bytes,
                segments=len(uploaded_segments),
                thumbnail=bool(thumbnail_key),
            )
        await asyncio.to_thread(shutil.rmtree, sdir, True)

    except asyncio.CancelledError:
        log.info("recording_job_cancelled", session_id=session_id)

        async def _cleanup_and_finish() -> None:
            await _terminate_proc(proc, wait_seconds=5.0)
            await _salvage_tmp_segments(sdir, out_m3u8)
            for seg in _list_ts_files(sdir):
                if seg not in uploaded_segments:
                    await _upload_seg(seg)

            duration_seconds = _measure_hls_duration(out_m3u8, recorded_seconds)
            local_now = _list_ts_files(sdir)
            unuploaded_now = [s for s in local_now if s not in uploaded_segments]

            manifest_uploaded = False
            if not unuploaded_now and uploaded_segments and os.path.exists(out_m3u8):
                manifest_uploaded, m_retry = await _upload_manifest_to_master(client, session_id, out_m3u8)
                if m_retry > 0:
                    _record_flood(m_retry)

            if unuploaded_now or (uploaded_segments and os.path.exists(out_m3u8) and not manifest_uploaded):
                await _retain_and_report(
                    node,
                    client,
                    sdir=sdir,
                    session_id=session_id,
                    uploaded_sizes=uploaded_sizes,
                    duration_seconds=duration_seconds,
                    thumbnail_key=thumbnail_key,
                    manifest_uploaded=manifest_uploaded,
                    unuploaded_count=len(unuploaded_now),
                    reason="telegram flood wait (cancelled)" if time.monotonic() < flood_until else "cancelled with unuploaded segments",
                )
            else:
                has_data = bool(uploaded_segments) and total_bytes > 0
                with contextlib.suppress(Exception):
                    await client.post(
                        "/api/v1/nodes/finish-job",
                        json={
                            "session_id": session_id,
                            "node_name": node.node_name,
                            "status": "finished" if has_data else "failed",
                            "file_size_bytes": total_bytes,
                            "duration_seconds": duration_seconds,
                            "storage_key": f"{session_id}/index.m3u8" if has_data else None,
                            "thumbnail_key": thumbnail_key,
                            "format": "hls" if has_data else None,
                            "segment_count": len(uploaded_segments),
                            "error_message": None if has_data else "Cancelled before segments captured",
                        },
                        timeout=15.0,
                    )
                await asyncio.to_thread(shutil.rmtree, sdir, True)

        try:
            await asyncio.shield(_cleanup_and_finish())
        except Exception as c_err:  # noqa: BLE001
            log.warning("cancel_cleanup_failed", session_id=session_id, error=str(c_err))
        raise

    except Exception as exc:  # noqa: BLE001
        log.error("recording_job_error", session_id=session_id, error=str(exc))
        await _terminate_proc(proc, wait_seconds=5.0)
        with contextlib.suppress(Exception):
            await client.post(
                "/api/v1/nodes/finish-job",
                json={
                    "session_id": session_id,
                    "node_name": node.node_name,
                    "status": "failed",
                    "error_message": str(exc),
                },
                timeout=15.0,
            )
        local_err = _list_ts_files(sdir)
        unuploaded_err = [s for s in local_err if s not in uploaded_segments]
        if unuploaded_err and time.monotonic() < flood_until:
            _write_retained_marker(
                sdir,
                session_id,
                node.node_name,
                uploaded=dict(uploaded_sizes),
                duration_seconds=_measure_hls_duration(out_m3u8, recorded_seconds),
                thumbnail_key=thumbnail_key,
                reason="telegram flood wait (job error)",
            )
        else:
            await asyncio.to_thread(shutil.rmtree, sdir, True)

"""Segment upload, flood-wait parsing, and retained-footage recovery sweeper."""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import time
import uuid
from pathlib import Path
from typing import Any

import httpx

from apps.edge_worker.config import (
    FLOOD_DEFAULT_PAUSE_SECONDS,
    FLOOD_MAX_RESPECT_SECONDS,
    RETAINED_MAX_AGE_SECONDS,
    SCRATCH_DIR,
    log,
)


def parse_retry_after(res: httpx.Response, *, default_pause: float = 0.0) -> float:
    """Extract Telegram `retry_after` seconds from a master 429 response body."""
    retry_after = 0.0
    try:
        detail = res.json().get("detail") or {}
        if isinstance(detail, dict):
            retry_after = float(detail.get("retry_after") or 0.0)
    except Exception:  # noqa: BLE001
        pass
    if retry_after <= 0 and default_pause > 0:
        return default_pause
    return retry_after


async def _post_segment(
    client: httpx.AsyncClient, session_id: str, seg_path: str, seg_filename: str
) -> tuple[str, float]:
    """Upload one segment to master. Returns ``("ok" | "flood" | "fail", retry_after)``."""
    try:
        fh = await asyncio.to_thread(open, seg_path, "rb")
        try:
            res = await client.post(
                "/api/v1/nodes/upload-segment",
                data={"session_id": session_id, "filename": seg_filename},
                files={"file": (seg_filename, fh, "video/mp2t")},
                timeout=60.0,
            )
        finally:
            await asyncio.to_thread(fh.close)
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "upload_segment_request_error",
            session_id=session_id,
            seg=seg_filename,
            error=str(exc)[:200],
        )
        return "fail", 0.0
    if res.status_code == 200:
        return "ok", 0.0
    if res.status_code == 429:
        return "flood", parse_retry_after(res, default_pause=FLOOD_DEFAULT_PAUSE_SECONDS)
    log.warning(
        "upload_segment_rejected",
        session_id=session_id,
        seg=seg_filename,
        status=res.status_code,
        detail=(res.text or "")[:200],
    )
    return "fail", 0.0


def _write_retained_marker(
    sdir: str,
    session_id: str,
    node_name: str,
    *,
    uploaded: dict[str, int],
    duration_seconds: int,
    thumbnail_key: str | None,
    reason: str,
    manifest_uploaded: bool = False,
) -> None:
    """Write atomic ``retained.json`` so sweeper can resume partial or flood-delayed uploads."""
    marker = {
        "session_id": str(session_id),
        "node_name": node_name,
        "reason": reason,
        "created_at": time.time(),
        "duration_seconds": int(duration_seconds),
        "thumbnail_key": thumbnail_key,
        "manifest_uploaded": bool(manifest_uploaded),
        "segments": dict(uploaded or {}),
    }
    tmp = os.path.join(sdir, "retained.json.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(marker, fh)
    os.replace(tmp, os.path.join(sdir, "retained.json"))


def _load_retained_marker(sdir: str) -> dict[str, Any] | None:
    path = os.path.join(sdir, "retained.json")
    if not os.path.isfile(path):
        return None
    try:
        with open(path, encoding="utf-8") as fh:
            marker = json.load(fh)
        if not isinstance(marker, dict) or not marker.get("session_id"):
            return None
        uuid.UUID(str(marker["session_id"]))
        return marker
    except Exception:  # noqa: BLE001
        return None


async def _flush_retained_dir(
    client: httpx.AsyncClient, node_name: str, sdir: str
) -> tuple[bool, float]:
    """Flush one retained session directory (remaining segments + manifest + finish-job)."""
    marker = _load_retained_marker(sdir)
    if marker is None:
        return False, 0.0
    session_id = str(marker["session_id"])
    segments_done: dict[str, int] = dict(marker.get("segments") or {})

    local_segs = (
        sorted(f for f in os.listdir(sdir) if f.endswith(".ts"))
        if os.path.isdir(sdir)
        else []
    )
    for seg in local_segs:
        if seg in segments_done:
            continue
        seg_path = os.path.join(sdir, seg)
        try:
            seg_size = os.path.getsize(seg_path)
        except OSError:
            continue
        outcome, retry_after = await _post_segment(client, session_id, seg_path, seg)
        if outcome == "ok":
            segments_done[seg] = seg_size
            try:
                os.unlink(seg_path)
            except OSError:
                pass
            marker["segments"] = segments_done
            _write_retained_marker(
                sdir,
                session_id,
                node_name,
                uploaded=segments_done,
                duration_seconds=int(marker.get("duration_seconds") or 0),
                thumbnail_key=marker.get("thumbnail_key"),
                reason=str(marker.get("reason") or "telegram flood wait"),
                manifest_uploaded=bool(marker.get("manifest_uploaded")),
            )
        elif outcome == "flood":
            return False, retry_after

    if any(seg not in segments_done for seg in local_segs):
        return False, 0.0

    playlist = os.path.join(sdir, "index.m3u8")
    if not marker.get("manifest_uploaded"):
        if not os.path.isfile(playlist):
            log.error("retained_manifest_missing", session_id=session_id)
            try:
                await client.post(
                    "/api/v1/nodes/finish-job",
                    json={
                        "session_id": session_id,
                        "node_name": node_name,
                        "status": "failed",
                        "error_message": "retained flush aborted: index.m3u8 missing on node scratch",
                    },
                    timeout=30.0,
                )
            except Exception:  # noqa: BLE001
                pass
            return True, 0.0
        try:
            manifest_content = await asyncio.to_thread(Path(playlist).read_text, encoding="utf-8")
            res = await client.post(
                "/api/v1/nodes/upload-manifest",
                data={"session_id": session_id, "manifest_content": manifest_content},
                timeout=60.0,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("retained_manifest_error", session_id=session_id, error=str(exc)[:200])
            return False, 0.0
        if res.status_code == 429:
            return False, parse_retry_after(res)
        if res.status_code != 200:
            log.warning(
                "retained_manifest_rejected",
                session_id=session_id,
                status=res.status_code,
                detail=(res.text or "")[:200],
            )
            return False, 0.0
        marker["manifest_uploaded"] = True
        _write_retained_marker(
            sdir,
            session_id,
            node_name,
            uploaded=segments_done,
            duration_seconds=int(marker.get("duration_seconds") or 0),
            thumbnail_key=marker.get("thumbnail_key"),
            reason=str(marker.get("reason") or "telegram flood wait"),
            manifest_uploaded=True,
        )

    total_bytes = sum(segments_done.values())
    try:
        res = await client.post(
            "/api/v1/nodes/finish-job",
            json={
                "session_id": session_id,
                "node_name": node_name,
                "status": "finished",
                "file_size_bytes": total_bytes,
                "duration_seconds": int(marker.get("duration_seconds") or 0),
                "storage_key": f"{session_id}/index.m3u8",
                "thumbnail_key": marker.get("thumbnail_key"),
                "format": "hls",
                "segment_count": len(segments_done),
            },
            timeout=30.0,
        )
    except Exception:  # noqa: BLE001
        return False, 0.0
    if res.status_code == 429:
        return False, parse_retry_after(res)
    if res.status_code == 200:
        log.info(
            "retained_session_flushed",
            session_id=session_id,
            segments=len(segments_done),
            size_bytes=total_bytes,
        )
        return True, 0.0
    log.warning(
        "retained_finish_job_rejected",
        session_id=session_id,
        status=res.status_code,
        detail=(res.text or "")[:200],
    )
    return False, 0.0


async def retained_sweeper_loop(node: Any) -> None:
    """Periodically flush retained session directories after flood waits lift."""
    while node.is_running:
        await asyncio.sleep(120.0)
        if time.monotonic() < node._sweeper_flood_until:
            continue
        try:
            entries = await asyncio.to_thread(os.listdir, SCRATCH_DIR)
        except OSError:
            continue
        for name in entries:
            sdir = os.path.join(SCRATCH_DIR, name)
            marker = _load_retained_marker(sdir) if os.path.isdir(sdir) else None
            if marker is None:
                continue
            try:
                age = time.time() - float(marker.get("created_at") or 0.0)
            except (TypeError, ValueError):
                age = 0.0
            if age > RETAINED_MAX_AGE_SECONDS:
                log.error(
                    "retained_session_abandoned",
                    session_id=str(marker.get("session_id")),
                    age_hours=round(age / 3600.0, 1),
                    reason="older than 24h without successful flush; disk reclaim",
                )
                await asyncio.to_thread(shutil.rmtree, sdir, True)
                continue
            done, retry_after = await _flush_retained_dir(
                node._get_client(), node.node_name, sdir
            )
            if done:
                await asyncio.to_thread(shutil.rmtree, sdir, True)
            elif retry_after > 0:
                pause = min(retry_after, FLOOD_MAX_RESPECT_SECONDS)
                node._sweeper_flood_until = time.monotonic() + pause
                log.warning(
                    "retained_flush_paused_flood",
                    session_id=str(marker.get("session_id")),
                    pause_seconds=round(pause, 1),
                )
                break

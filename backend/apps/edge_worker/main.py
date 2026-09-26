"""Distributed Edge Worker Daemon for StreamKeeper.

Runs standalone on any remote VPS node, registers with the Master API,
claims pending recording jobs for its region/capacity, supervises FFmpeg,
and reports realtime heartbeat telemetry & progress.
"""
from __future__ import annotations

import asyncio
import json
import os
import platform
import re
import shutil
import signal
import socket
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


def _detect_safe_default_slots() -> int:
    """Calculates safe concurrent slots based on host physical RAM to prevent OOM."""
    if psutil:
        try:
            total_ram_gb = psutil.virtual_memory().total / (1024**3)
            if total_ram_gb < 1.2:
                return 3  # VPS ~1GB RAM: an toàn tối đa 3 luồng
            if total_ram_gb < 2.5:
                return 5  # VPS ~2GB RAM: an toàn 5 luồng
            return 8  # VPS >= 4GB RAM: 8 luồng
        except Exception:
            pass
    return 3


raw_slots_env = os.environ.get("MAX_CONCURRENT_SLOTS")
MAX_CONCURRENT_SLOTS = int(raw_slots_env) if raw_slots_env and raw_slots_env.isdigit() else _detect_safe_default_slots()
SCRATCH_DIR = os.environ.get("SCRATCH_DIR", "/tmp/streamkeeper-edge")
HEARTBEAT_INTERVAL = int(os.environ.get("HEARTBEAT_INTERVAL", "10"))
CLAIM_POLL_INTERVAL = float(os.environ.get("CLAIM_POLL_INTERVAL", "1.5"))


# Do dai segment HLS ghi tren edge node (giay, khep 2-30). 10s de player khoi
# phat nhanh va tua muot (1 segment = 1 buoc tai); upload di qua telegram-bot-api
# local nen khong dinh flood-limit. Mac dinh 10 giong backend master; cung ten
# bien HLS_SEGMENT_SECONDS de cau hinh dong nhat giua master va edge.
def _edge_hls_segment_seconds() -> int:
    raw = os.environ.get("HLS_SEGMENT_SECONDS", "").strip()
    try:
        val = int(raw)
    except ValueError:
        return 10
    return max(2, min(30, val))


EDGE_HLS_SEGMENT_SECONDS = _edge_hls_segment_seconds()
# URL cua Cloudflare Worker resolver (tuy chon). Phai dat qua env thay vi hardcode
# mot URL ca nhan: URL ca nan co the bi tat/doi bat ky luc nao lam ca fleet mat
# duong fallback, va khong the tat rieng tren tung node.
RESOLVER_URL = os.environ.get("TIKTOK_WORKER_RESOLVER_URL", "").strip()

# Telegram flood wait tra ve retry_after co the dai hang gio (429 tu Bot API).
# Edge worker phai NGHI upload dung nhip Telegram chi dinh trong khi ffmpeg van
# ghi tiep: segment tich tren scratch va duoc flush lai khi nut lu het. Bam
# upload ngay khi dang bi limit chi lang phi bang thong va keo dai gioi han.
_FLOOD_MAX_RESPECT_SECONDS = 3600.0
_FLOOD_DEFAULT_PAUSE_SECONDS = 300.0
_RETAINED_MAX_AGE_SECONDS = 24 * 3600.0

# Ten segment HLS do ffmpeg sinh ra: seg_00000.ts ... So thu tu nay la chot
# de respawn tiep tuc danh so (start_number) ma khong de chong ten file.
_SEG_RE = re.compile(r"^seg_(\d{5})\.ts$")
# Tran so lan spawn lien tiep khong sinh duoc segment nao: stream da chet that
# (khac voi stall co phan — spawn van ra segment thi duoc respawn vo han).
_MAX_FAILED_SPAWNS = 6


async def _post_segment(
    client: httpx.AsyncClient, session_id: str, seg_path: str, seg_filename: str
) -> tuple[str, float]:
    """Upload 1 segment ve master. Tra ``(outcome, retry_after)``.

    outcome: ``"ok"`` | ``"flood"`` | ``"fail"``. ``"flood"`` kem theo
    retry_after (giay) do master chi dinh tu loi TelegramFloodWaitError —
    caller phai nghi dung nhip do thay vi gui lai: moi lan 429 ma day lai body
    la mot lan upload that vat va co the keo dai them gioi han tai khoan bot.
    """
    try:
        with open(seg_path, "rb") as fh:
            res = await client.post(
                "/api/v1/nodes/upload-segment",
                data={"session_id": session_id, "filename": seg_filename},
                files={"file": (seg_filename, fh, "video/mp2t")},
                timeout=60.0,
            )
    except Exception:
        return "fail", 0.0
    if res.status_code == 200:
        return "ok", 0.0
    if res.status_code == 429:
        retry_after = 0.0
        try:
            detail = res.json().get("detail") or {}
            if isinstance(detail, dict):
                retry_after = float(detail.get("retry_after") or 0.0)
        except Exception:
            pass
        if retry_after <= 0:
            # Master chua nang cap (tra 429 kieu khac) hoac body khong doc duoc:
            # nghi mac dinh 5 phut thay vi bam lien tuc.
            retry_after = _FLOOD_DEFAULT_PAUSE_SECONDS
        return "flood", retry_after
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
) -> None:
    """Ghi marker ``retained.json`` cho mot thu muc footage giu lai tren node.

    Sweeper doc marker nay de flush lai session khi Telegram thoat flood:
    upload cac segment chua xong, upload manifest, roi goi finish-job
    "finished" de tao RecordingFile. ``segments`` la {ten_file: size} cua
    NHUNG segment DA upload thanh cong (file da bi unlink khoi scratch) —
    giu size de cong don file_size_bytes chinh xac thay vi do lai.
    """
    marker = {
        "session_id": str(session_id),
        "node_name": node_name,
        "reason": reason,
        "created_at": time.time(),
        "duration_seconds": int(duration_seconds),
        "thumbnail_key": thumbnail_key,
        "manifest_uploaded": False,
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
        with open(path, "r", encoding="utf-8") as fh:
            marker = json.load(fh)
        if not isinstance(marker, dict) or not marker.get("session_id"):
            return None
        uuid.UUID(str(marker["session_id"]))
        return marker
    except Exception:  # noqa: BLE001 - marker hong thi bo qua, khong chams job khac
        return None


async def _flush_retained_dir(
    client: httpx.AsyncClient, node_name: str, sdir: str
) -> tuple[bool, float]:
    """Thu hoan tat mot session retained: upload phan con thiet + finish-job.

    Tra ``(done, retry_after)``. ``done=True`` nghia da finish-job thanh cong
    (caller goi rmtree); ``done=False`` kem theo so giay nen thu lai neu la
    flood (0.0 = loi khac, thu lai chu ky sau).
    """
    marker = _load_retained_marker(sdir)
    if marker is None:
        return False, 0.0
    session_id = str(marker["session_id"])
    segments_done: dict[str, int] = dict(marker.get("segments") or {})

    local_segs = sorted(f for f in os.listdir(sdir) if f.endswith(".ts")) if os.path.isdir(sdir) else []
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
                sdir, session_id, node_name,
                uploaded=segments_done,
                duration_seconds=int(marker.get("duration_seconds") or 0),
                thumbnail_key=marker.get("thumbnail_key"),
                reason=str(marker.get("reason") or "telegram flood wait"),
            )
        elif outcome == "flood":
            return False, retry_after
        # "fail": de chu ky sau thu lai, khong ghi de marker

    # segments_done gom ca segment DA upload tu truoc (file khong con tren
    # dia), nen dieu kien dung la: khong con segment nao tren dia nam ngoai
    # danh sach da upload.
    if any(seg not in segments_done for seg in local_segs):
        return False, 0.0

    # Moi segment tren dia da upload xong — day manifest cuoi cung, ro rang
    # index.m3u8 phai di sau cung (chinh la diem kien lam ban ghi "ton tai").
    playlist = os.path.join(sdir, "index.m3u8")
    if not marker.get("manifest_uploaded"):
        if not os.path.isfile(playlist):
            # Khong co manifest tren dia VA chua tung upload duoc: khong cach
            # nao bien segment thanh ban ghi duoc. Chot failed ro rang thay vi
            # giu marker cho sweeper thu mai mai; segment da tren Telegram van
            # con row TelegramObject de trace thu cong neu can.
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
            except Exception:
                pass
            return True, 0.0
        try:
            with open(playlist, "r", encoding="utf-8") as fh:
                manifest_content = fh.read()
            res = await client.post(
                "/api/v1/nodes/upload-manifest",
                data={"session_id": session_id, "manifest_content": manifest_content},
                timeout=60.0,
            )
        except Exception:
            return False, 0.0
        if res.status_code == 429:
            try:
                detail = res.json().get("detail") or {}
                retry_after = float(detail.get("retry_after") or 0.0) if isinstance(detail, dict) else 0.0
            except Exception:
                retry_after = 0.0
            return False, retry_after
        if res.status_code != 200:
            return False, 0.0
        marker["manifest_uploaded"] = True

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
    except Exception:
        return False, 0.0
    if res.status_code == 429:
        try:
            detail = res.json().get("detail") or {}
            retry_after = float(detail.get("retry_after") or 0.0) if isinstance(detail, dict) else 0.0
        except Exception:
            retry_after = 0.0
        return False, retry_after
    if res.status_code == 200:
        log.info("retained_session_flushed", session_id=session_id, segments=len(segments_done), size_bytes=total_bytes)
        return True, 0.0
    return False, 0.0


def _extract_candidates_from_stream_url_data(stream_data: dict[str, Any]) -> list[dict[str, Any]]:
    """Trích xuất danh sách candidate stream URLs từ dữ liệu stream của TikTok (hỗ trợ cả live_core_sdk_data)."""
    candidates: list[dict[str, Any]] = []
    if not isinstance(stream_data, dict):
        return candidates

    # 1. Flat FLV map (ưu tiên FLV vì chống drop và immune to 404 EOF gating)
    flv_map = stream_data.get("flv_pull_url")
    if isinstance(flv_map, dict):
        for flv_url in flv_map.values():
            if flv_url and isinstance(flv_url, str):
                candidates.append({"url": flv_url, "protocol": "flv"})

    # 2. Flat HLS URL
    hls_url = stream_data.get("hls_pull_url")
    if hls_url and isinstance(hls_url, str):
        candidates.append({"url": hls_url, "protocol": "hls"})

    # 3. Nested SDK pull data: live_core_sdk_data.pull_data.stream_data (JSON-encoded string)
    # Hầu hết các luồng live TikTok hiện đại đặt URLs ở đây
    sdk = (stream_data.get("live_core_sdk_data") or {}).get("pull_data") or {}
    raw = sdk.get("stream_data")
    if isinstance(raw, str) and raw.strip():
        try:
            blob = json.loads(raw).get("data") or {}
            if isinstance(blob, dict):
                for _qkey, entry in blob.items():
                    main = (entry or {}).get("main") or {}
                    flv = main.get("flv")
                    hls = main.get("hls")
                    if flv and isinstance(flv, str):
                        candidates.append({"url": flv, "protocol": "flv"})
                    if hls and isinstance(hls, str):
                        candidates.append({"url": hls, "protocol": "hls"})
        except Exception:
            pass

    # Khử trùng lặp URL
    seen: set[str] = set()
    unique_candidates: list[dict[str, Any]] = []
    for c in candidates:
        u = c.get("url")
        if u and u not in seen:
            seen.add(u)
            unique_candidates.append(c)

    return unique_candidates


async def _resolve_tiktok_direct(
    client: httpx.AsyncClient, username: str, room_id: str | None
) -> tuple[list[dict[str, Any]], str | None]:
    """Tự giải quyết URL stream trực tiếp trên Edge Node khi Master không cấp được URL.

    Tận dụng IP sạch của Edge Node (Oracle Cloud / GCP) không bị WAF/rate-limit.
    """
    candidates: list[dict[str, Any]] = []
    resolved_room_id = room_id
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ref = "https://www.tiktok.com/"
    headers = {"User-Agent": ua, "Referer": ref}

    # B1: Nếu đã có room_id -> gọi thẳng webcast/room/info
    if resolved_room_id:
        try:
            res = await client.get(
                f"https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id={resolved_room_id}",
                headers=headers,
                timeout=10.0,
            )
            if res.status_code == 200:
                data = res.json().get("data") or {}
                stream_data = data.get("stream_url") or {}
                cands = _extract_candidates_from_stream_url_data(stream_data)
                if cands:
                    return cands, resolved_room_id
        except Exception as err:
            log.debug("direct_webcast_info_error", error=str(err))

    # B2: Nếu chưa có candidates hoặc chưa có room_id -> gọi API app/web live của TikTok theo username
    clean_user = username.lstrip("@").strip()
    if clean_user:
        try:
            res = await client.get(
                f"https://www.tiktok.com/api-live/user/room/?aid=1988&sourceType=54&uniqueId={clean_user}",
                headers=headers,
                timeout=10.0,
            )
            if res.status_code == 200:
                data = res.json().get("data") or {}
                new_room = (data.get("user") or {}).get("roomId") or (data.get("liveRoom") or {}).get("roomId")
                if new_room and str(new_room) not in ("0", ""):
                    resolved_room_id = str(new_room)
                    # Gọi tiếp webcast với room_id mới này
                    info_res = await client.get(
                        f"https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id={resolved_room_id}",
                        headers=headers,
                        timeout=10.0,
                    )
                    if info_res.status_code == 200:
                        stream_data = (info_res.json().get("data") or {}).get("stream_url") or {}
                        cands = _extract_candidates_from_stream_url_data(stream_data)
                        if cands:
                            return cands, resolved_room_id
                # Nếu API trả về sẵn streamUrl trực tiếp
                live_room = data.get("liveRoom") or {}
                if live_room.get("streamUrl"):
                    cands = _extract_candidates_from_stream_url_data(live_room["streamUrl"])
                    if cands:
                        return cands, resolved_room_id
        except Exception as err:
            log.debug("direct_api_live_user_room_error", error=str(err))

    # B3: Fallback scrape HTML từ trang @username/live hoặc profile
    if not candidates and clean_user:
        urls_to_try = [
            f"https://www.tiktok.com/@{clean_user}/live",
            f"https://www.tiktok.com/@{clean_user}",
        ]
        room_regexes = (
            re.compile(r'["\']roomId["\']:\s*["\']?(\d{6,})["\']?'),
            re.compile(r'["\']room_id["\']:\s*["\']?(\d{6,})["\']?'),
            re.compile(r'room_id=(\d{6,})'),
            re.compile(r'roomId=(\d{6,})'),
            re.compile(r'/live/(\d{15,})'),
            re.compile(r'live\.tiktok\.com/(\d{15,})'),
        )
        for url in urls_to_try:
            try:
                res = await client.get(url, headers=headers, timeout=12.0)
                if res.status_code == 200:
                    html = res.text
                    # Thử trích xuất từ script JSON nếu có (__UNIVERSAL_DATA_FOR_REHYDRATION__ hoặc SIGI_STATE)
                    for script_match in re.finditer(r'<script[^>]*>(.*?)</script>', html, re.DOTALL):
                        s_text = script_match.group(1).strip()
                        if "streamData" in s_text or "liveRoom" in s_text:
                            try:
                                json_data = json.loads(s_text)
                                # Tìm kiếm stream_url lồng nhau trong JSON
                                def _search_stream(obj: Any) -> dict[str, Any] | None:
                                    if isinstance(obj, dict):
                                        if "stream_url" in obj and isinstance(obj["stream_url"], dict):
                                            return obj["stream_url"]
                                        if "streamUrl" in obj and isinstance(obj["streamUrl"], (dict, str)):
                                            return obj["streamUrl"]
                                        for v in obj.values():
                                            f = _search_stream(v)
                                            if f:
                                                return f
                                    elif isinstance(obj, list):
                                        for it in obj:
                                            f = _search_stream(it)
                                            if f:
                                                return f
                                    return None
                                s_found = _search_stream(json_data)
                                if s_found:
                                    cands = _extract_candidates_from_stream_url_data(s_found)
                                    if cands:
                                        return cands, resolved_room_id
                            except Exception:
                                pass

                    extracted_id = None
                    for pat in room_regexes:
                        m = pat.search(html)
                        if m and m.group(1) not in ("0", ""):
                            extracted_id = m.group(1)
                            break
                    if extracted_id:
                        resolved_room_id = extracted_id
                        info_res = await client.get(
                            f"https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id={resolved_room_id}",
                            headers=headers,
                            timeout=10.0,
                        )
                        if info_res.status_code == 200:
                            stream_data = (info_res.json().get("data") or {}).get("stream_url") or {}
                            cands = _extract_candidates_from_stream_url_data(stream_data)
                            if cands:
                                return cands, resolved_room_id
                        break
            except Exception as err:
                log.debug("direct_scrape_live_html_error", url=url, error=str(err))

    return candidates, resolved_room_id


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
        # Cua so flood wait dung chung cho sweeper (monotonic), goi boi cac
        # job ghi hinh khi chung cham 429 tu master.
        self._sweeper_flood_until = 0.0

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

    def _detect_geo(self) -> dict[str, Any]:
        """Auto-detects public IP, ISP, country and city safely."""
        import json
        import urllib.request

        # 1. Try GCP metadata if running on Google Cloud
        try:
            req = urllib.request.Request(
                "http://metadata.google.internal/computeMetadata/v1/instance/zone",
                headers={"Metadata-Flavor": "Google"},
            )
            with urllib.request.urlopen(req, timeout=1.0) as resp:
                zone_str = resp.read().decode("utf-8").strip().split("/")[-1]
                if "asia-southeast1" in zone_str:
                    return {"country": "Singapore", "country_code": "SG", "city": "Singapore", "isp": "Google Cloud", "zone": zone_str}
                elif "us-" in zone_str:
                    return {"country": "United States", "country_code": "US", "city": "USA", "isp": "Google Cloud", "zone": zone_str}
                elif "europe-" in zone_str:
                    return {"country": "Europe", "country_code": "EU", "city": "Europe", "isp": "Google Cloud", "zone": zone_str}
        except Exception:
            pass

        # 2. Try fast public IP geo APIs
        endpoints = [
            ("http://ip-api.com/json/?fields=status,country,countryCode,city,query,org", "ip-api"),
            ("https://ifconfig.co/json", "ifconfig"),
        ]
        for ep, ep_type in endpoints:
            try:
                req = urllib.request.Request(ep, headers={"User-Agent": "curl/7.81.0"})
                with urllib.request.urlopen(req, timeout=2.5) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                    if ep_type == "ip-api" and data.get("status") == "success":
                        return {
                            "country": data.get("country"),
                            "country_code": data.get("countryCode"),
                            "city": data.get("city"),
                            "ip": data.get("query"),
                            "isp": data.get("org") or "Cloud VPS",
                        }
                    elif ep_type == "ifconfig" and "country_iso" in data:
                        return {
                            "country": data.get("country"),
                            "country_code": data.get("country_iso"),
                            "city": data.get("city"),
                            "ip": data.get("ip"),
                            "isp": data.get("asn_org") or "Cloud VPS",
                        }
            except Exception:
                continue

        return {"country": "Unknown", "country_code": self.region.upper(), "city": "Cloud", "ip": None, "isp": "Cloud VPS"}

    def get_hardware_system_info(self) -> dict[str, Any]:
        """Collects comprehensive hardware, real host OS, uptime & geographic specs."""
        # 1. CPU info from /proc/cpuinfo
        cpu_model = "Virtual CPU"
        cpu_cores = os.cpu_count() or 1
        cpu_arch = platform.machine() or "x86_64"

        if os.path.exists("/proc/cpuinfo"):
            try:
                with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if line.strip().startswith("model name"):
                            cpu_model = line.split(":", 1)[1].strip()
                            break
            except Exception:
                pass
        elif platform.processor():
            cpu_model = platform.processor()

        # 2. RAM & Swap info from /proc/meminfo or psutil
        total_ram_gb = 1.0
        avail_ram_gb = 0.5
        total_swap_gb = 0.0
        free_swap_gb = 0.0

        if os.path.exists("/proc/meminfo"):
            try:
                with open("/proc/meminfo", "r") as f:
                    mem_data = {}
                    for line in f:
                        parts = line.split(":")
                        if len(parts) == 2:
                            mem_data[parts[0].strip()] = int(parts[1].split()[0])
                    total_kb = mem_data.get("MemTotal", 1024 * 1024)
                    avail_kb = mem_data.get("MemAvailable", total_kb // 2)
                    swap_total_kb = mem_data.get("SwapTotal", 0)
                    swap_free_kb = mem_data.get("SwapFree", 0)

                    total_ram_gb = round(total_kb / (1024 * 1024), 2)
                    avail_ram_gb = round(avail_kb / (1024 * 1024), 2)
                    total_swap_gb = round(swap_total_kb / (1024 * 1024), 2)
                    free_swap_gb = round(swap_free_kb / (1024 * 1024), 2)
            except Exception:
                pass
        elif psutil:
            try:
                vm = psutil.virtual_memory()
                total_ram_gb = round(vm.total / (1024**3), 2)
                avail_ram_gb = round(vm.available / (1024**3), 2)
                sm = psutil.swap_memory()
                total_swap_gb = round(sm.total / (1024**3), 2)
                free_swap_gb = round(sm.free / (1024**3), 2)
            except Exception:
                pass

        used_ram_gb = round(max(0.0, total_ram_gb - avail_ram_gb), 2)
        used_swap_gb = round(max(0.0, total_swap_gb - free_swap_gb), 2)
        ram_percent = round((used_ram_gb / total_ram_gb) * 100.0, 1) if total_ram_gb > 0 else 0.0

        # 3. Disk info
        total_disk_gb = 30.0
        free_disk_gb = 20.0
        try:
            usage = shutil.disk_usage(SCRATCH_DIR)
            total_disk_gb = round(usage.total / (1024**3), 2)
            free_disk_gb = round(usage.free / (1024**3), 2)
        except Exception:
            pass
        used_disk_gb = round(max(0.0, total_disk_gb - free_disk_gb), 2)
        disk_percent = round((used_disk_gb / total_disk_gb) * 100.0, 1) if total_disk_gb > 0 else 0.0

        # 4. Host OS & Cloud Provider Detection
        kernel_ver = platform.release() or "N/A"
        cloud_provider = "Cloud VPS"
        if "oracle" in kernel_ver.lower():
            cloud_provider = "Oracle Cloud"
        elif "gcp" in kernel_ver.lower():
            cloud_provider = "Google Cloud (GCP)"
        elif "aws" in kernel_ver.lower():
            cloud_provider = "AWS EC2"
        elif "azure" in kernel_ver.lower():
            cloud_provider = "Microsoft Azure"

        host_distro = "Ubuntu 22.04 LTS" if ("oracle" in kernel_ver.lower() or "gcp" in kernel_ver.lower()) else platform.system()
        if os.path.exists("/proc/version"):
            try:
                with open("/proc/version", "r") as f:
                    proc_ver = f.read()
                    if "Ubuntu" in proc_ver:
                        if "22.04" in proc_ver:
                            host_distro = "Ubuntu 22.04.5 LTS"
                        elif "24.04" in proc_ver:
                            host_distro = "Ubuntu 24.04 LTS"
                        elif "20.04" in proc_ver:
                            host_distro = "Ubuntu 20.04 LTS"
                        else:
                            host_distro = "Ubuntu Linux"
                    elif "Debian" in proc_ver:
                        host_distro = "Debian Linux"
            except Exception:
                pass

        container_env = "Docker Container" if os.path.exists("/.dockerenv") else "VPS Native"

        # 5. Runtime & Real Host Uptime (from /proc/uptime)
        python_ver = platform.python_version()
        ffmpeg_ver = "ffmpeg 7.x"
        try:
            import subprocess
            res = subprocess.run(["ffmpeg", "-version"], capture_output=True, text=True, timeout=2.0)
            if res.returncode == 0:
                first_line = res.stdout.strip().split("\n")[0]
                ffmpeg_ver = first_line[:50]
        except Exception:
            pass

        uptime_secs = 0
        uptime_human = "N/A"
        if os.path.exists("/proc/uptime"):
            try:
                with open("/proc/uptime", "r") as f:
                    uptime_secs = int(float(f.readline().split()[0]))
                    weeks = uptime_secs // (86400 * 7)
                    rem_days = (uptime_secs % (86400 * 7)) // 86400
                    days = uptime_secs // 86400
                    hrs = (uptime_secs % 86400) // 3600
                    mins = (uptime_secs % 3600) // 60

                    if weeks > 0:
                        uptime_human = f"{weeks}w {rem_days}d {hrs}h"
                    elif days > 0:
                        uptime_human = f"{days}d {hrs}h {mins}m"
                    else:
                        uptime_human = f"{hrs}h {mins}m"
            except Exception:
                pass

        # 6. Geo & Location info
        geo_info = self._detect_geo()

        # Auto-align region if still on default
        if geo_info.get("country_code") and (not self.region or self.region.lower() in ("default", "global")):
            self.region = geo_info["country_code"].lower()

        metrics = self.get_system_telemetry()

        return {
            "cpu": {
                "model": cpu_model,
                "cores": cpu_cores,
                "logical_cores": cpu_cores,
                "threads": cpu_cores,
                "architecture": cpu_arch,
                "arch": cpu_arch,
                "cpu_percent": metrics.get("cpu", 0.0),
            },
            "memory": {
                "total_gb": total_ram_gb,
                "available_gb": avail_ram_gb,
                "used_gb": used_ram_gb,
                "percent": metrics.get("mem", ram_percent),
                "swap_total_gb": total_swap_gb,
                "swap_used_gb": used_swap_gb,
                "swap_free_gb": free_swap_gb,
            },
            "disk": {
                "total_gb": total_disk_gb,
                "free_gb": free_disk_gb,
                "used_gb": used_disk_gb,
                "scratch_dir": SCRATCH_DIR,
                "percent": disk_percent,
            },
            "os": {
                "distro": f"{host_distro} ({cloud_provider})",
                "host_os": host_distro,
                "kernel": kernel_ver,
                "cloud_provider": cloud_provider,
                "is_container": True,
                "environment": container_env,
            },
            "runtime": {
                "uptime_seconds": uptime_secs,
                "uptime_human": uptime_human,
                "python_version": f"Python {python_ver}",
                "ffmpeg_version": ffmpeg_ver,
                "node_agent_version": "1.0.0",
            },
            "geo": geo_info,
        }

    async def register(self) -> bool:
        """Registers node with Master Control Plane."""
        client = self._get_client()
        # Thu thap system_info TRUOC khi dung payload: ham nay co the tu-align
        # self.region theo geo detect (khi region la "default"/"global"), nen
        # phai chay truoc de region gui di la gia tri da align.
        system_info = self.get_hardware_system_info()
        payload = {
            "node_name": self.node_name,
            "hostname": socket.gethostname(),
            "region": self.region,
            "max_slots": self.max_slots,
            "version": "1.0.0",
            "auth_token": self.token,
            "system_info": system_info,
        }
        try:
            res = await client.post("/api/v1/nodes/register", json=payload)
            if res.status_code == 200:
                issued = res.json().get("worker_token")
                if issued:
                    self.token = issued
                    # Continue with the one-time node credential; the shared bootstrap
                    # secret is never used for operational calls after registration.
                    client.headers["x-node-auth"] = issued
                log.info("edge_node_registered_success", node_name=self.node_name, master=self.master_url)
                return True
            if res.status_code == 401:
                log.error(
                    "edge_node_auth_unauthorized",
                    node_name=self.node_name,
                    hint="WORKER_AUTH_TOKEN must be the unexpired token issued specifically for this node",
                )
            elif res.status_code in (502, 503, 504):
                log.warning(
                    "edge_node_register_waiting_for_master",
                    status_code=res.status_code,
                    message="Master server is deploying or temporarily unreachable behind reverse proxy",
                )
            else:
                # Avoid dumping raw HTML error pages into JSON logs
                is_html = res.text.strip().startswith("<") or "html" in res.headers.get("content-type", "").lower()
                detail = f"HTTP {res.status_code} ({res.reason_phrase})" if is_html else res.text[:200]
                log.error("edge_node_register_failed", status_code=res.status_code, detail=detail)
            return False
        except Exception as exc:
            log.error("edge_node_register_connection_error", error=str(exc))
            return False

    async def heartbeat_loop(self) -> None:
        """Continuously reports CPU, RAM, Disk and active session IDs."""
        client = self._get_client()
        hb_tick = 0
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
                # Gửi kèm system_info định kỳ mỗi 6 nhịp (khoảng 60s) hoặc nhịp đầu.
                # get_hardware_system_info chạy I/O ĐỒNG BỘ tốn tới ~8s (urllib geo
                # detect 1+2.5+2.5s + subprocess ffmpeg -version 2s): chạy thẳng
                # trong coroutine này sẽ chặn event loop của edge worker — nơi
                # ffmpeg supervision và các upload segment đang sống — mỗi phút
                # một lần. Đẩy xuống thread để loop luôn thoáng.
                if hb_tick % 6 == 0:
                    payload["system_info"] = await asyncio.to_thread(
                        self.get_hardware_system_info
                    )
                hb_tick += 1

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

            # 2. Run FFmpeg remux directly from playlist with real-time progress reporting
            headers_str = f"x-node-auth: {self.token}\r\n" if self.token else ""
            ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"

            cmd = [
                "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "warning",
                "-progress", "pipe:1", "-nostats",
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
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )

            last_report = 0.0
            while True:
                line_bytes = await proc.stdout.readline()
                if not line_bytes:
                    break
                line = line_bytes.decode("utf-8", "replace").strip()
                if line.startswith("out_time_ms="):
                    val = line.split("=", 1)[1].strip()
                    if val != "N/A":
                        try:
                            secs = float(val) / 1000000.0
                            now_m = time.monotonic()
                            if now_m - last_report >= 1.5:
                                last_report = now_m
                                await client.post(
                                    "/api/v1/nodes/report-export-progress",
                                    json={"job_id": job_id, "out_time_seconds": secs, "phase": "remuxing"},
                                )
                        except (ValueError, httpx.HTTPError) as exc:
                            log.debug("edge.export_progress_report_failed", job_id=job_id, error=str(exc))
                        except Exception as exc:
                            log.warning("edge.export_progress_unexpected_error", job_id=job_id, error=str(exc))

            await proc.wait()

            if proc.returncode != 0 or not os.path.exists(out_mp4):
                # Fallback: re-encode audio if copy failed
                cmd_fallback = [
                    "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "warning",
                    "-progress", "pipe:1", "-nostats",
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
                proc = await asyncio.create_subprocess_exec(
                    *cmd_fallback,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                while True:
                    line_bytes = await proc.stdout.readline()
                    if not line_bytes:
                        break
                    line = line_bytes.decode("utf-8", "replace").strip()
                    if line.startswith("out_time_ms="):
                        val = line.split("=", 1)[1].strip()
                        if val != "N/A":
                            try:
                                secs = float(val) / 1000000.0
                                now_m = time.monotonic()
                                if now_m - last_report >= 1.5:
                                    last_report = now_m
                                    await client.post(
                                        "/api/v1/nodes/report-export-progress",
                                        json={"job_id": job_id, "out_time_seconds": secs, "phase": "remuxing"},
                                    )
                            except (ValueError, httpx.HTTPError) as exc:
                                log.debug("edge.export_fallback_progress_report_failed", job_id=job_id, error=str(exc))
                            except Exception as exc:
                                log.warning("edge.export_fallback_progress_unexpected_error", job_id=job_id, error=str(exc))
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
        room_id = session_data.get("room_id")
        platform_str = session_data.get("platform", "tiktok")
        client = self._get_client()
        log.info("starting_recording_job", session_id=session_id, target=username, room_id=room_id)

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

            # 2. Build candidate stream URLs: Master candidate list -> Direct Webcast API -> Cloudflare Worker
            candidates: list[dict[str, Any]] = []

            # A. Candidates provided directly by Master Control Plane
            if session_data.get("stream_urls"):
                for entry in session_data["stream_urls"]:
                    if isinstance(entry, dict) and entry.get("url"):
                        candidates.append(entry)
            elif session_data.get("stream_url"):
                candidates.append({"url": session_data["stream_url"], "protocol": "hls" if ".m3u8" in session_data["stream_url"] else "flv"})

            # B. Direct TikTok Webcast & API live query on Edge Node (using clean datacenter IP)
            if not candidates and (platform_str == "tiktok" or not platform_str):
                direct_cands, new_room_id = await _resolve_tiktok_direct(client, username, room_id)
                if direct_cands:
                    candidates.extend(direct_cands)
                    if new_room_id and not room_id:
                        room_id = new_room_id
                    log.info("direct_edge_resolution_succeeded", session_id=session_id, count=len(candidates), room_id=room_id)

            # C. Cloudflare Worker Edge Resolver fallback (chi khi cau hinh)
            if not candidates and RESOLVER_URL:
                resolver_url = f"{RESOLVER_URL.rstrip('/')}/?username={username}"
                try:
                    res = await client.get(resolver_url, timeout=15.0)
                    if res.status_code == 200:
                        worker_stream_url = res.json().get("stream_url")
                        if worker_stream_url:
                            candidates.append({
                                "url": worker_stream_url,
                                "protocol": "hls" if ".m3u8" in worker_stream_url else "flv",
                            })
                except Exception as exc:
                    log.warning("resolve_stream_url_error", error=str(exc))

            if not candidates:
                # Khong raise: van di vao vong spawn ben duoi — refresh-stream
                # co the cap URL sau vai giay (resolve that bai tai thoi diem
                # claim thuong chi la tam thoi, khong phai live da ket thuc).
                log.warning("initial_candidates_empty", session_id=session_id, target=username)

            # Prioritize FLV over HLS for rock-solid zero-404 ingestion
            candidates.sort(key=lambda c: 0 if c.get("protocol") == "flv" or ".flv" in c.get("url", "") else 1)
            log.info("stream_candidates_ready", session_id=session_id, count=len(candidates))

            # 3+4. Vong spawn/supervise co RESPAWN: khi CDN ngat luong giua live
            # (404/IO error — quan sat that: live chay ~2 phut la dut), thay vi
            # ket thuc session (ban ghi bi vue thanh manh ngan + hở giua cac
            # manh), edge xin master cap URL moi (refresh-stream) va spawn lai
            # ffmpeg NGOAI CUNG session voi so segment tiep tuc; playlist
            # append_list + discont_start nen player van phat lien mạch.
            # Ket thuc session khi: stop_requested, master bao is_live=False,
            # hoac _MAX_FAILED_SPAWNS lan spawn lien tiep khong ra segment.
            ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
            ref = "https://www.tiktok.com/"
            headers_str = f"User-Agent: {ua}\r\nReferer: {ref}\r\n"
            recorded_seconds = 4
            uploaded_segments: set[str] = set()
            # name -> size cua tung segment DA upload: sweeper can de cong don
            # file_size_bytes khi flush phan retained sau nay.
            uploaded_sizes: dict[str, int] = {}
            thumbnail_key = None
            total_bytes = 0
            # Monotonic timestamp: den thoi diem nay moi duoc thu upload lai.
            # 0 = khong co flood; khi Telegram tra 429 thi duoc push tuong lai.
            flood_until = 0.0
            failed_urls: set[str] = set()
            known_segs: set[str] = set()
            next_start = 0
            failed_spawns = 0
            respawns = 0
            stopped = False
            proc = None

            def _disk_segs() -> list[str]:
                try:
                    return sorted(f for f in os.listdir(sdir) if _SEG_RE.match(f))
                except OSError:
                    return []

            async def _refresh_candidates() -> tuple[list[dict[str, Any]] | None, bool | None]:
                """Xin master cap lai stream URL + live status cho session dang ghi."""
                cands: list[dict[str, Any]] = []
                live: bool | None = None
                try:
                    res = await client.post(
                        "/api/v1/nodes/refresh-stream",
                        json={"node_name": self.node_name, "session_id": session_id},
                        timeout=20.0,
                    )
                    if res.status_code == 200:
                        data = res.json()
                        cands = [c for c in (data.get("candidates") or []) if isinstance(c, dict) and c.get("url")]
                        live = data.get("is_live")
                    else:
                        log.warning("refresh_stream_rejected", session_id=session_id, status=res.status_code)
                except Exception as exc:
                    log.warning("refresh_stream_error", session_id=session_id, error=str(exc))

                # Neu Master khong cap duoc URL nhung luong chua offline (live != False): Edge node tu resolve truc tiep!
                if not cands and live is not False and (platform_str == "tiktok" or not platform_str):
                    direct_cands, _ = await _resolve_tiktok_direct(client, username, room_id)
                    if direct_cands:
                        cands = direct_cands
                        live = True
                        log.info("refresh_stream_direct_recovered", session_id=session_id, count=len(cands))

                return cands, (bool(live) if live is not None else None)

            async def _upload_seg(seg_filename: str) -> bool:
                nonlocal total_bytes, thumbnail_key, flood_until
                seg_file = os.path.join(sdir, seg_filename)
                if not os.path.exists(seg_file):
                    return False
                # Dang trong cua so flood wait: khong gui bat cu gi, cho ffmpeg
                # ghi tiep. Segment con tren dia se duoc don o chu ky sau.
                if time.monotonic() < flood_until:
                    return False
                seg_size = os.path.getsize(seg_file)
                try:
                    # If thumbnail not yet extracted, grab frame from this segment
                    if not thumbnail_key:
                        thumb_file = os.path.join(sdir, "thumb.jpg")
                        try:
                            # Trích xuất 1 khung hình từ segment: thử ở 0.5s trước, nếu fail fallback lấy frame đầu tiên
                            t_proc = await asyncio.create_subprocess_exec(
                                "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
                                "-ss", "0.5", "-i", seg_file, "-frames:v", "1", "-q:v", "2", thumb_file,
                                stdout=asyncio.subprocess.DEVNULL,
                                stderr=asyncio.subprocess.DEVNULL,
                            )
                            await t_proc.wait()
                            if not os.path.exists(thumb_file) or os.path.getsize(thumb_file) == 0:
                                t_proc_fb = await asyncio.create_subprocess_exec(
                                    "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
                                    "-i", seg_file, "-frames:v", "1", "-q:v", "2", thumb_file,
                                    stdout=asyncio.subprocess.DEVNULL,
                                    stderr=asyncio.subprocess.DEVNULL,
                                )
                                await t_proc_fb.wait()

                            if os.path.exists(thumb_file) and os.path.getsize(thumb_file) > 0:
                                with open(thumb_file, "rb") as tf:
                                    await client.post(
                                        "/api/v1/nodes/upload-segment",
                                        data={"session_id": session_id, "filename": "thumb.jpg"},
                                        files={"file": ("thumb.jpg", tf, "image/jpeg")},
                                        timeout=30.0,
                                    )
                                thumbnail_key = f"{session_id}/thumb.jpg"
                                log.info("thumbnail_extracted_and_uploaded", session_id=session_id, seg=seg_filename)
                            if os.path.exists(thumb_file):
                                os.unlink(thumb_file)
                        except Exception as t_err:
                            log.warning("thumbnail_error", error=str(t_err))

                    # Upload .ts segment to Master Telegram Storage
                    outcome, retry_after = await _post_segment(client, session_id, seg_file, seg_filename)
                    if outcome == "ok":
                        uploaded_segments.add(seg_filename)
                        uploaded_sizes[seg_filename] = seg_size
                        total_bytes += seg_size
                        try:
                            os.unlink(seg_file)
                        except OSError:
                            pass
                        return True
                    if outcome == "flood":
                        pause = min(retry_after, _FLOOD_MAX_RESPECT_SECONDS)
                        flood_until = time.monotonic() + pause
                        log.warning(
                            "upload_paused_flood_wait",
                            session_id=session_id,
                            seg=seg_filename,
                            pause_seconds=round(pause, 1),
                        )
                    else:
                        log.warning("realtime_upload_segment_error", seg=seg_filename)
                except Exception as up_err:
                    log.warning("realtime_upload_segment_error", seg=seg_filename, error=str(up_err))
                return False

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
                seg_flags = "append_list+omit_endlist+independent_segments+temp_file"
                if next_start > 0:
                    # Respawn: danh dau DISCONTINUITY de player khong vo timeline
                    seg_flags += "+discont_start"
                cmd = [
                    # KHONG -y: -y co the ep output playlist mo o che độ truncate
                    # va lam mat cac segment cua cac lan spawn truoc khi dung
                    # append_list (supervisor cua recorder master — ban da kiem
                    # chung trong production — cung khong dung -y).
                    "ffmpeg", "-nostdin", "-loglevel", "warning",
                    "-user_agent", ua,
                    "-referer", ref,
                    "-headers", headers_str,
                    "-rw_timeout", "15000000",
                    "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "10",
                ]
                if not is_hls:
                    cmd.extend(["-reconnect_at_eof", "1"])
                cmd.extend([
                    "-i", stream_url,
                    "-c", "copy",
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

                # Cho FFmpeg 4 giay probe: chet som + chua co segment nao = URL chet
                await asyncio.sleep(4.0)
                disk_segs = _disk_segs()
                if proc.returncode is not None and proc.returncode != 0 and not disk_segs:
                    log.warning("candidate_failed_early", url=stream_url[:70], exit_code=proc.returncode)
                    failed_urls.add(stream_url)
                    failed_spawns += 1
                    if failed_spawns >= _MAX_FAILED_SPAWNS:
                        log.warning("spawn_fail_cap_reached", session_id=session_id)
                        break
                    continue

                last_seg_count = len(disk_segs)
                last_seg_progress = time.monotonic()
                while proc.returncode is None:
                    await asyncio.sleep(4.0)
                    recorded_seconds += 4

                    disk_segs = _disk_segs()
                    for f in disk_segs:
                        known_segs.add(f)
                        m = _SEG_RE.match(f)
                        if m:
                            next_start = max(next_start, int(m.group(1)) + 1)

                    # No-data watchdog: khong co segment moi trong 90s = luong chet.
                    if len(disk_segs) > last_seg_count:
                        last_seg_count = len(disk_segs)
                        last_seg_progress = time.monotonic()
                    elif time.monotonic() - last_seg_progress > 90.0:
                        log.warning(
                            "ffmpeg_no_data_watchdog",
                            session_id=session_id,
                            no_data_seconds=90.0,
                            segments_so_far=last_seg_count,
                        )
                        proc.terminate()
                        try:
                            await asyncio.wait_for(proc.wait(), timeout=10.0)
                        except asyncio.TimeoutError:
                            proc.kill()
                            await proc.wait()
                        break

                    # Voi hls_flags temp_file, moi file .ts tren dia la HOAN CHINH
                    # va bat bien (ffmpeg ghi .tmp roi moi rename) — upload ngay.
                    for seg in disk_segs:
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
                            stopped = True
                            proc.terminate()
                            # Cho tien trinh tha hat ngay: khong wait thi
                            # returncode van la None (zombie tren Linux) va phan
                            # bao cao finish-job ben duoi doc sai trang thai.
                            try:
                                await asyncio.wait_for(proc.wait(), timeout=10.0)
                            except asyncio.TimeoutError:
                                proc.kill()
                                await proc.wait()
                            break
                    except Exception as exc:
                        log.warning("report_progress_failed", error=str(exc))

                # Spawn vua roi co sinh duoc segment moi khong?
                new_count = len(known_segs - spawn_known)
                if new_count > 0:
                    failed_spawns = 0
                else:
                    failed_spawns += 1
                    failed_urls.add(stream_url)
                if stopped:
                    break
                if failed_spawns >= _MAX_FAILED_SPAWNS:
                    log.warning(
                        "spawn_fail_cap_reached",
                        session_id=session_id,
                        failed_spawns=failed_spawns,
                    )
                    break

                # Respawn: cap lai URL tu master (dong thoi biet live con khong)
                respawns += 1
                refreshed, is_live_now = await _refresh_candidates()
                if is_live_now is False:
                    log.info("live_ended_by_master", session_id=session_id, respawns=respawns)
                    break
                if refreshed:
                    candidates = refreshed
                await asyncio.sleep(3.0)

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
                        timeout=60.0,
                    )
                except Exception as man_exc:
                    log.warning("upload_manifest_error", error=str(man_exc))

            # 7. Finish recording session: GUARD AGAINST 0 BYTES / EMPTY CAPTURE
            local_segs = sorted(f for f in os.listdir(sdir) if f.endswith(".ts")) if os.path.isdir(sdir) else []
            if len(uploaded_segments) == 0 or total_bytes == 0:
                if local_segs:
                    # FFmpeg DA ghi duoc du lieu nhung chong upload dang do
                    # Telegram flood wait. Xoa scratch tai day la MAT SACH
                    # footage vinh vien — truoc day session failed 0 bytes va
                    # rmtree bien ca buong ghi thanh khoi. Giu nguyen thu muc +
                    # ghi marker: sweeper se flush lai khi Telegram thoat
                    # flood, sau do goi finish-job "finished" de tao RecordingFile.
                    _write_retained_marker(
                        sdir,
                        session_id,
                        self.node_name,
                        uploaded=dict(uploaded_sizes),
                        duration_seconds=recorded_seconds,
                        thumbnail_key=thumbnail_key,
                        reason="telegram flood wait",
                    )
                    log.warning(
                        "recording_footage_retained",
                        session_id=session_id,
                        segments=len(local_segs),
                        bytes=sum(os.path.getsize(os.path.join(sdir, f)) for f in local_segs),
                    )
                    try:
                        await client.post(
                            "/api/v1/nodes/finish-job",
                            json={
                                "session_id": session_id,
                                "node_name": self.node_name,
                                "status": "failed",
                                "error_message": (
                                    f"telegram flood wait: {len(local_segs)} segments retained on"
                                    " node scratch, will be uploaded automatically"
                                ),
                            },
                        )
                    except Exception as f_err:
                        log.warning("finish_job_report_failed", session_id=session_id, error=str(f_err))
                    return
                log.warning("recording_produced_zero_bytes", session_id=session_id)
                await client.post(
                    "/api/v1/nodes/finish-job",
                    json={
                        "session_id": session_id,
                        "node_name": self.node_name,
                        "status": "failed",
                        "error_message": f"FFmpeg exited with code {proc.returncode if proc else 'unknown'}; 0 segments captured",
                    },
                )
            else:
                await client.post(
                    "/api/v1/nodes/finish-job",
                    json={
                        "session_id": session_id,
                        "node_name": self.node_name,
                        "status": "finished",
                        "file_size_bytes": total_bytes,
                        "duration_seconds": recorded_seconds,
                        # Khong bia resolution: truoc day gui cung "1080x1920"
                        # cho moi ban ghi ke ca audio-only/720p. De None thi UI
                        # hien "--" (that) thay vi so lieu sai.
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
                try:
                    await asyncio.wait_for(proc.wait(), timeout=5.0)
                except Exception:
                    proc.kill()
                    try:
                        await proc.wait()
                    except Exception:
                        pass

            async def _cleanup_and_finish() -> None:
                nonlocal flood_until
                remaining_segs = sorted([f for f in os.listdir(sdir) if f.endswith(".ts")]) if os.path.exists(sdir) else []
                for seg in remaining_segs:
                    if 'uploaded_segments' in locals() and seg not in uploaded_segments:
                        seg_path = os.path.join(sdir, seg)
                        if time.monotonic() < flood_until:
                            break  # dang flood: phan con lai de sweeper don
                        outcome, retry_after = await _post_segment(client, session_id, seg_path, seg)
                        if outcome == "ok":
                            uploaded_segments.add(seg)
                            uploaded_sizes[seg] = os.path.getsize(seg_path)
                            try:
                                os.unlink(seg_path)
                            except OSError:
                                pass
                        elif outcome == "flood":
                            flood_until = time.monotonic() + min(retry_after, _FLOOD_MAX_RESPECT_SECONDS)
                            break

                if os.path.exists(out_m3u8):
                    try:
                        with open(out_m3u8, "r", encoding="utf-8") as fh:
                            manifest_content = fh.read()
                        await client.post(
                            "/api/v1/nodes/upload-manifest",
                            data={"session_id": session_id, "manifest_content": manifest_content},
                            timeout=60.0,
                        )
                    except Exception as man_exc:
                        log.warning("cleanup_upload_manifest_failed", session_id=session_id, error=str(man_exc))

                has_data = ('uploaded_segments' in locals() and len(uploaded_segments) > 0 and 'total_bytes' in locals() and total_bytes > 0)
                try:
                    await client.post(
                        "/api/v1/nodes/finish-job",
                        json={
                            "session_id": session_id,
                            "node_name": self.node_name,
                            "status": "finished" if has_data else "failed",
                            "file_size_bytes": total_bytes if 'total_bytes' in locals() else 0,
                            "duration_seconds": recorded_seconds if 'recorded_seconds' in locals() else 0,
                            "storage_key": f"{session_id}/index.m3u8" if has_data else None,
                            "thumbnail_key": thumbnail_key if 'thumbnail_key' in locals() else None,
                            "format": "hls" if has_data else None,
                            "segment_count": len(uploaded_segments) if 'uploaded_segments' in locals() else 0,
                            "error_message": None if has_data else "Cancelled before segments captured",
                        },
                        timeout=15.0,
                    )
                except Exception as f_err:
                    log.warning("finish_job_report_failed", session_id=session_id, error=str(f_err))
                # Dang flood va ffmpeg da ghi duoc segment: giu nguyen scratch
                # (marker cho sweeper) thay vi rmtree mat sach footage.
                local_segs_now = (
                    sorted(f for f in os.listdir(sdir) if f.endswith(".ts"))
                    if os.path.exists(sdir)
                    else []
                )
                if not has_data and local_segs_now and time.monotonic() < flood_until:
                    _write_retained_marker(
                        sdir,
                        session_id,
                        self.node_name,
                        uploaded=dict(uploaded_sizes) if 'uploaded_sizes' in locals() else {},
                        duration_seconds=recorded_seconds if 'recorded_seconds' in locals() else 0,
                        thumbnail_key=thumbnail_key if 'thumbnail_key' in locals() else None,
                        reason="telegram flood wait (cancelled)",
                    )
                    log.warning(
                        "recording_footage_retained", session_id=session_id, segments=len(local_segs_now)
                    )
                    return
                shutil.rmtree(sdir, ignore_errors=True)

            try:
                await asyncio.shield(_cleanup_and_finish())
            except Exception as c_err:
                log.warning("cancel_cleanup_failed", session_id=session_id, error=str(c_err))
        except Exception as exc:
            log.error("recording_job_error", session_id=session_id, error=str(exc))
            if proc and proc.returncode is None:
                proc.terminate()
            try:
                await client.post(
                    "/api/v1/nodes/finish-job",
                    json={
                        "session_id": session_id,
                        "node_name": self.node_name,
                        "status": "failed",
                        "error_message": str(exc),
                    },
                    timeout=15.0,
                )
            except Exception:
                pass
            # Duong loi chung khong biet dang flood hay khong: neu van con
            # cua so flood va co segment tren dia thi giu lai cho sweeper,
            # nguoc lai don sach de scratch khong tich rac vo chu.
            try:
                local_segs_err = (
                    sorted(f for f in os.listdir(sdir) if f.endswith(".ts"))
                    if os.path.isdir(sdir)
                    else []
                )
                if local_segs_err and time.monotonic() < flood_until:
                    _write_retained_marker(
                        sdir,
                        session_id,
                        self.node_name,
                        uploaded=dict(uploaded_sizes),
                        duration_seconds=recorded_seconds,
                        thumbnail_key=thumbnail_key,
                        reason="telegram flood wait (job error)",
                    )
                else:
                    shutil.rmtree(sdir, ignore_errors=True)
            except Exception:  # noqa: BLE001
                pass

    async def retained_sweeper_loop(self) -> None:
        """Don lai cac session bi giu lai tren scratch khi Telegram flood wait.

        Muc dich: khong mat footage. Khi flood ket thuc, moi thu muc co
        ``retained.json`` duoc upload phan con thiet roi finish-job "finished"
        (RecordingFile duoc tao tre hon kha nang cao — UI se hien ban ghi sau
        khi flush xong). Thu muc qua 24h van khong flush duoc bi lua bo de
        dia khong tran, kem log DE LOI nho.
        """
        while self.is_running:
            await asyncio.sleep(120.0)
            if time.monotonic() < self._sweeper_flood_until:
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
                if age > _RETAINED_MAX_AGE_SECONDS:
                    log.error(
                        "retained_session_abandoned",
                        session_id=str(marker.get("session_id")),
                        age_hours=round(age / 3600.0, 1),
                        reason="older than 24h without successful flush; disk reclaim",
                    )
                    shutil.rmtree(sdir, ignore_errors=True)
                    continue
                done, retry_after = await _flush_retained_dir(
                    self._get_client(), self.node_name, sdir
                )
                if done:
                    await asyncio.to_thread(shutil.rmtree, sdir, True)
                elif retry_after > 0:
                    pause = min(retry_after, _FLOOD_MAX_RESPECT_SECONDS)
                    self._sweeper_flood_until = time.monotonic() + pause
                    log.warning(
                        "retained_flush_paused_flood",
                        session_id=str(marker.get("session_id")),
                        pause_seconds=round(pause, 1),
                    )
                    break  # dang flood: dung quet, doi chu ky sau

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
        sweeper_task = asyncio.create_task(self.retained_sweeper_loop())

        try:
            await asyncio.gather(heartbeat_task, claim_task, sweeper_task)
        except asyncio.CancelledError:
            log.info("edge_worker_shutting_down")
        finally:
            # Cancel polling loops first
            heartbeat_task.cancel()
            claim_task.cancel()
            sweeper_task.cancel()
            await asyncio.gather(heartbeat_task, claim_task, sweeper_task, return_exceptions=True)

            # Allow all active recording and export jobs to finalize and report before closing client
            if self.active_jobs:
                log.info("waiting_for_active_jobs_to_finalize", count=len(self.active_jobs))
                for job_task in list(self.active_jobs.values()):
                    if not job_task.done():
                        job_task.cancel()
                await asyncio.gather(*self.active_jobs.values(), return_exceptions=True)

            # Safely close HTTP client after all jobs have finished reporting
            if self._client and not self._client.is_closed:
                await self._client.aclose()


def main() -> None:
    worker = EdgeWorkerNode()
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    run_task: asyncio.Task | None = None

    def _stop() -> None:
        worker.is_running = False
        if run_task and not run_task.done():
            run_task.cancel()

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _stop)
        except NotImplementedError:
            pass

    try:
        run_task = loop.create_task(worker.run())
        loop.run_until_complete(run_task)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        loop.close()


if __name__ == "__main__":
    main()

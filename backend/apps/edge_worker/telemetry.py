"""Host hardware/OS/Geo telemetry helpers for Edge Worker.

Static host attributes (CPU model/cores, OS distro, FFmpeg/Python version, Geo IP)
are detected once per process so 60-second heartbeats never block on external
HTTP metadata lookups or subprocess calls.
"""
from __future__ import annotations

import json
import os
import platform
import shutil
import subprocess
import urllib.request
from typing import Any

from apps.edge_worker.config import SCRATCH_DIR, psutil

_STATIC_CACHE: dict[str, Any] | None = None
_GEO_CACHE: dict[str, Any] | None = None


def _detect_cloud_and_distro() -> tuple[str, str, str, str]:
    kernel_ver = platform.release() or "N/A"
    kl = kernel_ver.lower()
    cloud_provider = "Cloud VPS"
    if "oracle" in kl:
        cloud_provider = "Oracle Cloud"
    elif "gcp" in kl:
        cloud_provider = "Google Cloud (GCP)"
    elif "aws" in kl:
        cloud_provider = "AWS EC2"
    elif "azure" in kl:
        cloud_provider = "Microsoft Azure"

    host_distro = (
        "Ubuntu 22.04 LTS" if ("oracle" in kl or "gcp" in kl) else platform.system()
    )
    if os.path.exists("/proc/version"):
        try:
            with open("/proc/version", encoding="utf-8", errors="ignore") as fh:
                proc_ver = fh.read()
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
        except OSError:
            pass

    container_env = "Docker Container" if os.path.exists("/.dockerenv") else "VPS Native"
    return kernel_ver, cloud_provider, host_distro, container_env


def _detect_ffmpeg_version() -> str:
    try:
        res = subprocess.run(
            ["ffmpeg", "-version"], capture_output=True, text=True, timeout=2.0
        )
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip().splitlines()[0][:50]
    except Exception:  # noqa: BLE001
        pass
    return "ffmpeg 7.x"


def _detect_cpu_model() -> str:
    if os.path.exists("/proc/cpuinfo"):
        try:
            with open("/proc/cpuinfo", encoding="utf-8", errors="ignore") as fh:
                for line in fh:
                    if line.strip().startswith("model name"):
                        return line.split(":", 1)[1].strip()
        except OSError:
            pass
    return platform.processor() or "Virtual CPU"


def detect_geo(region: str) -> dict[str, Any]:
    """Detect public IP/geo once per process with safe cloud/timeout fallbacks."""
    global _GEO_CACHE
    if _GEO_CACHE is not None:
        return dict(_GEO_CACHE)

    try:
        req = urllib.request.Request(
            "http://metadata.google.internal/computeMetadata/v1/instance/zone",
            headers={"Metadata-Flavor": "Google"},
        )
        with urllib.request.urlopen(req, timeout=1.0) as resp:
            zone_str = resp.read().decode("utf-8").strip().split("/")[-1]
            if "asia-southeast1" in zone_str:
                _GEO_CACHE = {
                    "country": "Singapore", "country_code": "SG",
                    "city": "Singapore", "isp": "Google Cloud", "zone": zone_str,
                }
                return dict(_GEO_CACHE)
            if "us-" in zone_str:
                _GEO_CACHE = {
                    "country": "United States", "country_code": "US",
                    "city": "USA", "isp": "Google Cloud", "zone": zone_str,
                }
                return dict(_GEO_CACHE)
            if "europe-" in zone_str:
                _GEO_CACHE = {
                    "country": "Europe", "country_code": "EU",
                    "city": "Europe", "isp": "Google Cloud", "zone": zone_str,
                }
                return dict(_GEO_CACHE)
    except Exception:  # noqa: BLE001
        pass

    endpoints = (
        ("https://ifconfig.co/json", "ifconfig"),
        ("https://ipwho.is/", "ipwho"),
    )
    for ep, ep_type in endpoints:
        try:
            req = urllib.request.Request(ep, headers={"User-Agent": "curl/7.81.0"})
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if ep_type == "ifconfig" and "country_iso" in data:
                _GEO_CACHE = {
                    "country": data.get("country"),
                    "country_code": data.get("country_iso"),
                    "city": data.get("city"),
                    "ip": data.get("ip"),
                    "isp": data.get("asn_org") or "Cloud VPS",
                }
                return dict(_GEO_CACHE)
            if ep_type == "ipwho" and data.get("success") is True:
                conn_info = data.get("connection") or {}
                _GEO_CACHE = {
                    "country": data.get("country"),
                    "country_code": data.get("country_code"),
                    "city": data.get("city"),
                    "ip": data.get("ip"),
                    "isp": conn_info.get("isp") or conn_info.get("org") or "Cloud VPS",
                }
                return dict(_GEO_CACHE)
        except Exception:  # noqa: BLE001
            continue

    _GEO_CACHE = {
        "country": "Unknown",
        "country_code": region.upper(),
        "city": "Cloud",
        "ip": None,
        "isp": "Cloud VPS",
    }
    return dict(_GEO_CACHE)


def _get_static_host_info(region: str) -> dict[str, Any]:
    global _STATIC_CACHE
    if _STATIC_CACHE is None:
        kernel_ver, cloud_provider, host_distro, container_env = _detect_cloud_and_distro()
        _STATIC_CACHE = {
            "cpu_model": _detect_cpu_model(),
            "cpu_cores": os.cpu_count() or 1,
            "cpu_arch": platform.machine() or "x86_64",
            "kernel_ver": kernel_ver,
            "cloud_provider": cloud_provider,
            "host_distro": host_distro,
            "container_env": container_env,
            "python_ver": platform.python_version(),
            "ffmpeg_ver": _detect_ffmpeg_version(),
        }
    return _STATIC_CACHE


def _read_proc_meminfo() -> dict[str, int]:
    mem_data: dict[str, int] = {}
    if not os.path.exists("/proc/meminfo"):
        return mem_data
    try:
        with open("/proc/meminfo", encoding="utf-8", errors="ignore") as fh:
            for line in fh:
                parts = line.split(":")
                if len(parts) == 2:
                    mem_data[parts[0].strip()] = int(parts[1].split()[0])
    except (OSError, ValueError):
        pass
    return mem_data


def _read_host_uptime() -> tuple[int, str]:
    if not os.path.exists("/proc/uptime"):
        return 0, "N/A"
    try:
        with open("/proc/uptime", encoding="utf-8", errors="ignore") as fh:
            uptime_secs = int(float(fh.readline().split()[0]))
    except (OSError, ValueError):
        return 0, "N/A"
    weeks = uptime_secs // (86400 * 7)
    rem_days = (uptime_secs % (86400 * 7)) // 86400
    days = uptime_secs // 86400
    hrs = (uptime_secs % 86400) // 3600
    mins = (uptime_secs % 3600) // 60
    if weeks > 0:
        return uptime_secs, f"{weeks}w {rem_days}d {hrs}h"
    if days > 0:
        return uptime_secs, f"{days}d {hrs}h {mins}m"
    return uptime_secs, f"{hrs}h {mins}m"


def get_system_telemetry(scratch_dir: str = SCRATCH_DIR) -> dict[str, float]:
    """Return dynamic CPU %, RAM %, and free scratch disk GB."""
    if psutil is not None:
        try:
            cpu = psutil.cpu_percent(interval=None)
            mem = psutil.virtual_memory().percent
            disk = shutil.disk_usage(scratch_dir)
            return {
                "cpu": round(cpu, 1),
                "mem": round(mem, 1),
                "disk_free": round(disk.free / (1024**3), 1),
            }
        except Exception:  # noqa: BLE001
            pass

    cpu = 0.0
    mem = 0.0
    disk_free = 10.0

    mem_data = _read_proc_meminfo()
    if mem_data:
        total = max(1, mem_data.get("MemTotal", 1))
        avail = mem_data.get("MemAvailable", total)
        mem = max(0.1, round((1.0 - (avail / total)) * 100.0, 1))

    try:
        if hasattr(os, "getloadavg"):
            load1, _, _ = os.getloadavg()
            cpu_count = os.cpu_count() or 1
            cpu = round(min(100.0, (load1 / cpu_count) * 100.0), 1)
    except OSError:
        pass

    try:
        disk_free = round(shutil.disk_usage(scratch_dir).free / (1024**3), 1)
    except OSError:
        pass

    return {"cpu": round(cpu, 1), "mem": round(mem, 1), "disk_free": round(disk_free, 1)}


def get_hardware_system_info(
    region: str = "default",
    scratch_dir: str = SCRATCH_DIR,
) -> dict[str, Any]:
    """Build full system_info payload using cached static specs and fresh metrics."""
    static = _get_static_host_info(region)

    total_ram_gb, avail_ram_gb, total_swap_gb, free_swap_gb = 1.0, 0.5, 0.0, 0.0
    mem_data = _read_proc_meminfo()
    if mem_data:
        total_kb = mem_data.get("MemTotal", 1024 * 1024)
        avail_kb = mem_data.get("MemAvailable", total_kb // 2)
        swap_total_kb = mem_data.get("SwapTotal", 0)
        swap_free_kb = mem_data.get("SwapFree", 0)
        total_ram_gb = round(total_kb / (1024 * 1024), 2)
        avail_ram_gb = round(avail_kb / (1024 * 1024), 2)
        total_swap_gb = round(swap_total_kb / (1024 * 1024), 2)
        free_swap_gb = round(swap_free_kb / (1024 * 1024), 2)
    elif psutil is not None:
        try:
            vm = psutil.virtual_memory()
            total_ram_gb = round(vm.total / (1024**3), 2)
            avail_ram_gb = round(vm.available / (1024**3), 2)
            sm = psutil.swap_memory()
            total_swap_gb = round(sm.total / (1024**3), 2)
            free_swap_gb = round(sm.free / (1024**3), 2)
        except Exception:  # noqa: BLE001
            pass

    used_ram_gb = round(max(0.0, total_ram_gb - avail_ram_gb), 2)
    used_swap_gb = round(max(0.0, total_swap_gb - free_swap_gb), 2)
    ram_percent = round((used_ram_gb / total_ram_gb) * 100.0, 1) if total_ram_gb > 0 else 0.0

    total_disk_gb, free_disk_gb = 30.0, 20.0
    try:
        usage = shutil.disk_usage(scratch_dir)
        total_disk_gb = round(usage.total / (1024**3), 2)
        free_disk_gb = round(usage.free / (1024**3), 2)
    except OSError:
        pass
    used_disk_gb = round(max(0.0, total_disk_gb - free_disk_gb), 2)
    disk_percent = round((used_disk_gb / total_disk_gb) * 100.0, 1) if total_disk_gb > 0 else 0.0

    uptime_secs, uptime_human = _read_host_uptime()
    geo_info = detect_geo(region)
    metrics = get_system_telemetry(scratch_dir)

    return {
        "cpu": {
            "model": static["cpu_model"],
            "cores": static["cpu_cores"],
            "logical_cores": static["cpu_cores"],
            "threads": static["cpu_cores"],
            "architecture": static["cpu_arch"],
            "arch": static["cpu_arch"],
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
            "scratch_dir": scratch_dir,
            "percent": disk_percent,
        },
        "os": {
            "distro": f"{static['host_distro']} ({static['cloud_provider']})",
            "host_os": static["host_distro"],
            "kernel": static["kernel_ver"],
            "cloud_provider": static["cloud_provider"],
            "is_container": True,
            "environment": static["container_env"],
        },
        "runtime": {
            "uptime_seconds": uptime_secs,
            "uptime_human": uptime_human,
            "python_version": f"Python {static['python_ver']}",
            "ffmpeg_version": static["ffmpeg_ver"],
            "node_agent_version": "1.0.0",
        },
        "geo": geo_info,
    }

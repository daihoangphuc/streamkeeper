"""Regression: /system/status must reuse a short-lived snapshot."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from apps.api.routers import system as system_module


def _settings(ttl: float):
    return SimpleNamespace(env="test", system_status_cache_ttl_seconds=ttl)


def _fixtures(monkeypatch) -> dict:
    calls = {"host": 0, "process": 0, "disks": 0, "cgroup": 0, "db": 0}

    def host():
        calls["host"] += 1
        return (
            system_module.HostOut(platform="p", python_version="3.13", cpu_count=1, cpu_model="x", uptime_seconds=1),
            system_module.CpuOut(percent=1.0, logical_cores=1),
            system_module.MemoryOut(total_mb=1, used_mb=1, available_mb=0, percent=100),
            system_module.SwapOut(total_mb=0, used_mb=0, percent=0),
        )

    def process():
        calls["process"] += 1
        return system_module.ProcessOut(pid=1, uptime_seconds=1, cpu_percent=1, rss_mb=1, vms_mb=1, threads=1)

    def disks(_s):
        calls["disks"] += 1
        return []

    def cgroup():
        calls["cgroup"] += 1
        return system_module.CgroupOut(available=False)

    async def db_status(_user):
        calls["db"] += 1
        return (
            system_module.DatabaseOut(ok=True, latency_ms=1.0, backend="sqlite"),
            system_module.CountsOut(users=1, targets=1, live_targets=0, active_sessions=0, recordings=1),
            system_module.WorkersOut(registered=0, online=0),
        )

    for name, fn in (
        ("_host_info", host), ("_process_info", process), ("_disks", disks),
        ("_cgroup_info", cgroup), ("_database_status", db_status),
    ):
        monkeypatch.setattr(system_module, name, fn)
    monkeypatch.setattr(system_module, "get_settings", lambda: _settings(5.0))
    monkeypatch.setattr(system_module, "_status_cache", None)
    return calls


@pytest.fixture(autouse=True)
def _reset_cache(monkeypatch):
    monkeypatch.setattr(system_module, "_status_cache", None)
    yield
    monkeypatch.setattr(system_module, "_status_cache", None)


@pytest.mark.asyncio
async def test_second_call_uses_cached_snapshot(monkeypatch):
    calls = _fixtures(monkeypatch)
    first = await system_module.system_status(SimpleNamespace())
    second = await system_module.system_status(SimpleNamespace())
    assert first is second
    assert calls == {"host": 1, "process": 1, "disks": 1, "cgroup": 1, "db": 1}


@pytest.mark.asyncio
async def test_cache_expires_after_ttl(monkeypatch):
    calls = _fixtures(monkeypatch)
    monkeypatch.setattr(system_module, "get_settings", lambda: _settings(0.01))
    await system_module.system_status(SimpleNamespace())
    await asyncio.sleep(0.03)
    await system_module.system_status(SimpleNamespace())
    assert calls["host"] == 2
    assert calls["db"] == 2


@pytest.mark.asyncio
async def test_concurrent_misses_compute_once(monkeypatch):
    calls = _fixtures(monkeypatch)
    results = await asyncio.gather(*[system_module.system_status(SimpleNamespace()) for _ in range(8)])
    assert all(r is results[0] for r in results)
    assert calls["host"] == 1
    assert calls["db"] == 1


@pytest.mark.asyncio
async def test_zero_ttl_disables_cache(monkeypatch):
    calls = _fixtures(monkeypatch)
    monkeypatch.setattr(system_module, "get_settings", lambda: _settings(0.0))
    await system_module.system_status(SimpleNamespace())
    await system_module.system_status(SimpleNamespace())
    assert calls["host"] == 2
    assert system_module._status_cache is None

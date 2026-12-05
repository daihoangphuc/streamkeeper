"""EdgeWorkerNode orchestration class: registration, heartbeat, and claim loops."""
from __future__ import annotations

import asyncio
import os
import socket
from typing import Any

import httpx

from apps.edge_worker.config import (
    CLAIM_POLL_INTERVAL,
    ENABLE_DISTRIBUTED_EXPORT,
    HEARTBEAT_INTERVAL,
    MASTER_API_URL,
    MAX_CONCURRENT_SLOTS,
    NODE_NAME,
    NODE_REGION,
    RESOLVER_KEY,
    RESOLVER_URL,
    SCRATCH_DIR,
    WORKER_AUTH_TOKEN,
    log,
)
from apps.edge_worker.exporter import run_export_job as _run_export_job
from apps.edge_worker.recorder import run_recording_job as _run_recording_job
from apps.edge_worker.retained import retained_sweeper_loop as _retained_sweeper_loop
from apps.edge_worker.telemetry import (
    detect_geo,
    get_hardware_system_info,
    get_system_telemetry,
)


class EdgeWorkerNode:
    def __init__(self) -> None:
        self.node_name = NODE_NAME
        self.region = NODE_REGION
        self.max_slots = MAX_CONCURRENT_SLOTS
        self.master_url = MASTER_API_URL
        self.token = WORKER_AUTH_TOKEN
        self.resolver_url = RESOLVER_URL
        self.resolver_key = RESOLVER_KEY
        self._has_local_resolver_url = bool(RESOLVER_URL)
        self.active_jobs: dict[str, asyncio.Task[Any]] = {}
        self.is_running = True
        self._client: httpx.AsyncClient | None = None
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
        return get_system_telemetry(SCRATCH_DIR)

    def _detect_geo(self) -> dict[str, Any]:
        return detect_geo(self.region)

    def get_hardware_system_info(self) -> dict[str, Any]:
        info = get_hardware_system_info(self.region, SCRATCH_DIR)
        geo_code = (info.get("geo") or {}).get("country_code")
        if geo_code and (not self.region or self.region.lower() in ("default", "global")):
            self.region = str(geo_code).lower()
        return info

    async def register(self) -> bool:
        """Register node with Master Control Plane."""
        client = self._get_client()
        system_info = await asyncio.to_thread(self.get_hardware_system_info)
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
                reg_data = res.json()
                issued = reg_data.get("worker_token")
                if issued:
                    self.token = issued
                    client.headers["x-node-auth"] = issued
                master_resolver = str(reg_data.get("resolver_url") or "").strip()
                if not self._has_local_resolver_url and master_resolver:
                    self.resolver_url = master_resolver
                log.info(
                    "edge_node_registered_success",
                    node_name=self.node_name,
                    master=self.master_url,
                    resolver_enabled=bool(self.resolver_url),
                )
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
                is_html = (
                    res.text.strip().startswith("<")
                    or "html" in res.headers.get("content-type", "").lower()
                )
                detail = f"HTTP {res.status_code} ({res.reason_phrase})" if is_html else res.text[:200]
                log.error("edge_node_register_failed", status_code=res.status_code, detail=detail)
            return False
        except Exception as exc:  # noqa: BLE001
            log.error("edge_node_register_connection_error", error=str(exc))
            return False

    async def heartbeat_loop(self) -> None:
        """Report CPU, RAM, Disk, and active session IDs continuously."""
        client = self._get_client()
        hb_tick = 0
        while self.is_running:
            try:
                telemetry = await asyncio.to_thread(self.get_system_telemetry)
                payload: dict[str, Any] = {
                    "node_name": self.node_name,
                    "cpu_usage_pct": telemetry["cpu"],
                    "memory_usage_pct": telemetry["mem"],
                    "disk_free_gb": telemetry["disk_free"],
                    "active_slots": len(self.active_jobs),
                    "active_session_ids": list(self.active_jobs.keys()),
                }
                if hb_tick % 6 == 0:
                    payload["system_info"] = await asyncio.to_thread(self.get_hardware_system_info)
                hb_tick += 1

                res = await client.post("/api/v1/nodes/heartbeat", json=payload)
                if res.status_code == 200:
                    hb_data = res.json()
                    new_slots = hb_data.get("max_slots")
                    if isinstance(new_slots, int) and new_slots > 0 and self.max_slots != new_slots:
                        log.info("sync_max_slots_from_master", old_slots=self.max_slots, new_slots=new_slots)
                        self.max_slots = new_slots
                    if not self._has_local_resolver_url:
                        master_resolver = str(hb_data.get("resolver_url") or "").strip()
                        if master_resolver != self.resolver_url:
                            self.resolver_url = master_resolver
                            log.info(
                                "sync_resolver_url_from_master",
                                resolver_enabled=bool(self.resolver_url),
                            )
            except Exception as exc:  # noqa: BLE001
                log.warning("heartbeat_failed", error=str(exc))
            await asyncio.sleep(HEARTBEAT_INTERVAL)

    async def claim_and_run_loop(self) -> None:
        """Poll master API to claim pending recording sessions (and exports when enabled)."""
        client = self._get_client()
        while self.is_running:
            if len(self.active_jobs) < self.max_slots:
                if ENABLE_DISTRIBUTED_EXPORT:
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
                                task.add_done_callback(
                                    lambda _t, eid=export_id: self.active_jobs.pop(eid, None)
                                )
                                continue
                    except Exception as exc:  # noqa: BLE001
                        log.debug("claim_export_poll_error", error=str(exc))

                try:
                    res = await client.post(
                        "/api/v1/nodes/claim-job",
                        json={"node_name": self.node_name, "region": self.region},
                    )
                    if res.status_code == 200:
                        data = res.json()
                        if data.get("has_job") and "session" in data:
                            sess = data["session"]
                            session_id = sess["id"]
                            log.info(
                                "claimed_job",
                                session_id=session_id,
                                username=sess.get("external_username"),
                            )
                            task = asyncio.create_task(self.run_recording_job(sess))
                            self.active_jobs[session_id] = task
                            task.add_done_callback(
                                lambda _t, sid=session_id: self.active_jobs.pop(sid, None)
                            )
                except Exception as exc:  # noqa: BLE001
                    log.warning("claim_job_poll_error", error=str(exc))
            await asyncio.sleep(CLAIM_POLL_INTERVAL)

    async def run_export_job(self, job_data: dict[str, Any]) -> None:
        await _run_export_job(self, job_data)

    async def run_recording_job(self, session_data: dict[str, Any]) -> None:
        await _run_recording_job(self, session_data)

    async def retained_sweeper_loop(self) -> None:
        await _retained_sweeper_loop(self)

    async def run(self) -> None:
        log.info(
            "starting_edge_worker_daemon",
            node=self.node_name,
            region=self.region,
            master=self.master_url,
        )
        registered = False
        while self.is_running and not registered:
            registered = await self.register()
            if not registered:
                log.warning("retry_register_in_5s")
                await asyncio.sleep(5.0)

        heartbeat_task = asyncio.create_task(self.heartbeat_loop())
        claim_task = asyncio.create_task(self.claim_and_run_loop())
        sweeper_task = asyncio.create_task(self.retained_sweeper_loop())

        try:
            await asyncio.gather(heartbeat_task, claim_task, sweeper_task)
        except asyncio.CancelledError:
            log.info("edge_worker_shutting_down")
            raise
        finally:
            heartbeat_task.cancel()
            claim_task.cancel()
            sweeper_task.cancel()
            await asyncio.gather(heartbeat_task, claim_task, sweeper_task, return_exceptions=True)

            if self.active_jobs:
                log.info("waiting_for_active_jobs_to_finalize", count=len(self.active_jobs))
                for job_task in list(self.active_jobs.values()):
                    if not job_task.done():
                        job_task.cancel()
                await asyncio.gather(*self.active_jobs.values(), return_exceptions=True)

            if self._client and not self._client.is_closed:
                await self._client.aclose()

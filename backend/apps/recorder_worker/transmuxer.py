"""Async Python client & lifecycle manager for the native Rust `streamkeeper-transmuxer`.

In daemon mode (default), a single persistent `streamkeeper-transmuxer daemon`
process handles 30–50+ concurrent FLV/HLS -> MPEG-TS/HLS recording streams over
a Unix Domain Socket (Linux) or loopback TCP (Windows), sharing one Tokio
runtime, one rustls root-certificate store, and one pooled HTTP client
(~8–14 MiB base + ~2–4 MiB per live stream vs ~40 MiB per FFmpeg process).
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import os
import shutil
import tempfile
import uuid
from typing import Any
from weakref import WeakKeyDictionary

from packages.core.logging import get_logger

log = get_logger("recorder.transmuxer")

EXIT_CODE_UNSUPPORTED = 42


def find_transmuxer_binary(settings: Any | None = None) -> str | None:
    """Locate the `streamkeeper-transmuxer` binary if installed."""
    explicit = ""
    if settings is not None:
        explicit = str(getattr(settings, "recorder_transmuxer_bin", "") or "").strip()
    if not explicit:
        explicit = (os.environ.get("RECORDER_TRANSMUXER_BIN") or "").strip()
    if explicit:
        return explicit if os.path.isfile(explicit) else None

    on_path = shutil.which("streamkeeper-transmuxer")
    if on_path:
        return on_path

    default_unix = "/usr/local/bin/streamkeeper-transmuxer"
    if os.path.isfile(default_unix):
        return default_unix
    return None


def should_use_rust_transmuxer(settings: Any | None = None) -> bool:
    """Return True when the native Rust transmuxer should handle HLS capture."""
    engine = "auto"
    if settings is not None:
        engine = str(getattr(settings, "recorder_engine", "auto") or "auto").strip().lower()
    if engine == "ffmpeg":
        return False
    return find_transmuxer_binary(settings) is not None


class TransmuxerStreamHandle:
    """Process-compatible handle for a stream running inside the Rust daemon.

    Matches the `asyncio.subprocess.Process` surface used by `_supervise_segment`
    and `supervisor.terminate`: `.pid`, `.returncode`, `await .wait()`, `.terminate()`,
    `.kill()`, plus `await .stop_graceful()`.
    """

    def __init__(
        self,
        daemon: TransmuxerDaemonClient,
        job_id: str,
        pid: int | None,
    ) -> None:
        self._daemon = daemon
        self.job_id = job_id
        self.pid = pid
        self.returncode: int | None = None
        self.reason: str | None = None
        self.segments_written: int = 0
        self.resolution: str | None = None
        self.video_codec: str | None = None
        self.audio_codec: str | None = None
        self.error: str | None = None
        self.engine = "rust"
        self._wait_task: asyncio.Task[int] = asyncio.create_task(self._wait_remote())
        self._stop_tasks: set[asyncio.Task[Any]] = set()

    async def _wait_remote(self) -> int:
        try:
            resp = await self._daemon.rpc({"cmd": "wait", "id": self.job_id}, timeout=None)
            self.returncode = int(resp.get("exit_code", 0))
            self.reason = resp.get("reason")
            self.segments_written = int(resp.get("segments_written", 0))
            self.resolution = resp.get("resolution")
            self.video_codec = resp.get("video_codec")
            self.audio_codec = resp.get("audio_codec")
            self.error = resp.get("error")
            return self.returncode
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            self.returncode = 1
            self.reason = "daemon_disconnected"
            self.error = str(exc)
            return 1

    async def wait(self) -> int:
        if self.returncode is not None:
            return self.returncode
        return await asyncio.shield(self._wait_task)

    def _fire_stop(self) -> None:
        if self.returncode is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(self._daemon.stop_job(self.job_id))
        self._stop_tasks.add(task)
        task.add_done_callback(self._stop_tasks.discard)

    def terminate(self) -> None:
        self._fire_stop()

    def kill(self) -> None:
        self._fire_stop()

    async def stop_graceful(self, timeout: float = 4.0) -> None:
        if self.returncode is not None:
            return
        await self._daemon.stop_job(self.job_id)
        try:
            await asyncio.wait_for(self.wait(), timeout=timeout)
        except TimeoutError:
            log.warning("transmuxer.stop_wait_timeout", job_id=self.job_id)
            if not self._wait_task.done():
                self._wait_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await self._wait_task
            self.returncode = 1


class TransmuxerDaemonClient:
    """Manages one persistent `streamkeeper-transmuxer daemon` child process per loop."""

    def __init__(self, binary_path: str) -> None:
        self._bin = binary_path
        self._lock = asyncio.Lock()
        self._proc: asyncio.subprocess.Process | None = None
        self._endpoint_kind: str | None = None  # "unix" | "tcp"
        self._endpoint_addr: str | None = None
        self._sock_dir: str | None = None
        self._sock_path: str | None = None

    @property
    def pid(self) -> int | None:
        return self._proc.pid if self._proc is not None else None

    def _is_alive(self) -> bool:
        return (
            self._proc is not None
            and self._proc.returncode is None
            and self._endpoint_kind is not None
            and self._endpoint_addr is not None
        )

    async def ensure_started(self) -> None:
        if self._is_alive():
            return
        async with self._lock:
            if self._is_alive():
                return
            await self._cleanup_dead()

            if os.name != "nt":
                sock_dir = tempfile.mkdtemp(prefix="sk-transmuxer-")
                sock_path = os.path.join(sock_dir, "daemon.sock")
                listen_arg = f"unix://{sock_path}"
                self._sock_dir = sock_dir
                self._sock_path = sock_path
            else:
                listen_arg = "127.0.0.1:0"
                self._sock_dir = None
                self._sock_path = None

            proc = await asyncio.create_subprocess_exec(
                self._bin,
                "daemon",
                "--listen",
                listen_arg,
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            assert proc.stdout is not None
            try:
                raw_line = await asyncio.wait_for(proc.stdout.readline(), timeout=10.0)
            except TimeoutError as exc:
                await self._kill_proc(proc)
                raise RuntimeError("streamkeeper-transmuxer daemon timed out starting") from exc

            line = raw_line.decode("utf-8", errors="replace").strip()
            if line.startswith("READY unix://"):
                self._endpoint_kind = "unix"
                self._endpoint_addr = line.removeprefix("READY unix://")
            elif line.startswith("READY tcp://"):
                self._endpoint_kind = "tcp"
                self._endpoint_addr = line.removeprefix("READY tcp://")
            else:
                stderr_bytes = b""
                if proc.stderr is not None:
                    with contextlib.suppress(Exception):
                        stderr_bytes = await asyncio.wait_for(proc.stderr.read(1024), timeout=1.0)
                await self._kill_proc(proc)
                raise RuntimeError(
                    f"streamkeeper-transmuxer daemon failed to start: stdout={line!r} "
                    f"stderr={stderr_bytes.decode('utf-8', 'replace').strip()!r}"
                )

            self._proc = proc
            log.info(
                "transmuxer.daemon_started",
                pid=proc.pid,
                transport=self._endpoint_kind,
            )

    async def _open_connection(self) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        await self.ensure_started()
        if self._endpoint_kind == "unix" and self._endpoint_addr:
            return await asyncio.open_unix_connection(self._endpoint_addr)
        if self._endpoint_kind == "tcp" and self._endpoint_addr:
            host, port_str = self._endpoint_addr.rsplit(":", 1)
            return await asyncio.open_connection(host, int(port_str))
        raise RuntimeError("transmuxer daemon endpoint not initialized")

    async def rpc(self, payload: dict[str, Any], *, timeout: float | None = 15.0) -> dict[str, Any]:
        reader, writer = await self._open_connection()
        try:
            wire = (json.dumps(payload, separators=(",", ":")) + "\n").encode("utf-8")
            writer.write(wire)
            await writer.drain()
            read_coro = reader.readline()
            raw = (
                await asyncio.wait_for(read_coro, timeout=timeout)
                if timeout is not None
                else await read_coro
            )
            if not raw:
                raise ConnectionError("transmuxer daemon closed connection unexpectedly")
            return json.loads(raw.decode("utf-8"))
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()

    async def probe(
        self,
        url: str,
        *,
        protocol: str | None = None,
        headers: dict[str, str] | None = None,
        proxy: str | None = None,
        timeout: float = 10.0,
    ) -> tuple[bool, bool]:
        """Probe URL via the shared Rust daemon.

        Returns `(has_video, unsupported)`. When `unsupported` is True, callers
        should fall back to `ffprobe`.
        """
        resp = await self.rpc(
            {
                "cmd": "probe",
                "url": url,
                "protocol": protocol,
                "headers": headers or {},
                "proxy": proxy,
                "timeout_ms": max(1000, int(timeout * 1000)),
            },
            timeout=timeout + 3.0,
        )
        return bool(resp.get("has_video")), bool(resp.get("unsupported"))

    async def start_stream(
        self,
        *,
        url: str,
        out_dir: str,
        start_number: int,
        discontinuity: bool,
        segment_seconds: int,
        headers: dict[str, str] | None = None,
        proxy: str | None = None,
        input_protocol: str | None = None,
        container: str | None = None,
        rw_timeout_ms: int = 20_000,
    ) -> TransmuxerStreamHandle:
        os.makedirs(out_dir, exist_ok=True)
        job_id = uuid.uuid4().hex
        log_path = os.path.join(out_dir, "ffmpeg.log")
        payload: dict[str, Any] = {
            "cmd": "start",
            "id": job_id,
            "url": url,
            "out_dir": out_dir,
            "start_number": int(start_number),
            "discontinuity": bool(discontinuity),
            "segment_seconds": max(1, int(segment_seconds)),
            "headers": headers or {},
            "proxy": proxy,
            "protocol": input_protocol,
            "rw_timeout_ms": rw_timeout_ms,
            "log_path": log_path,
        }
        if container:
            payload["container"] = container
        resp = await self.rpc(
            payload,
            timeout=10.0,
        )
        if not resp.get("ok"):
            raise RuntimeError(f"transmuxer daemon rejected start: {resp.get('error')}")
        return TransmuxerStreamHandle(self, job_id, self.pid)

    async def stop_job(self, job_id: str) -> None:
        if not self._is_alive():
            return
        try:
            await self.rpc({"cmd": "stop", "id": job_id}, timeout=3.0)
        except Exception as exc:  # noqa: BLE001
            log.debug("transmuxer.stop_rpc_failed", job_id=job_id, err=str(exc))

    async def shutdown(self) -> None:
        async with self._lock:
            if self._proc is None:
                return
            if self._proc.returncode is None and self._endpoint_addr is not None:
                with contextlib.suppress(Exception):
                    await self.rpc({"cmd": "shutdown"}, timeout=3.0)
                try:
                    await asyncio.wait_for(self._proc.wait(), timeout=5.0)
                except TimeoutError:
                    await self._kill_proc(self._proc)
            await self._cleanup_dead()
            log.info("transmuxer.daemon_stopped")

    async def _cleanup_dead(self) -> None:
        if self._proc is not None and self._proc.returncode is None:
            await self._kill_proc(self._proc)
        self._proc = None
        self._endpoint_kind = None
        self._endpoint_addr = None
        if self._sock_path:
            with contextlib.suppress(OSError):
                os.unlink(self._sock_path)
            self._sock_path = None
        if self._sock_dir:
            with contextlib.suppress(OSError):
                shutil.rmtree(self._sock_dir, ignore_errors=True)
            self._sock_dir = None

    @staticmethod
    async def _kill_proc(proc: asyncio.subprocess.Process) -> None:
        if proc.returncode is not None:
            return
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=3.0)


_daemon_clients: WeakKeyDictionary[asyncio.AbstractEventLoop, tuple[str, TransmuxerDaemonClient]] = (
    WeakKeyDictionary()
)


def _get_daemon_client(binary_path: str) -> TransmuxerDaemonClient:
    loop = asyncio.get_running_loop()
    entry = _daemon_clients.get(loop)
    if entry is not None and entry[0] == binary_path:
        return entry[1]
    client = TransmuxerDaemonClient(binary_path)
    _daemon_clients[loop] = (binary_path, client)
    return client


async def start_rust_hls(
    *,
    settings: Any,
    url: str,
    out_dir: str,
    start_number: int,
    discontinuity: bool,
    segment_seconds: int,
    headers: dict[str, str] | None = None,
    proxy: str | None = None,
    input_protocol: str | None = None,
    container: str | None = None,
) -> TransmuxerStreamHandle | asyncio.subprocess.Process:
    """Start an HLS capture stream via the Rust transmuxer (daemon or CLI mode)."""
    binary = find_transmuxer_binary(settings)
    if not binary:
        raise FileNotFoundError("streamkeeper-transmuxer binary not found")

    use_daemon = bool(getattr(settings, "recorder_transmuxer_daemon", True))
    if use_daemon:
        client = _get_daemon_client(binary)
        return await client.start_stream(
            url=url,
            out_dir=out_dir,
            start_number=start_number,
            discontinuity=discontinuity,
            segment_seconds=segment_seconds,
            headers=headers,
            proxy=proxy,
            input_protocol=input_protocol,
            container=container,
        )

    # Standalone per-stream CLI fallback mode (RECORDER_TRANSMUXER_DAEMON=false)
    os.makedirs(out_dir, exist_ok=True)
    cmd = [
        binary,
        "record",
        "--url",
        url,
        "--out-dir",
        out_dir,
        "--start-number",
        str(start_number),
        "--segment-seconds",
        str(max(1, int(segment_seconds))),
    ]
    if container:
        cmd.extend(["--container", container])
    if discontinuity:
        cmd.append("--discontinuity")
    if input_protocol:
        cmd.extend(["--protocol", input_protocol])
    if proxy:
        cmd.extend(["--proxy", proxy])
    for k, v in (headers or {}).items():
        cmd.extend(["--header", f"{k}: {v}"])

    err = await asyncio.to_thread(open, os.path.join(out_dir, "ffmpeg.log"), "ab")
    try:
        return await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=err,
        )
    finally:
        await asyncio.to_thread(err.close)


async def probe_stream_rust(
    *,
    settings: Any,
    url: str,
    protocol: str | None = None,
    headers: dict[str, str] | None = None,
    proxy: str | None = None,
    timeout: float = 10.0,
) -> tuple[bool, bool]:
    """Verify a stream is flowing via the shared Rust transmuxer daemon."""
    binary = find_transmuxer_binary(settings)
    if not binary:
        return False, True
    client = _get_daemon_client(binary)
    return await client.probe(
        url,
        protocol=protocol,
        headers=headers,
        proxy=proxy,
        timeout=timeout,
    )


async def shutdown_daemon() -> None:
    """Gracefully stop the loop-scoped Rust transmuxer daemon (if running)."""
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return
    entry = _daemon_clients.pop(loop, None)
    if entry is not None:
        await entry[1].shutdown()

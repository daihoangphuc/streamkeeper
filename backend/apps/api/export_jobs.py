from __future__ import annotations

import asyncio
import os
import shutil
import tempfile
import time
from dataclasses import dataclass
from uuid import UUID, uuid4

from packages.core.logging import get_logger

log = get_logger("api.export_jobs")

EXPORT_JOB_TTL_SECONDS = 3600         # job record sống 60 phút sau khi xong
EXPORT_CACHE_TTL_SECONDS = 3600       # file mp4 đã remux được giữ lại 60 phút
EXPORT_JOB_MAX_RUNTIME_SECONDS = 3600
# Tuoi toi thieu cua mot thu muc sk-export-* truoc khi bi coi la mo coi.
# KHONG duoc dung chung voi EXPORT_CACHE_TTL_SECONDS: TTL cache la "giu file
# da xong bao lau de bam Download lan hai khong phai cho", con hang so nay la
# "cho bao lau moi dam chac khong con tien trinh nao dang ghi vao thu muc do".
EXPORT_ORPHAN_MIN_AGE_SECONDS = 900

@dataclass
class ExportJob:
    job_id: str
    recording_id: UUID
    user_id: UUID
    state: str  # "queued", "running", "done", "failed"
    percent: float
    out_time_seconds: float
    duration_seconds: float | None
    file_path: str | None
    file_size_bytes: int | None
    error: str | None
    created_at: float
    updated_at: float
    queue_position_snapshot: int = 0  # Dùng để snapshot lại queue position cho SSE
    sequence: int = 0  # Thứ tự tạo job để so sánh hàng đợi chính xác
    # Giai doan hien tai: queued -> downloading -> remuxing -> done/failed.
    # Truoc day chi co mot nhan "Dang tao file MP4" dung yen o 0% trong suot
    # luc keo segment ve tu Telegram, khien nguoi dung tuong he thong treo.
    phase: str = "queued"
    downloaded: int = 0
    download_total: int = 0
    # Thu muc lam viec cua job, gan NGAY luc mkdtemp chu khong doi den
    # khi xong. file_path chi co gia tri sau set_done(), nen neu ham don
    # rac chi nhin vao file_path thi thu muc cua mot job DANG CHAY khong
    # he duoc bao ve -- no chi song nho hang rao tuoi 900 giay.
    work_dir: str | None = None
    playlist_url: str | None = None
    worker_id: str | None = None
    remote_r2_key: str | None = None
    task: asyncio.Task | None = None

class ExportJobRegistry:
    def __init__(self) -> None:
        self.jobs: dict[str, ExportJob] = {}
        self._counter: int = 0

    def create(self, recording_id: UUID, user_id: UUID, duration_seconds: float | None) -> ExportJob:
        now = time.monotonic()
        self._counter += 1
        job = ExportJob(
            job_id=uuid4().hex,
            recording_id=recording_id,
            user_id=user_id,
            state="queued",
            percent=0.0,
            out_time_seconds=0.0,
            duration_seconds=duration_seconds,
            file_path=None,
            file_size_bytes=None,
            error=None,
            created_at=now,
            updated_at=now,
            sequence=self._counter,
        )
        self.jobs[job.job_id] = job
        return job

    def get(self, job_id: str) -> ExportJob | None:
        return self.jobs.get(job_id)

    def get_pending_export(self) -> ExportJob | None:
        """Trả về export job đang chờ xử lý và chưa có worker nào nhận."""
        candidates = [
            j for j in self.jobs.values()
            if j.playlist_url and not j.worker_id and j.state in ("queued", "running") and j.phase not in ("remuxing", "done", "failed")
        ]
        if not candidates:
            return None
        candidates.sort(key=lambda j: j.sequence)
        return candidates[0]

    def queue_position(self, job_id: str) -> int:
        job = self.get(job_id)
        if not job:
            return 0
        if job.state == "running":
            return 0
        if job.state != "queued":
            return 0

        # Số job queued được tạo TRƯỚC job này
        queued_before = sum(
            1 for j in self.jobs.values()
            if j.state == "queued" and j.sequence < job.sequence
        )
        has_running = any(j.state == "running" for j in self.jobs.values())
        return queued_before + (1 if has_running else 0)

    def set_running(self, job_id: str) -> None:
        job = self.get(job_id)
        if job:
            job.state = "running"
            job.phase = "downloading"
            job.updated_at = time.monotonic()

    # Pha tai ve chiem 0..DOWNLOAD_SHARE phan tram, pha remux chiem phan con
    # lai. Chia nhu vay de thanh tien do luon nhuc nhich ngay tu giay dau.
    DOWNLOAD_SHARE = 60.0

    def set_work_dir(self, job_id: str, work_dir: str) -> None:
        """Ghi nhan thu muc lam viec ngay khi vua tao, de cleanup khong xoa nham."""
        job = self.get(job_id)
        if job:
            job.work_dir = os.path.abspath(work_dir)
            job.updated_at = time.monotonic()

    def set_download_progress(self, job_id: str, done: int, total: int) -> None:
        job = self.get(job_id)
        if not job:
            return
        job.phase = "downloading"
        job.downloaded = done
        job.download_total = total
        if total > 0:
            job.percent = min((done / total) * self.DOWNLOAD_SHARE, self.DOWNLOAD_SHARE)
        job.updated_at = time.monotonic()

    def set_progress(self, job_id: str, out_time_seconds: float) -> None:
        job = self.get(job_id)
        if job:
            job.phase = "remuxing"
            job.out_time_seconds = out_time_seconds
            base = self.DOWNLOAD_SHARE if job.download_total else 0.0
            span = 100.0 - base
            if job.duration_seconds and job.duration_seconds > 0:
                ratio = out_time_seconds / job.duration_seconds
                percent = base + min(max(ratio, 0.0), 1.0) * span
                job.percent = min(max(percent, 0.0), 99.9)
            else:
                job.percent = base
            job.updated_at = time.monotonic()

    def set_done(self, job_id: str, file_path: str, file_size_bytes: int | None) -> None:
        job = self.get(job_id)
        if job:
            job.state = "done"
            job.phase = "done"
            job.file_path = file_path
            job.remote_r2_key = None
            job.file_size_bytes = file_size_bytes
            job.percent = 100.0
            job.updated_at = time.monotonic()

    def set_done_remote(self, job_id: str, r2_key: str, file_size_bytes: int | None) -> None:
        """Mark an export job completed via direct-to-R2 staging (0 bytes on VPS disk)."""
        job = self.get(job_id)
        if job:
            job.state = "done"
            job.phase = "done"
            job.file_path = None
            job.remote_r2_key = r2_key
            job.file_size_bytes = file_size_bytes
            job.percent = 100.0
            job.updated_at = time.monotonic()

    def set_failed(self, job_id: str, error: str | None) -> None:
        job = self.get(job_id)
        if job:
            job.state = "failed"
            job.phase = "failed"
            job.error = error[:300] if error else None
            job.updated_at = time.monotonic()

    def cancel(self, job_id: str) -> bool:
        """Huy job dang queued (chua chay ffmpeg). Tra True neu huy duoc.

        Job running khong the kill an toan tu registry (ffmpeg subprocess
        thuoc ve worker task) -> tra False de API bao 409 cho client poll tiep.
        """
        job = self.get(job_id)
        if not job or job.state != "queued":
            return False
        job.state = "failed"
        job.phase = "failed"
        # Ma loi on dinh (khong localize): FE map sang "Đã huỷ" de hien thi.
        job.error = "cancelled"
        job.updated_at = time.monotonic()
        return True

    def _is_expired(self, job: ExportJob, now: float) -> bool:
        if job.state in ("queued", "running"):
            return False
        return (now - job.updated_at) > EXPORT_JOB_TTL_SECONDS

    def jobs_for_user(self, user_id: UUID) -> list[ExportJob]:
        now = time.monotonic()
        return [
            j for j in self.jobs.values()
            if j.user_id == user_id and not self._is_expired(j, now)
        ]

    def fail_stalled(self) -> list[str]:
        """Đánh dấu failed các job queued/running quá EXPORT_JOB_MAX_RUNTIME_SECONDS."""
        now = time.monotonic()
        stalled_ids = []
        for job_id, job in list(self.jobs.items()):
            if job.state in ("queued", "running") and (now - job.updated_at) > EXPORT_JOB_MAX_RUNTIME_SECONDS:
                job.state = "failed"
                job.phase = "failed"
                job.error = "export timed out"
                job.updated_at = now
                if job.task is not None and not job.task.done():
                    job.task.cancel()
                log.warning("export.job_stalled", job_id=job_id, error="export timed out")
                stalled_ids.append(job_id)
        return stalled_ids

    def purge_expired(self) -> list[str]:
        now = time.monotonic()
        to_delete = []
        for job_id, job in list(self.jobs.items()):
            if self._is_expired(job, now):
                to_delete.append(job_id)

        for job_id in to_delete:
            job = self.jobs.pop(job_id)
            if job.state == "done" and job.file_path:
                try:
                    dir_path = os.path.dirname(job.file_path)
                    if os.path.basename(dir_path).startswith("sk-export-"):
                        shutil.rmtree(dir_path)
                    else:
                        if os.path.exists(job.file_path):
                            os.remove(job.file_path)
                except OSError as e:
                    log.error("export.cache_unlink_failed", job_id=job_id, file_path=job.file_path, error=str(e))
            if job.state == "done" and job.remote_r2_key:
                # R2 Lifecycle auto-expires `exports/` after 24h; schedule eager best-effort delete too.
                try:
                    loop = asyncio.get_running_loop()
                    from packages.core.settings import get_settings
                    from packages.storage.r2_offload import delete_r2_objects_best_effort

                    loop.create_task(delete_r2_objects_best_effort(get_settings(), job.remote_r2_key))
                except RuntimeError:
                    pass
        return to_delete

    def find_cached(self, recording_id: UUID, user_id: UUID | None = None) -> ExportJob | None:
        # `user_id=None` keeps the legacy unscoped lookup used by unit tests;
        # API callers must pass it so a second owner of the same recording is
        # never handed another user's job (which the poll endpoint then 403s).
        now = time.monotonic()
        candidates = []
        for job in self.jobs.values():
            has_artifact = bool(job.remote_r2_key) or bool(job.file_path and os.path.exists(job.file_path))
            if (
                job.recording_id == recording_id
                and (user_id is None or job.user_id == user_id)
                and job.state == "done"
                and has_artifact
                and (now - job.updated_at) <= EXPORT_CACHE_TTL_SECONDS
            ):
                candidates.append(job)
        if not candidates:
            return None
        candidates.sort(key=lambda j: j.updated_at, reverse=True)
        return candidates[0]

export_jobs = ExportJobRegistry()


def cleanup_orphan_export_dirs() -> int:
    """Xóa mọi thư mục sk-export-* mồ côi, quét CẢ tempdir lẫn RAM disk.

    _export_tmp_root() có thể đặt sk-export-* trong /dev/shm, nên chỉ quét
    gettempdir() sẽ để rác tích lại làm đầy RAM-disk 64MB của Docker.
    """
    scan_dirs = {tempfile.gettempdir()}
    shm = "/dev/shm"
    try:
        if os.path.isdir(shm):
            scan_dirs.add(shm)
    except Exception:  # noqa: BLE001
        pass

    # Thu muc dang duoc mot job song su dung: ke ca job da xong (file_path)
    # lan job dang chay (work_dir).
    active_export_dirs = set()
    for job in export_jobs.jobs.values():
        if job.file_path:
            parent_dir = os.path.abspath(os.path.dirname(job.file_path))
            active_export_dirs.add(parent_dir)
        # Job dang chay chua co file_path. Khong co dong nay thi mot job
        # export chay lau hon EXPORT_ORPHAN_MIN_AGE_SECONDS se bi chinh
        # ham nay xoa mat thu muc ngay duoi chan ffmpeg.
        if job.work_dir:
            active_export_dirs.add(job.work_dir)

    deleted_count = 0
    for temp_dir in sorted(scan_dirs):
        try:
            names = os.listdir(temp_dir)
        except OSError as e:
            log.error("export.orphan_cleanup_error", error=str(e))
            continue
        try:
            for name in names:
                if name.startswith("sk-export-"):
                    full_path = os.path.abspath(os.path.join(temp_dir, name))
                    if os.path.isdir(full_path):
                        try:
                            age = time.time() - os.path.getmtime(full_path)
                        except OSError:
                            continue
                        if age < EXPORT_ORPHAN_MIN_AGE_SECONDS:
                            continue

                        if full_path not in active_export_dirs:
                            try:
                                shutil.rmtree(full_path)
                                deleted_count += 1
                            except OSError as e:
                                log.error("export.orphan_cleanup_failed", path=full_path, error=str(e))
        except Exception as e:
            log.error("export.orphan_cleanup_error", error=str(e))

    return deleted_count


async def export_gc_loop() -> None:
    """Vong don rac export job chay doc lap voi SSE subscribers.

    Truoc day fail_stalled/purge_expired chi chay trong vong poll cua SSE
    broadcaster: dong tab cuoi cung la moi job queued/running ngung duoc doi
    chet sau tran thoi gian -- thu muc sk-export-* nam lai tren dia VPS nho
    cho den khi co nguoi mo lai trang web. Day la vong lap nen gian rieng.
    """
    from packages.core.settings import get_settings

    interval = float(getattr(get_settings(), "export_gc_interval_seconds", 60.0))
    log.info("export.gc_loop_start", interval=interval)
    while True:
        try:
            stalled = export_jobs.fail_stalled()
            if stalled:
                log.warning("export.gc_stalled_failed", job_ids=stalled)
            await asyncio.to_thread(export_jobs.purge_expired)
        except Exception as exc:  # noqa: BLE001
            log.error("export.gc_error", err=str(exc))
        await asyncio.sleep(interval)

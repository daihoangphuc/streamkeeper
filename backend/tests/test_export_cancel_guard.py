"""Cancel guard: huy job queued phai ngan worker remux tiep (H1)."""
from uuid import uuid4

from apps.api.export_jobs import ExportJobRegistry
from apps.api.routers.recordings import _export_job_cancelled


def test_cancel_queued_job_marks_failed_with_stable_code():
    registry = ExportJobRegistry()
    job = registry.create(uuid4(), uuid4(), 100.0)

    assert registry.cancel(job.job_id) is True
    assert job.state == "failed"
    assert job.error == "cancelled"
    assert _export_job_cancelled(job.job_id) is False  # registry rieng, khong lien quan


def test_cancel_running_or_done_job_returns_false():
    registry = ExportJobRegistry()
    running = registry.create(uuid4(), uuid4(), 100.0)
    registry.set_running(running.job_id)
    assert registry.cancel(running.job_id) is False
    assert running.state == "running"

    assert registry.cancel("no-such-job") is False


def test_global_cancelled_guard_reflects_terminal_state():
    from apps.api.export_jobs import export_jobs

    job = export_jobs.create(uuid4(), uuid4(), 10.0)
    try:
        assert _export_job_cancelled(job.job_id) is False
        export_jobs.cancel(job.job_id)
        assert _export_job_cancelled(job.job_id) is True
    finally:
        export_jobs.jobs.pop(job.job_id, None)

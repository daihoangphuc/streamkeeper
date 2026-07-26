import os
from uuid import uuid4

from apps.api.export_jobs import EXPORT_CACHE_TTL_SECONDS, EXPORT_JOB_TTL_SECONDS, ExportJobRegistry


def test_queue_position_counts_earlier_queued_jobs():
    registry = ExportJobRegistry()
    u1 = uuid4()
    u2 = uuid4()

    # Tạo 3 job
    j1 = registry.create(uuid4(), u1, 100.0)
    j2 = registry.create(uuid4(), u1, 100.0)
    j3 = registry.create(uuid4(), u2, 100.0)

    # Ban đầu không có job nào running
    assert registry.queue_position(j1.job_id) == 0  # j1 ở đầu (0 job queued trước nó)
    assert registry.queue_position(j2.job_id) == 1  # j2 ở vị trí 1
    assert registry.queue_position(j3.job_id) == 2  # j3 ở vị trí 2

    # Chuyển j1 sang running
    registry.set_running(j1.job_id)
    assert registry.queue_position(j1.job_id) == 0  # running luôn là 0
    assert registry.queue_position(j2.job_id) == 1  # j2 ở vị trí 1 (0 job queued trước nó + 1 running)
    assert registry.queue_position(j3.job_id) == 2  # j3 ở vị trí 2 (1 job queued trước nó + 1 running)

def test_set_progress_computes_percent_from_duration():
    registry = ExportJobRegistry()
    j = registry.create(uuid4(), uuid4(), 100.0)

    registry.set_progress(j.job_id, 25.0)
    assert j.percent == 25.0

    # duration là 200, progress 250 -> percent > 100 -> kẹp <= 99.9
    j2 = registry.create(uuid4(), uuid4(), 200.0)
    registry.set_progress(j2.job_id, 250.0)
    assert j2.percent == 99.9

def test_set_progress_without_duration_keeps_percent_zero():
    registry = ExportJobRegistry()
    j = registry.create(uuid4(), uuid4(), None)

    registry.set_progress(j.job_id, 25.0)
    assert j.percent == 0.0
    assert j.out_time_seconds == 25.0

    j2 = registry.create(uuid4(), uuid4(), 0.0)
    registry.set_progress(j2.job_id, 30.0)
    assert j2.percent == 0.0
    assert j2.out_time_seconds == 30.0

def test_purge_expired_removes_done_job_and_file(tmp_path):
    registry = ExportJobRegistry()
    rec_id = uuid4()
    u_id = uuid4()

    j = registry.create(rec_id, u_id, 100.0)

    # Tạo một file thật trong tmp_path
    # Để giả lập đúng cấu trúc sk-export-, ta tạo subfolder
    sub_dir = tmp_path / "sk-export-123"
    sub_dir.mkdir()
    f_path = sub_dir / "test.mp4"
    f_path.write_text("dummy mp4 content")

    registry.set_done(j.job_id, str(f_path), 10)
    assert os.path.exists(f_path)

    # Giả lập hết hạn
    j.updated_at -= EXPORT_JOB_TTL_SECONDS + 1

    purged = registry.purge_expired()
    assert j.job_id in purged
    assert registry.get(j.job_id) is None
    # File và folder cha bắt đầu bằng sk-export- phải bị xóa
    assert not os.path.exists(f_path)
    assert not os.path.exists(sub_dir)

def test_find_cached_returns_none_when_file_missing():
    registry = ExportJobRegistry()
    rec_id = uuid4()
    j = registry.create(rec_id, uuid4(), 100.0)

    registry.set_done(j.job_id, "non_existent_file.mp4", 10)
    assert registry.find_cached(rec_id) is None

def test_find_cached_returns_none_after_cache_ttl(tmp_path):
    registry = ExportJobRegistry()
    rec_id = uuid4()
    j = registry.create(rec_id, uuid4(), 100.0)

    f_path = tmp_path / "test_cache.mp4"
    f_path.write_text("dummy")

    registry.set_done(j.job_id, str(f_path), 5)
    assert registry.find_cached(rec_id) is not None

    # Giả lập quá cache TTL
    j.updated_at -= EXPORT_CACHE_TTL_SECONDS + 1
    assert registry.find_cached(rec_id) is None

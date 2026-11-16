import os
import tempfile
import time

import pytest

from apps.api.routers._telegram_media import _evict_cache_if_needed


@pytest.mark.asyncio
async def test_telegram_cache_evict():
    with tempfile.TemporaryDirectory() as tmpdir:
        # We want to force the evict loop to run, so reset _evict_counter to 0 at start
        # so the first call (_evict_counter becomes 1) runs.
        import apps.api.routers._telegram_media as media_module
        media_module._evict_counter = 0
        # Reset both thresholds so this call is guaranteed to run the sweep
        # regardless of what other tests in the same process evicted before.
        # Use a monotonic-relative value, not 0.0: on a freshly booted CI runner
        # time.monotonic() can still be < EVICTION_MIN_INTERVAL (60s), which
        # would silently skip the sweep and make this test fail intermittently.
        media_module._last_evict_at = time.monotonic() - 3600.0

        # Create files
        # Limit we will set: 200 bytes
        # target_size = limit * 0.8 = 160 bytes
        # File 1: oldest (atime = now - 100), size = 100 bytes
        # File 2: medium (atime = now - 50), size = 100 bytes
        # File 3: newest (atime = now), size = 100 bytes
        # File 4: partial (atime = now - 200), size = 100 bytes, ends with .partial
        # Total size of non-partial = 300 bytes (> 200 bytes limit)

        now = time.time()

        p1 = os.path.join(tmpdir, "file1.ts")
        p2 = os.path.join(tmpdir, "file2.ts")
        p3 = os.path.join(tmpdir, "file3.ts")
        p4 = os.path.join(tmpdir, "file4.partial")

        with open(p1, "wb") as f:
            f.write(b"x" * 100)
        with open(p2, "wb") as f:
            f.write(b"x" * 100)
        with open(p3, "wb") as f:
            f.write(b"x" * 100)
        with open(p4, "wb") as f:
            f.write(b"x" * 100)

        os.utime(p1, (now - 100, now - 100))
        os.utime(p2, (now - 50, now - 50))
        os.utime(p3, (now, now))
        os.utime(p4, (now - 200, now - 200))

        # Max GB: 200 bytes / (1024 * 1024 * 1024)
        max_gb = 200 / (1024 * 1024 * 1024)

        await _evict_cache_if_needed(tmpdir, max_gb)

        # File 1 (oldest non-partial) must be deleted.
        # File 2 (medium non-partial) must be deleted as well because total_size of non-partial (300) > limit (200),
        # so it deletes until total_size <= 160 bytes.
        # Removing file 1 (100b) -> total_size = 200 (still > 160).
        # Removing file 2 (100b) -> total_size = 100 (<= 160). Stop.
        # File 3 (newest) must survive.
        # File 4 (partial) must survive and NOT be deleted.
        assert not os.path.exists(p1)
        assert not os.path.exists(p2)
        assert os.path.exists(p3)
        assert os.path.exists(p4)


@pytest.mark.asyncio
async def test_telegram_cache_evict_protects_thumbnails_and_manifest():
    with tempfile.TemporaryDirectory() as tmpdir:
        import apps.api.routers._telegram_media as media_module
        media_module._evict_counter = 0
        # Use a monotonic-relative value, not 0.0: on a freshly booted CI runner
        # time.monotonic() can still be < EVICTION_MIN_INTERVAL (60s), which
        # would silently skip the sweep and make this test fail intermittently.
        media_module._last_evict_at = time.monotonic() - 3600.0

        now = time.time()
        # Tạo file thumbnail và manifest có atime CỰC KỲ CŨ
        thumb_jpg = os.path.join(tmpdir, "thumb.jpg")
        thumb_webp = os.path.join(tmpdir, "thumb.webp")
        manifest = os.path.join(tmpdir, "index.m3u8")
        seg_ts = os.path.join(tmpdir, "seg_00001.ts")

        with open(thumb_jpg, "wb") as f:
            f.write(b"j" * 100)
        with open(thumb_webp, "wb") as f:
            f.write(b"w" * 100)
        with open(manifest, "wb") as f:
            f.write(b"m" * 100)
        with open(seg_ts, "wb") as f:
            f.write(b"t" * 300)

        # Cho thumb và manifest cũ hơn video segment
        os.utime(thumb_jpg, (now - 500, now - 500))
        os.utime(thumb_webp, (now - 400, now - 400))
        os.utime(manifest, (now - 300, now - 300))
        os.utime(seg_ts, (now - 100, now - 100))

        # Giới hạn 200 bytes -> tổng file ts là 300 bytes > 200
        max_gb = 200 / (1024 * 1024 * 1024)
        await _evict_cache_if_needed(tmpdir, max_gb)

        # File video ts phải bị xóa vì quá giới hạn
        assert not os.path.exists(seg_ts)
        # Toàn bộ thumbnail và manifest DÙ CŨ HƠN vẫn phải sống sót 100%
        assert os.path.exists(thumb_jpg)
        assert os.path.exists(thumb_webp)
        assert os.path.exists(manifest)


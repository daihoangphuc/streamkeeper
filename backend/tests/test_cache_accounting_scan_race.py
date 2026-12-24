"""Races between a background baseline scan and live cache mutations."""
from __future__ import annotations

import threading

import pytest

from packages.storage import cache_accounting


@pytest.fixture(autouse=True)
def _reset_accounting():
    cache_accounting.reset_for_tests()
    yield
    cache_accounting.reset_for_tests()


def _touch(path, size: int) -> None:
    path.write_bytes(b"x" * size)


def test_scan_baseline_seeds_files_and_total(tmp_path):
    _touch(tmp_path / "seg_00001.ts", 100)
    _touch(tmp_path / "thumb.jpg", 999)  # non-evictable: excluded
    _touch(tmp_path / "index.m3u8", 50)  # non-evictable: excluded

    cache_accounting.scan_baseline(str(tmp_path))

    files, total, ready, baseline_dir = cache_accounting.snapshot()
    assert ready is True
    assert baseline_dir == str(tmp_path)
    assert total == 100
    assert list(files.values()) == [100]


def test_register_during_scan_is_preserved(tmp_path, monkeypatch):
    _touch(tmp_path / "existing.ts", 100)
    extra = tmp_path / "finalized_during_scan.ts"
    real_walk = cache_accounting.os.walk

    def walk_with_race(cache_dir):
        entries = list(real_walk(cache_dir))
        # Simulate a cache write completing after the walk listed the dir.
        _touch(extra, 250)
        cache_accounting.register(str(extra))
        return iter(entries)

    monkeypatch.setattr(cache_accounting.os, "walk", walk_with_race)

    cache_accounting.scan_baseline(str(tmp_path))

    files, total, ready, _ = cache_accounting.snapshot()
    assert ready is True
    assert files.get(str(tmp_path / "existing.ts")) == 100
    assert files.get(str(extra)) == 250
    assert total == 350


def test_unregister_during_scan_is_not_resurrected(tmp_path, monkeypatch):
    victim = tmp_path / "victim.ts"
    _touch(victim, 300)
    cache_accounting.register(str(victim))
    real_walk = cache_accounting.os.walk

    def walk_with_race(cache_dir):
        yield from real_walk(cache_dir)
        # Simulate deletion completing after the walk already saw the file.
        victim.unlink()
        cache_accounting.unregister(str(victim))

    monkeypatch.setattr(cache_accounting.os, "walk", walk_with_race)

    cache_accounting.scan_baseline(str(tmp_path))

    files, total, ready, _ = cache_accounting.snapshot()
    assert ready is True
    assert str(victim) not in files
    assert total == 0


def test_scan_cancelled_does_not_mark_baseline_ready(tmp_path):
    (tmp_path / "seg_00001.ts").write_bytes(b"x" * 100)
    cancel_event = threading.Event()
    cancel_event.set()

    cache_accounting.scan_baseline(str(tmp_path), cancel_event)

    _, total, ready, baseline_dir = cache_accounting.snapshot()
    assert ready is False
    assert baseline_dir is None
    assert total == 0
    with cache_accounting._lock:
        assert cache_accounting._scan_in_progress is False
        assert cache_accounting._scan_mutated == set()


def test_rescan_drops_vanished_files(tmp_path):
    first = tmp_path / "first.ts"
    _touch(first, 100)
    cache_accounting.scan_baseline(str(tmp_path))

    first.unlink()
    second = tmp_path / "second.ts"
    _touch(second, 40)
    cache_accounting.scan_baseline(str(tmp_path))

    files, total, _, _ = cache_accounting.snapshot()
    assert str(first) not in files
    assert files.get(str(second)) == 40
    assert total == 40

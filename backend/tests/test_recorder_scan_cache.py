"""Behaviour-equivalence tests for the cached segment scan in the recorder uploader."""
from __future__ import annotations

import os
import time
from types import SimpleNamespace

import pytest

from apps.recorder_worker import main as recorder_main
from apps.recorder_worker import supervisor


def _write(directory, name: str, content: bytes = b"x") -> str:
    path = os.path.join(str(directory), name)
    with open(path, "wb") as fh:
        fh.write(content)
    return path


class _Stop(Exception):
    pass


def test_cached_segment_names_matches_fresh_scan_on_every_change(tmp_path, monkeypatch):
    cache: dict = {}
    fresh_calls = []
    original = supervisor.segment_names

    def counted(path):
        fresh_calls.append(path)
        return original(path)

    monkeypatch.setattr(supervisor, "segment_names", counted)

    assert supervisor.segment_names_cached(str(tmp_path), cache) == original(str(tmp_path))

    _write(tmp_path, "seg_00000.ts")
    _write(tmp_path, "seg_00001.ts.tmp")  # in-flight: must stay invisible
    _write(tmp_path, "notes.txt")
    assert supervisor.segment_names_cached(str(tmp_path), cache) == original(str(tmp_path))
    assert supervisor.segment_names_cached(str(tmp_path), cache) == ["seg_00000.ts"]

    # No directory change -> zero additional scandir, identical result.
    calls_before = len(fresh_calls)
    assert supervisor.segment_names_cached(str(tmp_path), cache) == ["seg_00000.ts"]
    assert len(fresh_calls) == calls_before

    # A rename into place changes mtime -> cache invalidated, new segment visible.
    # Real ffmpeg renames are seconds apart; sleep past NTFS ~10ms mtime ticks.
    time.sleep(0.02)
    _write(tmp_path, "seg_00001.ts")
    assert supervisor.segment_names_cached(str(tmp_path), cache) == original(str(tmp_path))
    assert supervisor.segment_names_cached(str(tmp_path), cache) == ["seg_00000.ts", "seg_00001.ts"]

    # Deletion (what the streaming uploader does) is visible too.
    time.sleep(0.02)
    os.remove(os.path.join(str(tmp_path), "seg_00000.ts"))
    assert supervisor.segment_names_cached(str(tmp_path), cache) == original(str(tmp_path))
    assert supervisor.segment_names_cached(str(tmp_path), cache) == ["seg_00001.ts"]


@pytest.mark.asyncio
async def test_upload_loop_uploads_same_segments_as_uncached_version(tmp_path, monkeypatch):
    for name in ("seg_00000.ts", "seg_00001.ts", "seg_00002.ts", "seg_00003.ts"):
        _write(tmp_path, name)

    class FakeStorage:
        def __init__(self):
            self.uploads: list[str] = []

        async def ensure_bucket(self):
            return None

        async def upload_file(self, path, key, content_type, chat_id=None, bot_token=None):
            self.uploads.append(os.path.basename(path))

    storage = FakeStorage()
    monkeypatch.setattr("packages.storage.get_storage", lambda *a, **k: storage)

    ticks = 0

    async def fake_sleep(_seconds):
        nonlocal ticks
        ticks += 1
        if ticks >= 4:
            raise _Stop()
        return None

    monkeypatch.setattr(recorder_main.asyncio, "sleep", fake_sleep)
    settings = SimpleNamespace(
        stream_upload_keep_tail=1,
        stream_upload_interval_seconds=0,
        stream_upload_delete_after=True,
    )

    with pytest.raises(_Stop):
        await recorder_main._stream_upload_loop(
            settings, str(tmp_path), "base", "session-id"
        )

    assert storage.uploads == ["seg_00000.ts", "seg_00001.ts", "seg_00002.ts"]
    assert sorted(os.listdir(str(tmp_path))) == ["seg_00003.ts"]

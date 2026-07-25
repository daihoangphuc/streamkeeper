import os
import shutil
import tempfile
import pytest

from apps.postprocess_worker.jobs import _close_playlist, _hls_segments


def test_close_playlist_basic():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        
        # 1. Live playlist (no #EXT-X-ENDLIST)
        content = (
            "#EXTM3U\n"
            "#EXT-X-VERSION:3\n"
            "#EXT-X-TARGETDURATION:6\n"
            "#EXTINF:6.000000,\n"
            "seg_00000.ts\n"
            "#EXTINF:6.000000,\n"
            "seg_00001.ts\n"
            "#EXTINF:6.000000,\n"
            "seg_00002.ts\n"
        )
        with open(playlist, "w", encoding="utf-8") as f:
            f.write(content)
            
        dur = _close_playlist(playlist)
        assert dur == 18.0
        
        with open(playlist, "r", encoding="utf-8") as f:
            lines = f.read().splitlines()
            
        assert lines[-1] == "#EXT-X-ENDLIST"
        assert lines[1] == "#EXT-X-PLAYLIST-TYPE:VOD"
        assert not os.path.exists(playlist + ".tmp")


def test_close_playlist_idempotent():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        content = (
            "#EXTM3U\n"
            "#EXT-X-VERSION:3\n"
            "#EXTINF:6.000000,\n"
            "seg_00000.ts\n"
        )
        with open(playlist, "w", encoding="utf-8") as f:
            f.write(content)
            
        # First call
        dur1 = _close_playlist(playlist)
        # Second call
        dur2 = _close_playlist(playlist)
        
        assert dur1 == 6.0
        assert dur2 == 6.0
        
        with open(playlist, "r", encoding="utf-8") as f:
            body = f.read()
            
        assert body.count("#EXT-X-ENDLIST") == 1
        assert body.count("#EXT-X-PLAYLIST-TYPE:VOD") == 1


def test_close_playlist_with_discontinuity():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        content = (
            "#EXTM3U\n"
            "#EXTINF:6.000000,\n"
            "seg_00000.ts\n"
            "#EXT-X-DISCONTINUITY\n"
            "#EXTINF:6.000000,\n"
            "seg_00001.ts\n"
        )
        with open(playlist, "w", encoding="utf-8") as f:
            f.write(content)
            
        dur = _close_playlist(playlist)
        assert dur == 12.0
        
        with open(playlist, "r", encoding="utf-8") as f:
            body = f.read()
            
        assert "#EXT-X-DISCONTINUITY" in body
        assert body.endswith("#EXT-X-ENDLIST\n")


def test_close_playlist_broken_inf():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        content = (
            "#EXTM3U\n"
            "#EXTINF:6.000000,\n"
            "seg_00000.ts\n"
            "#EXTINF:abc,\n"
            "seg_00001.ts\n"
            "#EXTINF:5.5,\n"
            "seg_00002.ts\n"
        )
        with open(playlist, "w", encoding="utf-8") as f:
            f.write(content)
            
        dur = _close_playlist(playlist)
        # 6.0 + 5.5 = 11.5 (broken "abc" is ignored)
        assert dur == 11.5


def test_hls_segments_filter():
    with tempfile.TemporaryDirectory() as tmpdir:
        # Create dummy files
        files = [
            "seg_00000.ts",
            "seg_00002.ts",
            "seg_00001.ts.tmp",
            "thumb.jpg",
            "index.m3u8"
        ]
        for name in files:
            with open(os.path.join(tmpdir, name), "w") as f:
                f.write("dummy content")
                
        segments = _hls_segments(tmpdir)
        assert segments == ["seg_00000.ts", "seg_00002.ts"]

"""Storyboard sprite sheet: layout thuan tuy, WebVTT #xywh, argv ffmpeg va
hanh vi skip/fallback cua make_storyboard.

Sprite la tinh nang PHU cho scrubbing preview: moi nhanh "khong co sprite"
(tat, backend khong ho tro, loi ffmpeg) phai tra ok=False de /storyboard.vtt
roi ve kieu thumbnail tinh cu -- KHONG duoc lam hong finalize lan nao.
"""
from __future__ import annotations

import os
from types import SimpleNamespace

from apps.postprocess_worker import storyboard as sb_worker
from packages.core.storyboard import (
    STORY_TILE_H,
    STORY_TILE_W,
    storyboard_ffmpeg_args,
    storyboard_layout,
    storyboard_vtt_body,
)


def test_layout_short_and_invalid_returns_none():
    assert storyboard_layout(10) is None
    assert storyboard_layout(0) is None
    assert storyboard_layout(-5) is None


def test_layout_one_tile_per_second_for_short_videos():
    lay = storyboard_layout(60)
    assert lay is not None
    assert lay.interval == 1.0
    assert lay.tiles == 60
    assert lay.rows == 6


def test_layout_caps_tiles_for_long_recordings():
    dur = 3 * 3600.0
    lay = storyboard_layout(dur, max_tiles=250)
    assert lay is not None
    assert lay.tiles <= 250
    assert lay.interval >= 1.0
    # Moi tile phai nam trong ban ghi: khong co cue dai 0 giay o cuoi.
    last_start = (lay.tiles - 1) * lay.interval
    assert last_start < dur


def test_layout_tile_grid_coordinates():
    lay = storyboard_layout(25 * STORY_TILE_W)  # 4000s -> interval ~16.07s, >10 tiles
    assert lay is not None
    x0 = lay.tile_of(0)
    assert x0[1:5] == (0, 0, STORY_TILE_W, STORY_TILE_H)
    col9 = lay.tile_of(9)
    assert col9[1] == 9 * STORY_TILE_W and col9[2] == 0
    row1 = lay.tile_of(10)
    assert row1[1] == 0 and row1[2] == STORY_TILE_H
    assert lay.sheet_width == 10 * STORY_TILE_W
    assert lay.sheet_height == lay.rows * STORY_TILE_H


def test_vtt_body_cues_and_xywh_payload():
    dur = 120.0
    lay = storyboard_layout(dur)
    body = storyboard_vtt_body(lay, "http://api/media/s.jpg?exp=1&sig=2", dur)
    lines = body.splitlines()
    assert lines[0] == "WEBVTT"
    assert lines[1].startswith("# storyboard-sheet: 1600x")
    cues = [ln for ln in lines if "-->" in ln]
    assert len(cues) == lay.tiles
    payloads = [ln for ln in lines if ln.startswith("http")]
    assert len(payloads) == lay.tiles
    assert payloads[0] == "http://api/media/s.jpg?exp=1&sig=2#xywh=0,0,160,90"
    assert payloads[10] == "http://api/media/s.jpg?exp=1&sig=2#xywh=0,90,160,90"
    # Cue dau tien bat dau tu 0 va cue cuoi ket dung tai duration.
    assert cues[0].startswith("00:00:00.000 -->")
    assert cues[-1].endswith("00:02:00.000")
    start0, end0 = (t.strip() for t in cues[0].split("-->"))
    assert start0 != end0


def test_ffmpeg_args_contract():
    lay = storyboard_layout(600)
    args = storyboard_ffmpeg_args("in.m3u8", "out.jpg", lay)
    # -skip_frame nokey phai NAM TRUOC -i (no) phai sau -i (khong phai filter).
    assert args.index("-skip_frame") < args.index("-i")
    assert args[args.index("-skip_frame") + 1] == "nokey"
    vf = args[args.index("-vf") + 1]
    assert f"fps=1/{lay.interval:.6f}" in vf
    assert f"scale={STORY_TILE_W}:{STORY_TILE_H}" in vf
    assert f"tile=10x{lay.rows}" in vf
    assert args[-1] == "out.jpg"
    assert "-an" in args and "-frames:v" in args
    assert "-movflags" not in args  # anh tinh, khong lien quan MP4


def test_build_presigned_manifest_rewrites_only_segment_lines():
    body = (
        "#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:10.0,\nseg_00001.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    out = sb_worker.build_presigned_manifest(
        body, {"seg_00001.ts": "http://s3/signed/seg_00001.ts?X-Amz-Signature=abc"}
    )
    assert "http://s3/signed/seg_00001.ts?X-Amz-Signature=abc" in out
    assert "#EXTINF:10.0," in out
    assert "#EXT-X-ENDLIST" in out
    # Dong #EXT khong phai URI; dong khong co trong bang tra bao nguyen.
    assert "seg_00001.ts" not in out.replace("signed/seg_00001.ts", "")


def _settings(**over):
    base = dict(
        storyboard_enabled=True,
        storyboard_max_tiles=250,
        storyboard_min_duration_seconds=30.0,
        ffmpeg_storyboard_timeout_seconds=60.0,
        storage_backend="local",
        storyboard_media_base_url="",
    )
    base.update(over)
    return SimpleNamespace(**base)


class _FakeLocalStorage:
    supports_local_path = True

    def __init__(self, path: str):
        self._path = path

    def resolve(self, key: str) -> str:
        return self._path


def test_make_storyboard_disabled_skips():
    import asyncio

    out, k, ok = asyncio.run(
        sb_worker.make_storyboard(_FakeLocalStorage("x.m3u8"), "b", "b/index.m3u8", 100, _settings(storyboard_enabled=False))
    )
    assert ok is False and k == "b/storyboard.jpg" and out == ""


def test_make_storyboard_telegram_without_loopback_skips():
    import asyncio

    storage = SimpleNamespace(supports_local_path=False)
    out, k, ok = asyncio.run(
        sb_worker.make_storyboard(storage, "b", "b/index.m3u8", 3600, _settings(storage_backend="telegram"))
    )
    assert ok is False and out == ""


def test_build_presigned_manifest_rewrites_query_and_map_uris():
    body = (
        "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:10.0,\n"
        "seg_00001.ts?X-Amz-Expires=3600\n#EXT-X-ENDLIST\n"
    )
    out = sb_worker.build_presigned_manifest(
        body,
        {
            "seg_00001.ts": "http://s3/signed/seg_00001.ts?sig=1",
            "init.mp4": "http://s3/signed/init.mp4?sig=2",
        },
    )
    assert "http://s3/signed/seg_00001.ts?sig=1" in out
    assert 'URI="http://s3/signed/init.mp4?sig=2"' in out


def test_fetch_manifest_text_uses_timeout_kwarg(monkeypatch):
    captured: dict = {}

    class _Resp:
        text = "#EXTM3U\n"

        def raise_for_status(self):
            captured["raised"] = True

    def fake_get(url, **kw):
        captured["url"] = url
        captured["kw"] = kw
        return _Resp()

    monkeypatch.setattr(sb_worker.httpx, "get", fake_get)
    assert sb_worker._fetch_manifest_text("http://x/index.m3u8") == "#EXTM3U\n"
    assert captured["kw"].get("timeout") == 30.0
    assert captured.get("raised") is True


def test_make_storyboard_local_happy_path_uploads_existing_file(tmp_path, monkeypatch):
    import asyncio

    playlist = tmp_path / "index.m3u8"
    playlist.write_text("#EXTM3U\n", encoding="utf-8")
    captured: dict = {}

    async def fake_run(cmd, *, timeout=None):
        captured["cmd"] = cmd
        captured["timeout"] = timeout
        open(cmd[-1], "wb").write(b"\xff\xd8fakejpg")  # SOI: file khong 0 byte

    async def fake_probe(path, *, timeout=None):
        # duration=100 -> interval 1.0, 100 tiles, 10 rows -> 1600x900.
        return {"duration": 100.0, "resolution": "1600x900", "video_codec": "mjpeg", "audio_codec": None}

    monkeypatch.setattr(sb_worker, "run", fake_run)
    monkeypatch.setattr(sb_worker, "ffprobe", fake_probe)
    storage = _FakeLocalStorage(str(playlist))

    out, k, ok = asyncio.run(sb_worker.make_storyboard(storage, "b", "b/index.m3u8", 100, _settings()))
    assert ok is True
    assert k == "b/storyboard.jpg"
    assert os.path.exists(out) and os.path.getsize(out) > 0
    assert captured["cmd"][-1] == out
    assert captured["cmd"][captured["cmd"].index("-i") + 1] == str(playlist)
    assert captured["timeout"] == 60.0
    os.remove(out)


def test_make_storyboard_dim_mismatch_degrades_quietly(tmp_path, monkeypatch):
    import asyncio

    playlist = tmp_path / "index.m3u8"
    playlist.write_text("#EXTM3U\n", encoding="utf-8")

    async def fake_run(cmd, *, timeout=None):
        open(cmd[-1], "wb").write(b"\xff\xd8fakejpg")

    async def fake_probe(path, *, timeout=None):
        return {"duration": 1.0, "resolution": "160x90", "video_codec": "mjpeg", "audio_codec": None}

    monkeypatch.setattr(sb_worker, "run", fake_run)
    monkeypatch.setattr(sb_worker, "ffprobe", fake_probe)
    out, k, ok = asyncio.run(
        sb_worker.make_storyboard(_FakeLocalStorage(str(playlist)), "b", "b/index.m3u8", 100, _settings())
    )
    assert ok is False and out == ""


def test_make_storyboard_ffmpeg_failure_degrades_quietly(tmp_path, monkeypatch):
    import asyncio

    playlist = tmp_path / "index.m3u8"
    playlist.write_text("#EXTM3U\n", encoding="utf-8")

    async def boom(cmd, *, timeout=None):
        raise RuntimeError("ffmpeg exploded")

    monkeypatch.setattr(sb_worker, "run", boom)
    out, k, ok = asyncio.run(
        sb_worker.make_storyboard(_FakeLocalStorage(str(playlist)), "b", "b/index.m3u8", 100, _settings())
    )
    assert ok is False and out == ""
    # Khong de lai file anh roi rac trong temp khi that bai.
    assert not any(f.startswith("sk-storyboard-") for f in os.listdir(os.path.join(tmp_path, "..")))

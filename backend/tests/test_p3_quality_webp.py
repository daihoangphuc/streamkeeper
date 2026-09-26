"""P3: (1) uu tien do net khi chon rendition, (2) thumbnail WebP.

Hai thay doi nay deu co "duong lui" bang bien moi truong, nen test kiem CA HAI
nhanh: bat (mac dinh production) va tat (rollback).
"""
from __future__ import annotations

import asyncio
import os
import tempfile
import types

import pytest

from apps.postprocess_worker.jobs import _make_thumbnail, _thumb_encode_args
from apps.recorder_worker.supervisor import rendition_candidates, select_rendition
from packages.core.settings import Settings


def _r(quality: str, protocol: str) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        quality=quality,
        protocol=protocol,
        url=f"https://cdn.example/{quality}.{protocol}",
        headers=None,
    )


def _labels(items) -> list[str]:
    return [f"{r.quality}:{r.protocol}" for r in items]


# --- Viec so 1: chon rendition ---------------------------------------------

def test_prefer_quality_tries_hls_source_before_flv_hd():
    """Trieu chung Ba Na bao 26/07: xem live thi net, ban ghi lai tut xuong hd.

    Khi `source` chi phat tren HLS ma FLV cao nhat chi la `hd`, thu tu MOI phai
    dat source:hls len dau (recorder van ffprobe truoc khi ghi, nen an toan).
    """
    renditions = [_r("hd", "flv"), _r("sd", "flv"), _r("source", "hls")]
    order = rendition_candidates(renditions, "source", prefer_quality=True, limit=3)
    assert _labels(order)[0] == "source:hls"
    # Van con duong lui trong cung mot lan thu: FLV nam ngay sau.
    assert "hd:flv" in _labels(order)


def test_prefer_quality_still_prefers_flv_at_equal_quality():
    """Cung do net thi FLV vẫn thang HLS (FLV la luong lien tuc, on dinh hon)."""
    renditions = [_r("source", "hls"), _r("source", "flv"), _r("hd", "flv")]
    order = rendition_candidates(renditions, "source", prefer_quality=True, limit=3)
    assert _labels(order)[0] == "source:flv"


def test_legacy_mode_matches_old_select_rendition():
    """prefer_quality=False phai tra ve dung lua chon cu (duong lui tuyet doi)."""
    cases = [
        [_r("hd", "flv"), _r("sd", "flv"), _r("source", "hls")],
        [_r("source", "hls"), _r("source", "flv")],
        [_r("sd", "hls"), _r("source", "hls")],
        [_r("audio_only", "flv"), _r("hd", "hls")],
    ]
    for renditions in cases:
        legacy = select_rendition(renditions, "source")
        first = rendition_candidates(renditions, "source", prefer_quality=False)[0]
        assert (first.quality, first.protocol) == (legacy.quality, legacy.protocol)


def test_candidates_deduped_and_capped():
    dup = _r("source", "hls")
    order = rendition_candidates(
        [dup, dup, _r("hd", "flv"), _r("sd", "flv")], "source",
        prefer_quality=True, limit=2,
    )
    assert len(order) == 2
    assert len(set(_labels(order))) == 2


def test_no_renditions_returns_empty():
    assert rendition_candidates([], "source", prefer_quality=True) == []


def test_prefer_quality_setting_defaults_on_with_env_rollback(monkeypatch):
    monkeypatch.setenv("SECRET_KEY", "x" * 64)
    monkeypatch.setenv("DATABASE_URL", "sqlite+aiosqlite:///./t.db")
    assert Settings(_env_file=None).recorder_prefer_quality is True
    monkeypatch.setenv("RECORDER_PREFER_QUALITY", "false")
    assert Settings(_env_file=None).recorder_prefer_quality is False


# --- Viec so 2: thumbnail WebP ---------------------------------------------

def _settings(**over):
    base = dict(
        env="development",
        secret_key="x" * 64,
        thumbnail_format="webp",
        thumbnail_webp_quality=80,
        thumbnail_webp_compression_level=4,
    )
    base.update(over)
    return Settings(_env_file=None, **base)


def test_thumbnail_format_defaults_to_webp_and_validates():
    assert _settings().thumbnail_format == "webp"
    assert _settings(thumbnail_format="JPEG").thumbnail_format == "jpg"
    with pytest.raises(ValueError):
        _settings(thumbnail_format="png")


def test_webp_encode_args_use_libwebp_and_cheap_compression():
    args = _thumb_encode_args("webp", _settings())
    assert args[:2] == ["-frames:v", "1"]
    assert args[args.index("-vf") + 1] == "scale=w='min(640,iw)':h=-2"
    assert "libwebp" in args
    # compression_level thap = it CPU hon tren VPS 1 core.
    assert args[args.index("-compression_level") + 1] == "4"
    # Duong lui: jpg giu nguyen tham so cu -q:v 4.
    jpg_args = _thumb_encode_args("jpg", _settings())
    assert jpg_args == [
        "-frames:v", "1", "-vf", "scale=w='min(640,iw)':h=-2", "-q:v", "4"
    ]


def test_make_thumbnail_falls_back_to_jpg(monkeypatch):
    """ffmpeg khong co libwebp -> quay ve JPG thay vi mat han thumbnail."""
    calls: list[list[str]] = []

    async def fake_run(cmd, *, timeout=None):
        calls.append(cmd)
        out = cmd[-1]
        if out.endswith(".webp"):
            raise RuntimeError("Unknown encoder 'libwebp'")
        with open(out, "wb") as fh:
            fh.write(b"\xff\xd8jpg")

    monkeypatch.setattr("apps.postprocess_worker.thumbnail.run", fake_run)
    with tempfile.TemporaryDirectory() as sdir:
        path, key, ctype, ok = asyncio.run(
            _make_thumbnail(sdir, "tiktok/u/s1", os.path.join(sdir, "seg.ts"), _settings())
        )
    assert ok is True
    assert key == "tiktok/u/s1/thumb.jpg"
    assert ctype == "image/jpeg"
    assert path.endswith("thumb.jpg")
    assert len(calls) == 2  # thu webp truoc, roi moi den jpg


def test_make_thumbnail_webp_happy_path(monkeypatch):
    async def fake_run(cmd, *, timeout=None):
        with open(cmd[-1], "wb") as fh:
            fh.write(b"RIFFwebp")

    monkeypatch.setattr("apps.postprocess_worker.thumbnail.run", fake_run)
    with tempfile.TemporaryDirectory() as sdir:
        _, key, ctype, ok = asyncio.run(
            _make_thumbnail(sdir, "tiktok/u/s1", os.path.join(sdir, "seg.ts"), _settings())
        )
    assert (ok, key, ctype) == (True, "tiktok/u/s1/thumb.webp", "image/webp")


def test_make_thumbnail_all_failures_report_not_ok(monkeypatch):
    async def fake_run(cmd, *, timeout=None):
        raise RuntimeError("ffmpeg exploded")

    monkeypatch.setattr("apps.postprocess_worker.thumbnail.run", fake_run)
    with tempfile.TemporaryDirectory() as sdir:
        _, _, _, ok = asyncio.run(
            _make_thumbnail(sdir, "tiktok/u/s1", os.path.join(sdir, "seg.ts"), _settings())
        )
    assert ok is False


def test_media_route_serves_webp_mime():
    from apps.api.routers.media import MIME

    assert MIME[".webp"] == "image/webp"
    # Anh cu van phai phuc vu duoc.
    assert MIME[".jpg"] == "image/jpeg"

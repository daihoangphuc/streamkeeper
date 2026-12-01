import os
import tempfile

from apps.postprocess_worker.jobs import _close_playlist, _hls_segments
from packages.core.hls import (
    TRACK_MAP_HEADER,
    inspect_mpegts_stream_mode,
    manifest_has_track_map,
    manifest_needs_sanitization,
    parse_extinf_segments,
    sanitize_vod_manifest,
    total_hls_duration_seconds,
)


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


def test_sanitize_vod_manifest_drops_pts_jumps_and_empty_stubs():
    raw = (
        "#EXTM3U\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-VERSION:6\n"
        "#EXT-X-TARGETDURATION:2595\n"
        "#EXT-X-MEDIA-SEQUENCE:983\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:21.557000,\n"
        "seg_00000.ts\n"
        "#EXTINF:19.597000,\n"
        "seg_00001.ts\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:2591.400000,\n"
        "seg_00250.ts\n"
        "#EXTINF:0.000000,\n"
        "seg_00251.ts\n"
        "#EXTINF:0.000000,\n"
        "seg_00252.ts\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:2588.800000,\n"
        "seg_00380.ts\n"
        "#EXTINF:0.000000,\n"
        "seg_00381.ts\n"
        "#EXTINF:2595.400000,\n"
        "seg_00509.ts\n"
        "#EXTINF:20.000000,\n"
        "seg_00545.ts\n"
        "#EXTINF:10.710000,\n"
        "seg_00546.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    sizes = {
        "seg_00000.ts": 2_851_396,
        "seg_00001.ts": 2_545_708,
        "seg_00250.ts": 83_660,
        "seg_00251.ts": 940,
        "seg_00252.ts": 1128,
        "seg_00380.ts": 39_292,
        "seg_00381.ts": 940,
        "seg_00509.ts": 37_976,
        "seg_00545.ts": 170_328,
        "seg_00546.ts": 95_000,
    }
    assert manifest_needs_sanitization(raw)

    cleaned = sanitize_vod_manifest(raw, segment_sizes=sizes)
    assert not manifest_needs_sanitization(cleaned)
    assert "#EXT-X-TARGETDURATION:22\n" in cleaned
    assert cleaned.count("#EXT-X-DISCONTINUITY") == 1
    assert not cleaned.split("#EXTINF:21.557000,", 1)[0].endswith("#EXT-X-DISCONTINUITY\n")
    assert "#EXT-X-DISCONTINUITY\n#EXTINF:20.000000,\nseg_00545.ts" in cleaned
    assert cleaned.endswith("#EXT-X-ENDLIST\n")
    assert parse_extinf_segments(cleaned) == [
        ("seg_00000.ts", 21.557),
        ("seg_00001.ts", 19.597),
        ("seg_00545.ts", 20.0),
        ("seg_00546.ts", 10.71),
    ]
    assert round(total_hls_duration_seconds(cleaned), 3) == 71.864


def test_sanitize_vod_manifest_fast_path_healthy_playlist():
    healthy = (
        "#EXTM3U\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:20\n"
        "#EXTINF:20.000000,\n"
        "seg_00000.ts\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:15.500000,\n"
        "seg_00001.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    assert not manifest_needs_sanitization(healthy)
    assert sanitize_vod_manifest(healthy) == healthy
    assert (
        sanitize_vod_manifest(
            healthy,
            segment_sizes={"seg_00000.ts": 2_000_000, "seg_00001.ts": 1_500_000},
        )
        == healthy
    )


def test_sanitize_vod_manifest_failsafe_all_broken():
    broken = (
        "#EXTM3U\n"
        "#EXT-X-TARGETDURATION:2595\n"
        "#EXTINF:0.000000,\n"
        "seg_00000.ts\n"
        "#EXTINF:2595.000000,\n"
        "seg_00001.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    assert (
        sanitize_vod_manifest(
            broken,
            segment_sizes={"seg_00000.ts": 940, "seg_00001.ts": 30_000},
        )
        == broken
    )


def test_close_playlist_sanitizes_pts_jumps_and_returns_real_duration():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        with open(os.path.join(tmpdir, "seg_00000.ts"), "wb") as fh:
            fh.write(b"\x00" * 100_000)
        with open(os.path.join(tmpdir, "seg_00001.ts"), "wb") as fh:
            fh.write(b"\x00" * 40_000)
        with open(os.path.join(tmpdir, "seg_00002.ts"), "wb") as fh:
            fh.write(b"\x00" * 940)
        with open(os.path.join(tmpdir, "seg_00003.ts"), "wb") as fh:
            fh.write(b"\x00" * 90_000)

        content = (
            "#EXTM3U\n"
            "#EXT-X-VERSION:6\n"
            "#EXT-X-TARGETDURATION:2591\n"
            "#EXTINF:20.000000,\n"
            "seg_00000.ts\n"
            "#EXTINF:2591.400000,\n"
            "seg_00001.ts\n"
            "#EXTINF:0.000000,\n"
            "seg_00002.ts\n"
            "#EXTINF:15.500000,\n"
            "seg_00003.ts\n"
        )
        with open(playlist, "w", encoding="utf-8") as fh:
            fh.write(content)

        dur = _close_playlist(playlist)
        assert dur == 35.5

        with open(playlist, "r", encoding="utf-8") as fh:
            body = fh.read()
        assert "#EXT-X-ENDLIST" in body
        assert "#EXT-X-TARGETDURATION:20" in body
        assert "seg_00001.ts" not in body
        assert "seg_00002.ts" not in body
        assert "#EXT-X-DISCONTINUITY\n#EXTINF:15.500000,\nseg_00003.ts" in body


def _synthetic_ts_with_streams(stream_types: list[int]) -> bytes:
    pat_payload = bytearray(
        [
            0x00,  # pointer_field
            0x00,  # PAT table_id
            0xB0,
            13,  # section_length = 13
            0x00,
            0x01,
            0xC1,
            0x00,
            0x00,
            0x00,
            0x01,  # program_number = 1
            0xF0,
            0x00,  # PMT PID = 0x1000
            0x00,
            0x00,
            0x00,
            0x00,  # CRC
        ]
    )
    pat_pkt = bytes([0x47, 0x40, 0x00, 0x10]) + pat_payload
    pat_pkt = pat_pkt.ljust(188, b"\xff")

    es_bytes = bytearray()
    for idx, st in enumerate(stream_types, start=1):
        es_bytes.extend([st, 0xE1, idx & 0xFF, 0xF0, 0x00])
    section_len = 9 + len(es_bytes) + 4
    pmt_payload = bytearray(
        [
            0x00,  # pointer_field
            0x02,  # PMT table_id
            0xB0 | ((section_len >> 8) & 0x0F),
            section_len & 0xFF,
            0x00,
            0x01,
            0xC1,
            0x00,
            0x00,
            0xE1,
            0x01,  # PCR PID
            0xF0,
            0x00,  # program_info_length = 0
        ]
    )
    pmt_payload.extend(es_bytes)
    pmt_payload.extend([0x00, 0x00, 0x00, 0x00])  # CRC
    pmt_pkt = (bytes([0x47, 0x50, 0x00, 0x10]) + pmt_payload).ljust(188, b"\xff")
    return pat_pkt + pmt_pkt


def test_inspect_mpegts_stream_mode_pat_pmt():
    assert inspect_mpegts_stream_mode(_synthetic_ts_with_streams([0x1B, 0x0F])) == "av"
    assert inspect_mpegts_stream_mode(_synthetic_ts_with_streams([0x0F])) == "audio"
    assert inspect_mpegts_stream_mode(b"not a transport stream") == "unknown"


def test_sanitize_vod_manifest_annotates_audio_only_and_discontinuity():
    raw = (
        "#EXTM3U\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:20\n"
        "#EXTINF:20.000000,\n"
        "seg_00000.ts\n"
        "#EXTINF:20.000000,\n"
        "seg_00001.ts\n"
        "#EXTINF:20.000000,\n"
        "seg_00002.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    sizes = {
        "seg_00000.ts": 2_600_000,  # ~1040 kbps AV
        "seg_00001.ts": 170_000,  # ~68 kbps AAC audio-only
        "seg_00002.ts": 2_500_000,  # ~1000 kbps back to AV
    }
    annotated = sanitize_vod_manifest(raw, segment_sizes=sizes, annotate_tracks=True)
    assert manifest_has_track_map(annotated)
    assert TRACK_MAP_HEADER in annotated
    assert "#EXTINF:20.000000,\nseg_00000.ts" in annotated
    assert "#EXT-X-DISCONTINUITY\n#EXTINF:20.000000,sk:audio\nseg_00001.ts" in annotated
    assert "#EXT-X-DISCONTINUITY\n#EXTINF:20.000000,\nseg_00002.ts" in annotated
    # Idempotent re-run without segment_sizes keeps annotations & discontinuities intact
    assert sanitize_vod_manifest(annotated, annotate_tracks=True) == annotated


def test_close_playlist_uses_extra_segment_sizes_and_skips_empty_track_map():
    with tempfile.TemporaryDirectory() as tmpdir:
        playlist = os.path.join(tmpdir, "index.m3u8")
        # Streaming upload already deleted .ts files from scratch, so DB sizes are passed via extra_segment_sizes.
        with open(playlist, "w", encoding="utf-8") as fh:
            fh.write(
                "#EXTM3U\n"
                "#EXT-X-VERSION:3\n"
                "#EXT-X-TARGETDURATION:20\n"
                "#EXTINF:20.000000,\n"
                "seg_00000.ts\n"
                "#EXTINF:20.000000,\n"
                "seg_00001.ts\n"
                "#EXTINF:20.000000,\n"
                "seg_00002.ts\n"
                "#EXTINF:20.000000,\n"
                "seg_00003.ts\n"
            )

        dur = _close_playlist(
            playlist,
            extra_segment_sizes={
                "seg_00000.ts": 2_600_000,
                "seg_00001.ts": 940,  # tiny broken stub <= 1880B
                "seg_00002.ts": 170_000,  # audio-only
                "seg_00003.ts": 2_500_000,
            },
        )
        assert dur == 60.0
        with open(playlist, "r", encoding="utf-8") as fh:
            body = fh.read()
        assert manifest_has_track_map(body)
        assert "seg_00001.ts" not in body
        assert "#EXT-X-DISCONTINUITY\n#EXTINF:20.000000,sk:audio\nseg_00002.ts" in body

        # Without local .ts files or extra_segment_sizes, do not stamp an empty track map.
        bare_playlist = os.path.join(tmpdir, "bare.m3u8")
        with open(bare_playlist, "w", encoding="utf-8") as fh:
            fh.write("#EXTM3U\n#EXT-X-TARGETDURATION:20\n#EXTINF:20.000000,\nseg_00000.ts\n")
        assert _close_playlist(bare_playlist) == 20.0
        with open(bare_playlist, "r", encoding="utf-8") as fh:
            assert not manifest_has_track_map(fh.read())

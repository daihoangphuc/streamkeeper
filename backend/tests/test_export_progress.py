from apps.api.routers.recordings import (
    _export_ffmpeg_args,
    _export_ffmpeg_args_with_progress,
    _parse_ffmpeg_progress_line,
)


def test_progress_args_inserts_progress_flags():
    playlist = "http://localhost/test.m3u8"
    out_path = "/tmp/test.mp4"

    orig = _export_ffmpeg_args(playlist, out_path)
    argv = _export_ffmpeg_args_with_progress(playlist, out_path)

    assert argv[0] == "ffmpeg"
    assert "-progress" in argv
    assert "pipe:1" in argv
    assert "-nostats" in argv

    # Kiểm tra xem các cờ quan trọng và mọi phần tử của orig vẫn giữ đúng thứ tự tương đối trong argv mới
    # Một cách đơn giản: duyệt qua argv và tìm các phần tử của orig theo đúng thứ tự.
    it = iter(argv)
    for x in orig:
        assert x in it, f"Element {x} missing or out of relative order in progress argv"

def test_parse_out_time_ms():
    assert _parse_ffmpeg_progress_line("out_time_ms=90500000\n") == 90.5
    assert _parse_ffmpeg_progress_line("out_time_ms=N/A") is None
    assert _parse_ffmpeg_progress_line("frame=123") is None
    assert _parse_ffmpeg_progress_line("rác") is None
    assert _parse_ffmpeg_progress_line("") is None

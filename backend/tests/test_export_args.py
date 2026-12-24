from apps.api.routers.recordings import _export_ffmpeg_args


def test_export_ffmpeg_args_audio_copy_by_default():
    """Mac dinh audio phai duoc COPY, khong ma hoa lai.

    Dich den la file tren dia (seek duoc), moov duoc ghi sau khi mux xong, nen
    aac_adtstoasc du suc dung esds hop le. Ma hoa lai chi tot CPU vo ich.
    """
    argv = _export_ffmpeg_args("dummy.m3u8", "dummy.mp4")

    assert "-c:a" in argv
    assert argv[argv.index("-c:a") + 1] == "copy"

    # Bo loc bat buoc khi nhet luong ADTS tu .ts vao container MP4.
    assert "-bsf:a" in argv
    assert argv[argv.index("-bsf:a") + 1] == "aac_adtstoasc"

    # Khong duoc dat bitrate khi dang copy.
    assert "-b:a" not in argv

    for i, item in enumerate(argv):
        if item == "-c":
            assert argv[i + 1] != "copy"


def test_export_ffmpeg_args_video_codec():
    """Khẳng định video vẫn được copy. Khẳng định "-c:v" có trong argv và giá trị

    ngay sau nó là "copy".
    """
    argv = _export_ffmpeg_args("dummy.m3u8", "dummy.mp4")

    assert "-c:v" in argv
    idx = argv.index("-c:v")
    assert argv[idx + 1] == "copy"


def test_export_ffmpeg_args_audio_reencode_fallback():
    """Duong lui: copy_audio=False thi phai ma hoa lai AAC 128k va bo aac_adtstoasc.

    Nhanh nay chay khi luot copy dau tien that bai (luong khong phai AAC hoac
    ADTS hong).
    """
    argv = _export_ffmpeg_args("dummy.m3u8", "dummy.mp4", copy_audio=False)

    assert argv[argv.index("-c:a") + 1] == "aac"
    assert "-b:a" in argv
    assert argv[argv.index("-b:a") + 1] == "128k"
    assert "-bsf:a" not in argv


def test_export_ffmpeg_args_fragmented_mp4_flags():
    """Khẳng định cờ faststart còn nguyên. Khẳng định giá trị đi sau
    "-movflags" đúng bằng "+faststart", và phần tử cuối cùng của argv là "dummy.mp4".
    """
    argv = _export_ffmpeg_args("dummy.m3u8", "dummy.mp4")

    assert "-movflags" in argv
    idx = argv.index("-movflags")
    assert argv[idx + 1] == "+faststart"
    assert argv[-1] == "dummy.mp4"


def test_export_ffmpeg_args_playlist_path_and_extensions():
    """Khẳng định đường dẫn playlist được truyền đúng, chỉ mở rộng ts/m3u8
    và thu hẹp protocol_whitelist theo loại nguồn (local vs HTTP).
    """
    playlist_path = "/path/to/some/custom_playlist.m3u8"
    argv = _export_ffmpeg_args(playlist_path, "dummy.mp4")

    assert "-i" in argv
    idx = argv.index("-i")
    assert argv[idx + 1] == playlist_path

    assert "-allowed_extensions" in argv
    idx_ext = argv.index("-allowed_extensions")
    assert argv[idx_ext + 1] == "ts,m3u8,m4s,mp4"

    assert "-protocol_whitelist" in argv
    idx_proto = argv.index("-protocol_whitelist")
    assert argv[idx_proto + 1] == "file,crypto"

    http_argv = _export_ffmpeg_args("http://127.0.0.1:8000/media/x/index.m3u8", "dummy.mp4")
    assert http_argv[http_argv.index("-protocol_whitelist") + 1] == "file,http,https,tcp,tls,crypto"


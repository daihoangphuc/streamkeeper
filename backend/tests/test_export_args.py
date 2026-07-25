from apps.api.routers.recordings import _export_ffmpeg_args


def test_export_ffmpeg_args_audio_codec():
    """Khẳng định audio không được copy. Khẳng định "-c:a" có trong argv và giá trị

    ngay sau nó là "aac". Khẳng định argv không chứa phần tử "-c" đứng riêng lẻ
    theo sau là "copy".
    """
    argv = _export_ffmpeg_args("dummy.m3u8")
    
    assert "-c:a" in argv
    idx = argv.index("-c:a")
    assert argv[idx + 1] == "aac"
    
    for i, item in enumerate(argv):
        if item == "-c":
            assert argv[i + 1] != "copy"


def test_export_ffmpeg_args_video_codec():
    """Khẳng định video vẫn được copy. Khẳng định "-c:v" có trong argv và giá trị

    ngay sau nó là "copy".
    """
    argv = _export_ffmpeg_args("dummy.m3u8")
    
    assert "-c:v" in argv
    idx = argv.index("-c:v")
    assert argv[idx + 1] == "copy"


def test_export_ffmpeg_args_audio_bitrate():
    """Khẳng định bitrate audio được đặt. Khẳng định "-b:a" có trong argv và giá

    trị ngay sau nó là "128k".
    """
    argv = _export_ffmpeg_args("dummy.m3u8")
    
    assert "-b:a" in argv
    idx = argv.index("-b:a")
    assert argv[idx + 1] == "128k"


def test_export_ffmpeg_args_fragmented_mp4_flags():
    """Khẳng định cờ fragmented MP4 còn nguyên. Khẳng định giá trị đi sau

    "-movflags" đúng bằng "+frag_keyframe+empty_moov+default_base_moof", và phần
    tử cuối cùng của argv là "pipe:1".
    """
    argv = _export_ffmpeg_args("dummy.m3u8")
    
    assert "-movflags" in argv
    idx = argv.index("-movflags")
    assert argv[idx + 1] == "+frag_keyframe+empty_moov+default_base_moof"
    assert argv[-1] == "pipe:1"


def test_export_ffmpeg_args_playlist_path_and_extensions():
    """Khẳng định đường dẫn playlist được truyền đúng. Khẳng định giá trị đi ngay

    sau "-i" đúng bằng đường dẫn đó, và "-allowed_extensions" được theo sau bởi
    "ALL".
    """
    playlist_path = "/path/to/some/custom_playlist.m3u8"
    argv = _export_ffmpeg_args(playlist_path)
    
    assert "-i" in argv
    idx = argv.index("-i")
    assert argv[idx + 1] == playlist_path
    
    assert "-allowed_extensions" in argv
    idx_ext = argv.index("-allowed_extensions")
    assert argv[idx_ext + 1] == "ALL"

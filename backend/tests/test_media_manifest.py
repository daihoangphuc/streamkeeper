from apps.api.routers.media import _rewrite_manifest


def test_rewrite_manifest():
    text = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        "#EXTINF:6.000000,\n"
        "seg_00000.ts\n"
        "\n"
        "#EXTINF:6.000000,\n"
        "seg_00001.ts?already=1\n"
        "#EXTINF:6.000000,\n"
        "seg_00002.ts\n"
    )
    
    exp = "123456"
    sig = "abcdef"
    
    rewritten = _rewrite_manifest(text, exp, sig)
    
    lines = rewritten.splitlines()
    
    assert lines[0] == "#EXTM3U"
    assert lines[1] == "#EXT-X-VERSION:3"
    assert lines[2] == "#EXTINF:6.000000,"
    assert lines[3] == "seg_00000.ts?exp=123456&sig=abcdef&p=1"
    assert lines[4] == ""
    assert lines[5] == "#EXTINF:6.000000,"
    assert lines[6] == "seg_00001.ts?already=1"
    assert lines[7] == "#EXTINF:6.000000,"
    assert lines[8] == "seg_00002.ts?exp=123456&sig=abcdef&p=1"

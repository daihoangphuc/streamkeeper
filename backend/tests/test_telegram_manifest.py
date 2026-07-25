import pytest
from apps.api.routers._telegram_media import _rewrite_manifest


def test_rewrite_manifest():
    manifest_content = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:3\n"
        "#EXT-X-TARGETDURATION:6\n"
        "#EXTINF:6.000000,\n"
        "seg_00000.ts\n"
        "#EXTINF:6.000000,\n"
        "seg_00001.ts?already_has_params=true\n"
        "#EXT-X-ENDLIST\n"
    )

    rewritten = _rewrite_manifest(manifest_content, exp="123456", sig="abcdef")
    
    lines = rewritten.splitlines()
    
    assert lines[0] == "#EXTM3U"
    assert lines[1] == "#EXT-X-VERSION:3"
    assert lines[2] == "#EXT-X-TARGETDURATION:6"
    assert lines[3] == "#EXTINF:6.000000,"
    assert lines[4] == "seg_00000.ts?exp=123456&sig=abcdef&p=1"
    assert lines[5] == "#EXTINF:6.000000,"
    # should NOT append if it already has "?"
    assert lines[6] == "seg_00001.ts?already_has_params=true"
    assert lines[7] == "#EXT-X-ENDLIST"

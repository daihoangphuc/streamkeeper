"""Finding 17b: split part-renames must survive recorder playlist clobbering.

The splitter persists a per-segment sidecar; finalize re-applies it (recorder
stopped) so the uploaded manifest references the parts that have file_ids.
"""
import os

from apps.postprocess_worker.finalize import _reapply_split_sidecars
from packages.storage.telegram_splitter import _write_split_sidecar


def test_split_sidecar_reapply_restores_parts_and_is_idempotent(tmp_path):
    sdir = str(tmp_path)
    pl = os.path.join(sdir, "index.m3u8")
    with open(pl, "w", encoding="utf-8") as fh:
        fh.write(
            "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:8\n"
            "#EXTINF:8.0,\nseg_00000.ts\n#EXTINF:8.0,\nseg_00001.ts\n#EXT-X-ENDLIST\n"
        )
    _write_split_sidecar(
        os.path.join(sdir, "seg_00000.ts.sk_parts.json"),
        "seg_00000.ts",
        [("seg_00000_p00.ts", 4.0), ("seg_00000_p01.ts", 4.0)],
    )
    _reapply_split_sidecars(sdir, pl)
    with open(pl, encoding="utf-8") as fh:
        body = fh.read()
    assert "seg_00000_p00.ts" in body
    assert "seg_00000_p01.ts" in body
    assert "seg_00001.ts" in body
    assert "\nseg_00000.ts\n" not in body
    assert "#EXT-X-ENDLIST" in body
    _reapply_split_sidecars(sdir, pl)
    with open(pl, encoding="utf-8") as fh:
        body2 = fh.read()
    assert body2.count("seg_00000_p00.ts") == 1


def test_reapply_noop_when_no_sidecar(tmp_path):
    sdir = str(tmp_path)
    pl = os.path.join(sdir, "index.m3u8")
    original = "#EXTM3U\n#EXTINF:8.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n"
    with open(pl, "w", encoding="utf-8") as fh:
        fh.write(original)
    _reapply_split_sidecars(sdir, pl)
    with open(pl, encoding="utf-8") as fh:
        assert fh.read() == original

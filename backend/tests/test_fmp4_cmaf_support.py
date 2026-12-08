"""Comprehensive tests for opt-in CMAF / fMP4 (.m4s + init.mp4, HLS v7 #EXT-X-MAP) support."""
from __future__ import annotations

import os
import struct
import time
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from apps.api.export_engine import (
    export_ffmpeg_args,
    export_reencode_args,
    write_cached_export_playlist,
)
from apps.api.main import app
from apps.api.routers.media import _rewrite_manifest
from apps.postprocess_worker.deletion import delete_recording_objects
from apps.postprocess_worker.edge_salvage import _build_vod_manifest_text
from apps.postprocess_worker.window_finalize import (
    _extract_init_for_range,
    build_sliced_vod_manifest,
)
from apps.recorder_worker import supervisor
from packages.core.hls import (
    extract_ext_x_map_uri,
    filter_hls_manifest_by_range,
    is_safe_hls_init,
    sanitize_vod_manifest,
    validate_safe_hls_manifest,
)
from packages.db.models import (
    Base,
    Platform,
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    WorkerNode,
)
from packages.db.recording_windows import parse_seg_index
from packages.db.session import engine, session_scope
from packages.storage.r2_offload import is_r2_early_segment_key, mirror_early_segment_to_r2
from packages.storage.s3_byos import _content_type_for_name, _discover_local_artifacts
from packages.storage.signing import SignedUrlMixin


def _make_bmff_box(box_type: bytes, payload: bytes = b"\x00" * 16) -> bytes:
    size = 8 + len(payload)
    return struct.pack(">I", size) + box_type + payload


class _DummySigner(SignedUrlMixin):
    def __init__(self, secret: str = "test-secret") -> None:
        self._secret = secret.encode("utf-8")
        self._expiry = 3600


def test_hls_validate_manifest_allows_safe_ext_x_map_and_blocks_lfi_ssrf():
    valid_fmp4 = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        "#EXT-X-TARGETDURATION:6\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        "#EXT-X-INDEPENDENT-SEGMENTS\n"
        '#EXT-X-MAP:URI="init.mp4"\n'
        "#EXTINF:6.000000,\n"
        "seg_00000.m4s\n"
        "#EXT-X-DISCONTINUITY\n"
        '#EXT-X-MAP:URI="init_00001.mp4"\n'
        "#EXTINF:5.500000,\n"
        "seg_00001.m4s\n"
        "#EXT-X-ENDLIST\n"
    )
    assert validate_safe_hls_manifest(valid_fmp4) is True
    assert is_safe_hls_init("init.mp4") is True
    assert is_safe_hls_init("init_00012.mp4") is True
    assert is_safe_hls_init("init_12.mp4") is False
    assert is_safe_hls_init("../init.mp4") is False
    assert is_safe_hls_init("final.mp4") is False
    assert extract_ext_x_map_uri('#EXT-X-MAP:URI="init.mp4"') == "init.mp4"
    assert (
        extract_ext_x_map_uri('#EXT-X-MAP:URI="init_00010.mp4?exp=123&sig=abc&p=1"', allow_query=True)
        == "init_00010.mp4"
    )
    assert extract_ext_x_map_uri('#EXT-X-MAP:URI="init.mp4?exp=123"', allow_query=False) is None

    # Every malicious #EXT-X-MAP / LFI / SSRF payload MUST remain strictly rejected.
    malicious_payloads = [
        '#EXTM3U\n#EXT-X-MAP:URI="/etc/passwd"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-MAP:URI="file:///etc/passwd"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-MAP:URI="http://169.254.169.254/latest/meta-data/"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-MAP:URI="../init.mp4"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-MAP:URI="other.mp4"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-MAP:URI="init.mp4",BYTERANGE="100@0"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="init.mp4"\n#EXTINF:6.0,\nseg_00000.m4s\n',
        "#EXTM3U\n#EXTINF:6.0,\nfoo.m4s\n",
    ]
    for bad in malicious_payloads:
        assert validate_safe_hls_manifest(bad) is False, f"expected rejection for: {bad!r}"
        assert validate_safe_hls_manifest(bad, allow_query=True) is False


def test_filter_and_sanitize_fmp4_manifest_preserve_active_ext_x_map():
    manifest = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        "#EXT-X-TARGETDURATION:6\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXT-X-PLAYLIST-TYPE:VOD\n"
        '#EXT-X-MAP:URI="init.mp4"\n'
        "#EXTINF:0.000000,\n"
        "seg_00000.m4s\n"
        "#EXTINF:6.000000,\n"
        "seg_00001.m4s\n"
        "#EXT-X-DISCONTINUITY\n"
        '#EXT-X-MAP:URI="init_00002.mp4"\n'
        "#EXTINF:6.000000,\n"
        "seg_00002.m4s\n"
        "#EXTINF:6.000000,\n"
        "seg_00003.m4s\n"
        "#EXT-X-ENDLIST\n"
    )
    # Dropping broken 0s seg_00000.m4s must carry init.mp4 onto seg_00001.m4s
    sanitized = sanitize_vod_manifest(
        manifest,
        segment_sizes={
            "seg_00000.m4s": 64,
            "seg_00001.m4s": 512_000,
            "seg_00002.m4s": 520_000,
            "seg_00003.m4s": 530_000,
        },
        annotate_tracks=False,
    )
    assert "seg_00000.m4s" not in sanitized
    assert '#EXT-X-MAP:URI="init.mp4"' in sanitized
    assert sanitized.index('#EXT-X-MAP:URI="init.mp4"') < sanitized.index("seg_00001.m4s")
    assert sanitized.index('#EXT-X-MAP:URI="init_00002.mp4"') < sanitized.index("seg_00002.m4s")

    # Slicing to [2..3] must emit init_00002.mp4 (not init.mp4)
    sliced = filter_hls_manifest_by_range(manifest, (2, 3))
    assert '#EXT-X-MAP:URI="init_00002.mp4"' in sliced
    assert '#EXT-X-MAP:URI="init.mp4"' not in sliced
    assert "seg_00002.m4s" in sliced and "seg_00003.m4s" in sliced
    assert "seg_00001.m4s" not in sliced


def test_rewrite_manifest_and_prefix_signing_for_fmp4_clips():
    signer = _DummySigner("clip-secret")
    exp = int(time.time()) + 3600
    prefix = "tiktok/alice/sess1"
    sig = signer._sign_prefix(prefix, exp, seg_range="10-20", manifest_name="clip_abc.m3u8")

    # Signed range-scoped prefix must allow init.mp4, init_00010.mp4, and in-range .m4s
    assert signer.verify_prefix(f"{prefix}/init.mp4", str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8")
    assert signer.verify_prefix(f"{prefix}/init_00010.mp4", str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8")
    assert signer.verify_prefix(f"{prefix}/seg_00015.m4s", str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8")
    assert not signer.verify_prefix(f"{prefix}/seg_00021.m4s", str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8")
    assert not signer.verify_prefix(f"{prefix}/final.mp4", str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8")

    manifest = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        '#EXT-X-MAP:URI="init.mp4"\n'
        "#EXTINF:6.000,\n"
        "seg_00010.m4s\n"
        "#EXT-X-ENDLIST\n"
    )
    rewritten = _rewrite_manifest(
        manifest, str(exp), sig, seg_range="10-20", manifest_name="clip_abc.m3u8"
    )
    assert f'#EXT-X-MAP:URI="init.mp4?exp={exp}&sig={sig}&p=1&r=10-20&m=clip_abc.m3u8"' in rewritten
    assert f"seg_00010.m4s?exp={exp}&sig={sig}&p=1&r=10-20&m=clip_abc.m3u8" in rewritten
    assert parse_seg_index("tiktok/alice/sess1/seg_00010.m4s") == 10


def test_r2_early_segment_key_and_mime_for_fmp4(tmp_path):
    assert is_r2_early_segment_key("sess1/init.mp4", max_segments=2) is True
    assert is_r2_early_segment_key("sess1/init_00005.mp4", max_segments=2) is True
    assert is_r2_early_segment_key("sess1/seg_00000.m4s", max_segments=2) is True
    assert is_r2_early_segment_key("sess1/seg_00001.m4s", max_segments=2) is True
    assert is_r2_early_segment_key("sess1/seg_00002.m4s", max_segments=2) is False
    assert is_r2_early_segment_key("sess1/final.mp4", max_segments=2) is False

    init_file = tmp_path / "init.mp4"
    seg_file = tmp_path / "seg_00000.m4s"
    init_file.write_bytes(_make_bmff_box(b"ftyp"))
    seg_file.write_bytes(_make_bmff_box(b"styp"))

    captured: list[tuple[str, str]] = []

    class _FakeClient:
        async def put_file(self, _local_path: str, key: str, content_type: str, **_kw):
            captured.append((key, content_type))
            return True

    fake_settings = SimpleNamespace(r2_offload_early_segments=2)

    import asyncio

    with patch("packages.storage.r2_offload.build_r2_client", return_value=_FakeClient()):
        assert asyncio.run(mirror_early_segment_to_r2(fake_settings, str(init_file), "s/init.mp4"))
        assert asyncio.run(mirror_early_segment_to_r2(fake_settings, str(seg_file), "s/seg_00000.m4s"))

    assert captured == [
        ("hot/s/init.mp4", "video/mp4"),
        ("hot/s/seg_00000.m4s", "video/iso.segment"),
    ]


@pytest.mark.asyncio
async def test_export_engine_fmp4_extensions_and_cached_playlist(tmp_path):
    args = export_ffmpeg_args("http://127.0.0.1:8000/media/s/index.m3u8", str(tmp_path / "out.mp4"))
    idx = args.index("-allowed_extensions")
    assert args[idx + 1] == "ts,m3u8,m4s,mp4"

    re_args = export_reencode_args("http://127.0.0.1:8000/media/s/index.m3u8", str(tmp_path / "out.mp4"))
    ridx = re_args.index("-allowed_extensions")
    assert re_args[ridx + 1] == "ts,m3u8,m4s,mp4"

    cache_dir = tmp_path / "cache" / "s"
    cache_dir.mkdir(parents=True)
    init_path = cache_dir / "init.mp4"
    seg_path = cache_dir / "seg_00000.m4s"
    init_path.write_bytes(_make_bmff_box(b"ftyp"))
    seg_path.write_bytes(_make_bmff_box(b"styp"))

    manifest = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:7\n"
        "#EXT-X-TARGETDURATION:6\n"
        '#EXT-X-MAP:URI="init.mp4"\n'
        "#EXTINF:6.000,\n"
        "seg_00000.m4s\n"
        "#EXT-X-ENDLIST\n"
    )

    class _FakeStorage:
        def prefix_of(self, key: str) -> str:
            return key.rsplit("/", 1)[0]

        def cache_path_for(self, key: str) -> str:
            return str(tmp_path / "cache" / key)

    with patch(
        "apps.api.routers._telegram_media._load_clean_manifest_body",
        new=AsyncMock(return_value=manifest),
    ):
        pl = await write_cached_export_playlist(_FakeStorage(), "s/index.m3u8", str(tmp_path), SimpleNamespace())
        assert pl is not None
        content = open(pl, encoding="utf-8").read()
        assert f'#EXT-X-MAP:URI="{str(init_path).replace(os.sep, "/")}"' in content
        assert str(seg_path) in content

        # If init.mp4 is missing from local cache, playlist builder must return None
        init_path.unlink()
        pl_missing = await write_cached_export_playlist(
            _FakeStorage(), "s/index.m3u8", str(tmp_path), SimpleNamespace()
        )
        assert pl_missing is None


def test_window_finalize_salvage_s3_byos_and_supervisor_fmp4(tmp_path):
    # Window finalize sliced fMP4 manifest
    m4s_manifest, dur = build_sliced_vod_manifest(
        [("seg_00010.m4s", 6.0), ("seg_00011.m4s", 6.0)],
        media_sequence=10,
        init_uri="init_00010.mp4",
    )
    assert dur == 12
    assert "#EXT-X-VERSION:7" in m4s_manifest
    assert "#EXT-X-INDEPENDENT-SEGMENTS" in m4s_manifest
    assert '#EXT-X-MAP:URI="init_00010.mp4"' in m4s_manifest

    ts_manifest, _ = build_sliced_vod_manifest([("seg_00000.ts", 6.0)])
    assert "#EXT-X-VERSION:3" in ts_manifest
    assert "#EXT-X-MAP" not in ts_manifest

    # Active init resolution across mid-stream codec change
    master = (
        "#EXTM3U\n"
        '#EXT-X-MAP:URI="init.mp4"\n'
        "#EXTINF:6.0,\nseg_00000.m4s\n"
        '#EXT-X-MAP:URI="init_00010.mp4"\n'
        "#EXTINF:6.0,\nseg_00010.m4s\n"
        "#EXTINF:6.0,\nseg_00012.m4s\n"
    )
    assert _extract_init_for_range(master, 0) == "init.mp4"
    assert _extract_init_for_range(master, 12) == "init_00010.mp4"

    # Edge salvage manifest for fMP4
    salvaged = _build_vod_manifest_text(["seg_00000.m4s", "seg_00001.m4s"], 6.0, init_uri="init.mp4")
    assert "#EXT-X-VERSION:7" in salvaged
    assert '#EXT-X-MAP:URI="init.mp4"' in salvaged

    # S3 BYOS artifact discovery & MIME
    sess_dir = tmp_path / "sess"
    sess_dir.mkdir()
    (sess_dir / "index.m3u8").write_text(salvaged, encoding="utf-8")
    (sess_dir / "init.mp4").write_bytes(_make_bmff_box(b"ftyp"))
    (sess_dir / "seg_00000.m4s").write_bytes(_make_bmff_box(b"styp"))
    (sess_dir / "seg_00001.m4s").write_bytes(_make_bmff_box(b"styp"))
    rec = SimpleNamespace(
        session_id=uuid.uuid4(),
        storage_key="tiktok/alice/sess/index.m3u8",
        thumbnail_key=None,
        format="hls",
        start_seg_idx=0,
        end_seg_idx=0,
    )
    found = _discover_local_artifacts(rec, local_scratch_dir=str(sess_dir))
    rel_keys = [rel for _, rel in found]
    assert "tiktok/alice/sess/init.mp4" in rel_keys
    assert "tiktok/alice/sess/seg_00000.m4s" in rel_keys
    assert "tiktok/alice/sess/seg_00001.m4s" not in rel_keys
    assert _content_type_for_name("seg_00000.m4s") == "video/iso.segment"
    assert _content_type_for_name("init.mp4") == "video/mp4"

    # Supervisor segment helpers
    assert supervisor.segment_names(str(sess_dir)) == ["seg_00000.m4s", "seg_00001.m4s"]
    assert supervisor.init_file_names(str(sess_dir)) == ["init.mp4"]
    assert supervisor.next_segment_index(str(sess_dir)) == 2


@pytest.mark.asyncio
async def test_supervisor_start_ffmpeg_hls_fmp4_and_ts_default(tmp_path):
    captured_cmds: list[list[str]] = []

    async def fake_exec(*cmd, **_kwargs):
        captured_cmds.append(list(cmd))
        return SimpleNamespace(pid=999, returncode=0)

    with patch("asyncio.create_subprocess_exec", side_effect=fake_exec):
        await supervisor.start_ffmpeg_hls(
            "https://example.com/live.flv",
            str(tmp_path / "ts_out"),
            start_number=0,
            discontinuity=False,
            segment_seconds=10,
        )
        await supervisor.start_ffmpeg_hls(
            "https://example.com/live.flv",
            str(tmp_path / "fmp4_out"),
            start_number=0,
            discontinuity=False,
            segment_seconds=10,
            container="fmp4",
        )
        await supervisor.start_ffmpeg_hls(
            "https://example.com/live.flv",
            str(tmp_path / "fmp4_out"),
            start_number=12,
            discontinuity=True,
            segment_seconds=10,
            container="fmp4",
        )

    assert "-hls_segment_type" in captured_cmds[0]
    assert captured_cmds[0][captured_cmds[0].index("-hls_segment_type") + 1] == "mpegts"
    assert any(arg.endswith("seg_%05d.ts") for arg in captured_cmds[0])

    assert captured_cmds[1][captured_cmds[1].index("-hls_segment_type") + 1] == "fmp4"
    assert captured_cmds[1][captured_cmds[1].index("-hls_fmp4_init_filename") + 1] == "init.mp4"
    assert any(arg.endswith("seg_%05d.m4s") for arg in captured_cmds[1])

    assert captured_cmds[2][captured_cmds[2].index("-hls_fmp4_init_filename") + 1] == "init_00012.mp4"


@pytest.mark.asyncio
async def test_nodes_upload_segment_accepts_valid_fmp4_and_rejects_spoofed(monkeypatch):
    from datetime import UTC, datetime, timedelta

    from apps.api.routers import nodes as nodes_mod
    from packages.db.models import EdgeNodeToken

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    node_id = uuid.uuid4()
    raw_token = f"tok-{uuid.uuid4().hex}"
    node_name = f"edge-fmp4-{uuid.uuid4().hex[:6]}"
    sess_id = uuid.uuid4()

    async with session_scope() as db_session:
        plat = Platform(
            code=f"tk_{uuid.uuid4().hex[:6]}",
            display_name="TikTok",
            adapter_class="Dummy",
        )
        db_session.add(plat)
        await db_session.flush()
        target = Target(platform_id=plat.id, external_username=f"u_{uuid.uuid4().hex[:6]}")
        db_session.add(target)
        await db_session.flush()
        node = WorkerNode(
            id=node_id, node_name=node_name, region="default", max_slots=4, status="online"
        )
        db_session.add(node)
        await db_session.flush()
        db_session.add(
            EdgeNodeToken(
                node_id=node_id,
                token_hash=nodes_mod._hash_node_token(raw_token),
                scopes=["upload"],
                expires_at=datetime.now(UTC) + timedelta(days=7),
            )
        )
        db_session.add(
            RecordingSession(
                id=sess_id,
                target_id=target.id,
                status="recording",
                worker_id=node_name,
            )
        )

    uploaded_calls: list[tuple[str, str]] = []

    class _FakeStorage:
        async def upload_file(self, path: str, key: str, content_type: str, **_kw):
            uploaded_calls.append((key, content_type))
            return SimpleNamespace(key=key, size_bytes=os.path.getsize(path))

    monkeypatch.setattr("packages.storage.get_storage", lambda *_a, **_kw: _FakeStorage())
    headers = {"x-node-auth": raw_token}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # Valid init.mp4 (ftyp)
        r_init = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "init.mp4"},
            files={"file": ("init.mp4", _make_bmff_box(b"ftyp"), "video/mp4")},
        )
        assert r_init.status_code == 200, r_init.text

        # Valid seg_00000.m4s (styp + moof)
        r_m4s = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "seg_00000.m4s"},
            files={
                "file": (
                    "seg_00000.m4s",
                    _make_bmff_box(b"styp") + _make_bmff_box(b"moof"),
                    "video/iso.segment",
                )
            },
        )
        assert r_m4s.status_code == 200, r_m4s.text
        assert uploaded_calls == [
            (f"{sess_id}/init.mp4", "video/mp4"),
            (f"{sess_id}/seg_00000.m4s", "video/iso.segment"),
        ]

        # Spoofed init.mp4 magic -> 415
        r_bad_init = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "init.mp4"},
            files={"file": ("init.mp4", b"NOT_AN_ISO_BMFF_BOX_DATA", "video/mp4")},
        )
        assert r_bad_init.status_code == 415

        # Arbitrary .mp4 filename -> 400
        r_bad_name = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "final.mp4"},
            files={"file": ("final.mp4", _make_bmff_box(b"ftyp"), "video/mp4")},
        )
        assert r_bad_name.status_code == 400

        # Wrong MIME for .m4s -> 415
        r_bad_mime = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "seg_00001.m4s"},
            files={"file": ("seg_00001.m4s", _make_bmff_box(b"styp"), "video/mp2t")},
        )
        assert r_bad_mime.status_code == 415

        # Oversized init.mp4 (> 1 MiB) -> 415
        big_init = _make_bmff_box(b"ftyp", b"\x00" * (1024 * 1024 + 64))
        r_big_init = await client.post(
            "/api/v1/nodes/upload-segment",
            headers=headers,
            data={"session_id": str(sess_id), "filename": "init.mp4"},
            files={"file": ("init.mp4", big_init, "video/mp4")},
        )
        assert r_big_init.status_code == 415


@pytest.mark.asyncio
async def test_shared_fmp4_deletion_protects_init_mp4_for_other_clips(monkeypatch):
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    sid = uuid.uuid4()
    prefix = f"tiktok/alice/{sid}"
    clip_a_id = uuid.uuid4()
    clip_b_id = uuid.uuid4()

    async with session_scope() as s:
        plat = Platform(
            code=f"del_{uuid.uuid4().hex[:6]}",
            display_name="TikTok",
            adapter_class="Dummy",
        )
        s.add(plat)
        await s.flush()
        target = Target(platform_id=plat.id, external_username=f"alice_{uuid.uuid4().hex[:6]}")
        s.add(target)
        await s.flush()
        s.add(RecordingSession(id=sid, target_id=target.id, status="finished"))
        await s.flush()
        s.add(
            RecordingFile(
                id=clip_a_id,
                session_id=sid,
                storage_key=f"{prefix}/clip_a.m3u8",
                format="hls",
                start_seg_idx=0,
                end_seg_idx=1,
                state="deleting",
            )
        )
        s.add(
            RecordingFile(
                id=clip_b_id,
                session_id=sid,
                storage_key=f"{prefix}/clip_b.m3u8",
                format="hls",
                start_seg_idx=1,
                end_seg_idx=2,
                state="active",
            )
        )
        for key in (
            f"{prefix}/clip_a.m3u8",
            f"{prefix}/clip_b.m3u8",
            f"{prefix}/init.mp4",
            f"{prefix}/seg_00000.m4s",
            f"{prefix}/seg_00001.m4s",
            f"{prefix}/seg_00002.m4s",
        ):
            s.add(
                TelegramObject(
                    storage_key=key,
                    file_id=f"fid-{key}",
                    size_bytes=1024,
                    content_type="application/octet-stream",
                    state="uploaded",
                )
            )

    deleted_exact: list[str] = []

    class _FakeStorage:
        async def delete_exact_keys(self, keys: list[str]) -> None:
            deleted_exact.extend(keys)
            async with session_scope() as s:
                from sqlalchemy import update

                await s.execute(
                    update(TelegramObject)
                    .where(TelegramObject.storage_key.in_(keys))
                    .values(state="deleted")
                )

    monkeypatch.setattr("apps.postprocess_worker.deletion.get_storage", lambda *_a, **_kw: _FakeStorage())
    monkeypatch.setattr(
        "apps.postprocess_worker.deletion.delete_r2_objects_best_effort",
        AsyncMock(return_value=0),
    )

    await delete_recording_objects(clip_a_id)

    assert f"{prefix}/clip_a.m3u8" in deleted_exact
    assert f"{prefix}/seg_00000.m4s" in deleted_exact
    # Protected for clip_b:
    assert f"{prefix}/init.mp4" not in deleted_exact
    assert f"{prefix}/seg_00001.m4s" not in deleted_exact
    assert f"{prefix}/seg_00002.m4s" not in deleted_exact
    assert f"{prefix}/clip_b.m3u8" not in deleted_exact


@pytest.mark.asyncio
async def test_nodes_register_and_heartbeat_sync_hls_container_from_master(monkeypatch):
    from datetime import UTC, datetime, timedelta

    from apps.api.routers import nodes as nodes_mod
    from packages.core.settings import get_settings
    from packages.db.models import EdgeNodeToken

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    node_id = uuid.uuid4()
    raw_token = f"tok-sync-{uuid.uuid4().hex}"
    node_name = f"edge-sync-{uuid.uuid4().hex[:6]}"

    async with session_scope() as db_session:
        db_session.add(
            WorkerNode(
                id=node_id, node_name=node_name, region="default", max_slots=4, status="online"
            )
        )
        await db_session.flush()
        db_session.add(
            EdgeNodeToken(
                node_id=node_id,
                token_hash=nodes_mod._hash_node_token(raw_token),
                scopes=["heartbeat"],
                expires_at=datetime.now(UTC) + timedelta(days=7),
            )
        )

    real_settings = get_settings()
    monkeypatch.setattr(real_settings, "hls_container", "fmp4")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_reg = await client.post(
            "/api/v1/nodes/register",
            headers={"x-node-auth": raw_token},
            json={"node_name": node_name, "region": "default", "max_slots": 4},
        )
        assert r_reg.status_code == 200, r_reg.text
        assert r_reg.json()["hls_container"] == "fmp4"

        r_hb = await client.post(
            "/api/v1/nodes/heartbeat",
            headers={"x-node-auth": raw_token},
            json={
                "node_name": node_name,
                "cpu_usage_pct": 5.0,
                "memory_usage_pct": 10.0,
                "disk_free_gb": 20.0,
                "active_slots": 0,
                "active_session_ids": [],
            },
        )
        assert r_hb.status_code == 200, r_hb.text
        assert r_hb.json()["hls_container"] == "fmp4"

        monkeypatch.setattr(real_settings, "hls_container", "ts")
        r_hb_ts = await client.post(
            "/api/v1/nodes/heartbeat",
            headers={"x-node-auth": raw_token},
            json={
                "node_name": node_name,
                "cpu_usage_pct": 5.0,
                "memory_usage_pct": 10.0,
                "disk_free_gb": 20.0,
                "active_slots": 0,
                "active_session_ids": [],
            },
        )
        assert r_hb_ts.status_code == 200, r_hb_ts.text
        assert r_hb_ts.json()["hls_container"] == "ts"

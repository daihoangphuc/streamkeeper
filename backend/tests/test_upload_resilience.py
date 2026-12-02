"""Regression tests for HLS manifest validation, archive chat pool, and Telegram failover."""
from __future__ import annotations

import asyncio
import uuid
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from apps.api.auth import hash_api_key
from apps.api.main import app
from packages.core.hls import validate_safe_hls_manifest
from packages.core.settings import Settings
from packages.db.models import Base, Platform, RecordingSession, Target, User
from packages.db.session import engine, session_scope
from packages.storage.telegram_client import TelegramAPIError, TelegramClient


def test_validate_safe_hls_manifest_accepts_ffmpeg_media_sequence():
    ffmpeg_manifest = (
        "#EXTM3U\n"
        "#EXT-X-VERSION:6\n"
        "#EXT-X-TARGETDURATION:11\n"
        "#EXT-X-MEDIA-SEQUENCE:0\n"
        "#EXT-X-INDEPENDENT-SEGMENTS\n"
        "#EXT-X-DISCONTINUITY\n"
        "#EXTINF:10.160000,\n"
        "seg_00000.ts\n"
        "#EXTINF:10.096000,sk:audio\n"
        "seg_00001.ts\n"
        "#EXT-X-ENDLIST\n"
    )
    assert validate_safe_hls_manifest(ffmpeg_manifest) is True

    # Must still reject real #EXT-X-MEDIA tags (with or without colon / URI=)
    assert validate_safe_hls_manifest(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="evil.m3u8"\n'
        "#EXTINF:10.0,\nseg_00000.ts\n"
    ) is False
    assert validate_safe_hls_manifest(
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en"\n'
        "#EXTINF:10.0,\nseg_00000.ts\n"
    ) is False
    assert validate_safe_hls_manifest(
        "#EXTM3U\n#EXT-X-MEDIA TYPE=AUDIO\n#EXTINF:10.0,\nseg_00000.ts\n"
    ) is False


def test_archive_chat_ids_pool_excludes_personal_dm_when_channels_configured():
    settings_mixed = Settings(
        telegram_bot_token="111111:AAA-token-one",
        telegram_chat_id="6756065693",
        telegram_archive_chat_ids="-1005969096083,-1006000489205",
    )
    assert settings_mixed.archive_chat_ids_pool == ["-1005969096083", "-1006000489205"]

    client = TelegramClient(settings_mixed)
    assert client._chat_id == "-1005969096083"
    asyncio.run(client.close())

    # Negative channel primary + negative archive channels keeps all of them
    settings_all_channels = Settings(
        telegram_bot_token="111111:AAA-token-one",
        telegram_chat_id="-1001111",
        telegram_archive_chat_ids="-1002222,-1003333",
    )
    assert settings_all_channels.archive_chat_ids_pool == ["-1001111", "-1002222", "-1003333"]

    # Single positive DM without archive channels still works
    settings_single_dm = Settings(
        telegram_bot_token="111111:AAA-token-one",
        telegram_chat_id="6756065693",
        telegram_archive_chat_ids="",
    )
    assert settings_single_dm.archive_chat_ids_pool == ["6756065693"]


@pytest.mark.asyncio
async def test_send_document_fails_over_across_bot_pool_on_400_chat_not_found(tmp_path):
    bad_tok = "100001:SECRET_BAD_TOKEN_VALUE_1234567890"
    good_tok = "100002:SECRET_GOOD_TOKEN_VALUE_1234567890"
    settings = Settings(
        telegram_bot_token=bad_tok,
        telegram_bot_tokens=f"{bad_tok},{good_tok}",
        telegram_chat_id="-1005969096083",
        telegram_min_upload_interval=0.0,
        telegram_max_retries=2,
    )
    client = TelegramClient(settings)
    seg = tmp_path / "seg_00000.ts"
    payload = b"x" * 188
    seg.write_bytes(payload)

    seen_urls: list[str] = []

    async def fake_post(url, files=None, data=None, **kwargs):
        seen_urls.append(url)
        resp = MagicMock(spec=httpx.Response)
        if bad_tok in url:
            resp.status_code = 400
            resp.json.return_value = {"ok": False, "description": "Bad Request: chat not found"}
            return resp
        resp.status_code = 200
        resp.json.return_value = {
            "ok": True,
            "result": {
                "message_id": 77,
                "document": {"file_id": "fid_ok", "file_size": len(payload)},
            },
        }
        return resp

    try:
        with patch.object(client._client, "post", side_effect=fake_post):
            res = await client.send_document(str(seg), "seg_00000.ts")
        assert res["file_id"] == "fid_ok"
        assert len(seen_urls) == 2
        assert bad_tok in seen_urls[0]
        assert good_tok in seen_urls[1]
        assert client._file_id_tokens.get("fid_ok") == good_tok
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_send_document_error_masks_bot_token_and_preserves_description(tmp_path):
    secret_tok = "999888:SECRET_MUST_NEVER_LEAK_ABCDEFGHIJKLMN"
    settings = Settings(
        telegram_bot_token=secret_tok,
        telegram_chat_id="-1005969096083",
        telegram_min_upload_interval=0.0,
        telegram_max_retries=1,
    )
    client = TelegramClient(settings)
    seg = tmp_path / "seg_00001.ts"
    seg.write_bytes(b"y" * 188)

    resp_400 = MagicMock(spec=httpx.Response)
    resp_400.status_code = 400
    resp_400.json.return_value = {
        "ok": False,
        "description": "Bad Request: need administrator rights in the channel chat",
    }

    try:
        with patch.object(client._client, "post", return_value=resp_400):
            with pytest.raises(TelegramAPIError) as exc_info:
                await client.send_document(str(seg), "seg_00001.ts")
        err = exc_info.value
        assert isinstance(err, httpx.HTTPStatusError)
        assert err.status_code == 400
        assert "need administrator rights" in err.description
        assert secret_tok not in str(err)
        assert secret_tok not in str(err.request.url)
        assert "bot[REDACTED]" in str(err)
    finally:
        await client.close()


def test_upload_manifest_accepts_media_sequence_and_upload_segment_returns_502_on_telegram_error(
    monkeypatch,
):
    admin_key = f"sk_resilience_{uuid.uuid4().hex}"
    node_name = f"resilience-node-{uuid.uuid4().hex[:6]}"

    async def _setup() -> str:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with session_scope() as session:
            from sqlalchemy import select

            plat = (await session.execute(select(Platform).where(Platform.code == "tiktok"))).scalar_one_or_none()
            if plat is None:
                plat = Platform(code="tiktok", display_name="TikTok", adapter_class="TikTokAdapter")
                session.add(plat)
                await session.flush()
            session.add(
                User(
                    id=uuid.uuid4(),
                    email=f"res_{uuid.uuid4().hex[:6]}@ex.com",
                    api_key_hash=hash_api_key(admin_key),
                    role="owner",
                )
            )
            target = Target(
                external_username=f"creator_{uuid.uuid4().hex[:6]}",
                platform_id=plat.id,
                status="active",
                quality_pref="source",
            )
            session.add(target)
            await session.flush()
            sess = RecordingSession(target_id=target.id, status="recording", worker_id=node_name)
            session.add(sess)
            await session.flush()
            return str(sess.id)

    sess_id = asyncio.run(_setup())
    client = TestClient(app)
    prov = client.post(
        "/api/v1/nodes/provision",
        headers={"Authorization": f"Bearer {admin_key}"},
        json={"node_name": node_name, "region": "sg"},
    )
    assert prov.status_code == 200
    worker_token = prov.json()["worker_token"]

    # 1. upload-manifest with real FFmpeg #EXT-X-MEDIA-SEQUENCE:0 succeeds
    async def _ok_upload(path, key, content_type, **_kwargs):
        return SimpleNamespace(key=key, size_bytes=128)

    monkeypatch.setattr("packages.storage.get_storage", lambda *a, **k: SimpleNamespace(upload_file=_ok_upload))
    m_resp = client.post(
        "/api/v1/nodes/upload-manifest",
        data={
            "session_id": sess_id,
            "manifest_content": (
                "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:11\n"
                "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n"
                "#EXTINF:10.000000,\nseg_00000.ts\n"
            ),
        },
        headers={"x-node-auth": worker_token},
    )
    assert m_resp.status_code == 200, m_resp.text

    # 2. upload-segment returns clean 502 (no raw token leak) on TelegramAPIError
    async def _fail_upload(*_args, **_kwargs):
        mock_resp = MagicMock(spec=httpx.Response)
        mock_resp.status_code = 400
        raise TelegramAPIError(
            mock_resp,
            masked_url="https://api.telegram.org/bot[REDACTED]/sendDocument",
            description="Bad Request: chat not found",
        )

    monkeypatch.setattr("packages.storage.get_storage", lambda *a, **k: SimpleNamespace(upload_file=_fail_upload))
    s_resp = client.post(
        "/api/v1/nodes/upload-segment",
        data={"session_id": sess_id, "filename": "seg_00000.ts"},
        files={"file": ("seg_00000.ts", bytes([0x47]) + b"z" * 187, "video/mp2t")},
        headers={"x-node-auth": worker_token},
    )
    assert s_resp.status_code == 502
    assert "chat not found" in s_resp.json()["detail"]

import os
import tempfile
from unittest.mock import AsyncMock, MagicMock

import pytest

from packages.core.settings import Settings
from packages.storage.telegram import TelegramStorage, UploadResult


@pytest.mark.asyncio
async def test_telegram_split_oversized_failure_on_huge_part(monkeypatch):
    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir="/tmp/tg-cache",
    )
    storage = TelegramStorage(settings)

    # Mock DB session
    mock_session = MagicMock()
    mock_session.execute = AsyncMock()
    mock_session.commit = AsyncMock()

    @pytest.fixture(autouse=True)
    def mock_db(monkeypatch):
        @pytest.fixture
        def scope():
            return mock_session

    # We will patch session_scope
    monkeypatch.setattr("packages.storage.telegram.session_scope", MagicMock())

    # We will mock the duration probe
    monkeypatch.setattr("packages.storage.telegram._get_duration", AsyncMock(return_value=10.0))

    # Mock ffmpeg subprocess
    mock_proc = AsyncMock()
    mock_proc.returncode = 0
    mock_proc.communicate = AsyncMock(return_value=(b"", b""))
    monkeypatch.setattr("asyncio.create_subprocess_exec", AsyncMock(return_value=mock_proc))

    # Mock glob.glob to return 1 part file
    monkeypatch.setattr("glob.glob", lambda pat: ["/tmp/scratch/seg_00001_p00.ts"])

    # Mock os.path.getsize for the parts and the parent
    # Parent size = 30MB (> 18MB)
    # Part size = 20MB (> 18MB) -> should trigger error
    def mock_getsize(path):
        if "_p00.ts" in path:
            return 20 * 1024 * 1024
        return 30 * 1024 * 1024

    monkeypatch.setattr("os.path.getsize", mock_getsize)
    monkeypatch.setattr("os.path.exists", lambda path: True)

    # Mock _rewrite_manifest_on_split
    monkeypatch.setattr("packages.storage.telegram._rewrite_manifest_on_split", lambda *args: None)

    # Count calls to upload_file
    upload_file_calls = 0
    original_upload_file = storage.upload_file
    async def mock_upload_file(path, key, content_type):
        nonlocal upload_file_calls
        upload_file_calls += 1
        return await original_upload_file(path, key, content_type)

    monkeypatch.setattr(storage, "upload_file", mock_upload_file)

    # Mock _upload_single to do nothing and return fake UploadResult
    storage._upload_single = AsyncMock(return_value=UploadResult(key="seg_00001_p00.ts", size_bytes=20*1024*1024))

    # Run and assert RuntimeError is raised
    with pytest.raises(RuntimeError, match="cannot split .* below the 18874368 byte Telegram limit"):
        await storage._split_oversized_segment("/tmp/scratch/seg_00001.ts", "session/seg_00001.ts", "video/mp2t", "sha_parent")

    # Assert upload_file was NOT called during the split process (upload_file_calls is 0)
    assert upload_file_calls == 0


@pytest.mark.asyncio
async def test_upload_file_hashes_once(monkeypatch):
    from packages.db.models import Base
    from packages.db.session import engine

    # Setup test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir="/tmp/tg-cache",
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)

    # Counter for hashing
    hash_counter = 0
    from packages.storage import telegram as tg_module
    def mock_calc_sha(path):
        nonlocal hash_counter
        hash_counter += 1
        return "fake_sha256_value_123"

    monkeypatch.setattr(tg_module, "_calc_sha256_sync", mock_calc_sha)

    # Mock client.send_document
    storage.client.send_document = AsyncMock(return_value={
        "file_id": "tg_file_id_789",
        "message_id": 456,
        "chat_id": "-1001234567890",
    })

    with tempfile.TemporaryDirectory() as tmpdir:
        test_file = os.path.join(tmpdir, "small_segment.mp4")
        with open(test_file, "wb") as f:
            f.write(b"fake data")

        # Mock getsize to return small size
        monkeypatch.setattr("os.path.getsize", lambda path: 1000)

        # Call upload_file
        res = await storage.upload_file(test_file, "session/small_segment.mp4", "video/mp4")

        assert res.key == "session/small_segment.mp4"
        assert hash_counter == 1

    # Clean up test DB
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)


@pytest.mark.asyncio
async def test_upload_file_split_failure_records_attempts(monkeypatch, tmp_path):
    """Split failures before _upload_single must still increment attempts + set failed state."""
    from sqlalchemy import select

    from packages.db.models import Base, TelegramObject
    from packages.db.session import engine, session_scope

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    settings = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        telegram_cache_dir=str(tmp_path),
        secret_key="some_test_secret_key_that_is_long_enough_to_pass_validation",
    )
    storage = TelegramStorage(settings)

    oversized = tmp_path / "seg_00066.ts"
    with open(oversized, "wb") as fh:
        fh.truncate(TelegramStorage.MAX_OBJECT_BYTES + 1)

    async def _boom(*args, **kwargs):
        raise RuntimeError("cannot split session/seg_00066.ts below the Telegram limit")

    monkeypatch.setattr(storage, "_split_oversized_segment", _boom)

    with pytest.raises(RuntimeError, match="cannot split"):
        await storage.upload_file(str(oversized), "session/seg_00066.ts", "video/mp2t")

    async with session_scope() as session:
        row = (
            await session.execute(
                select(TelegramObject).where(
                    TelegramObject.storage_key == "session/seg_00066.ts"
                )
            )
        ).scalar_one()
        assert row.state == "failed"
        assert row.attempts == 1
        assert "cannot split" in (row.last_error or "")

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)

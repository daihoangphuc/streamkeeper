import os
import pytest
from packages.core.settings import Settings
from packages.storage.local import LocalStorage


@pytest.fixture
def temp_storage(tmp_path):
    settings = Settings(
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        s3_presign_expiry_seconds=3600,
        local_media_root=str(tmp_path)
    )
    storage = LocalStorage(settings)
    return storage, tmp_path


@pytest.mark.asyncio
async def test_delete_hls_directory(temp_storage):
    storage, tmp_path = temp_storage
    
    # Setup HLS session files
    session_dir = tmp_path / "session_hls"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "index.m3u8").write_text("dummy m3u8 content")
    (session_dir / "seg_00000.ts").write_bytes(b"dummy ts content")
    (session_dir / "thumb.jpg").write_bytes(b"dummy thumb content")

    # Call delete
    await storage.delete("session_hls/index.m3u8", "session_hls/thumb.jpg")

    # Assert whole directory is deleted
    assert not session_dir.exists()


@pytest.mark.asyncio
async def test_delete_mkv_prune_empty_dir(temp_storage):
    storage, tmp_path = temp_storage
    
    # Setup MKV session files
    session_dir = tmp_path / "session_mkv"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "final.mp4").write_bytes(b"dummy video content")
    (session_dir / "thumb.jpg").write_bytes(b"dummy thumb content")

    # Call delete
    await storage.delete("session_mkv/final.mp4", "session_mkv/thumb.jpg")

    # Assert files and directory are gone
    assert not (session_dir / "final.mp4").exists()
    assert not (session_dir / "thumb.jpg").exists()
    assert not session_dir.exists()


@pytest.mark.asyncio
async def test_delete_partial_non_empty_dir(temp_storage):
    storage, tmp_path = temp_storage
    
    # Setup partial files (one to delete, one to keep)
    session_dir = tmp_path / "session_partial"
    session_dir.mkdir(parents=True, exist_ok=True)
    (session_dir / "final.mp4").write_bytes(b"dummy video content")
    (session_dir / "other_file.bin").write_bytes(b"other content")

    # Call delete only for final.mp4
    await storage.delete("session_partial/final.mp4")

    # Assert final.mp4 is gone, but other_file.bin and directory still exist
    assert not (session_dir / "final.mp4").exists()
    assert (session_dir / "other_file.bin").exists()
    assert session_dir.exists()


@pytest.mark.asyncio
async def test_delete_empty_key_and_traversal(temp_storage):
    storage, tmp_path = temp_storage

    # This should not raise any exceptions
    await storage.delete("", "../escape")

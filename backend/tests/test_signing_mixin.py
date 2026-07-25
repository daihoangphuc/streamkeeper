import pytest
import time
from packages.core.settings import Settings
from packages.storage.local import LocalStorage
from packages.storage.telegram import TelegramStorage


def test_signing_mixin_consistency():
    settings_local = Settings(
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        s3_presign_expiry_seconds=3600,
        local_media_root="/tmp/media",
        storage_backend="local",
    )
    
    settings_tg = Settings(
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        s3_presign_expiry_seconds=3600,
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        storage_backend="telegram",
    )

    local_store = LocalStorage(settings_local)
    tg_store = TelegramStorage(settings_tg)

    key = "session_123/index.m3u8"
    exp = int(time.time()) + 1000

    # Ensure local and telegram generate the same signatures
    sig_local = local_store._sign(key, exp, download=False)
    sig_tg = tg_store._sign(key, exp, download=False)
    assert sig_local == sig_tg

    # Ensure prefix signatures are also the same
    prefix_sig_local = local_store._sign_prefix("session_123", exp)
    prefix_sig_tg = tg_store._sign_prefix("session_123", exp)
    assert prefix_sig_local == prefix_sig_tg

    # Verify per-file signature does not work for prefix validation and vice versa
    # Case A: per-file verification with prefix signature should fail
    assert not local_store.verify(key, str(exp), prefix_sig_local, download=False)

    # Case B: prefix verification with per-file signature should fail
    assert not local_store.verify_prefix(key, str(exp), sig_local)

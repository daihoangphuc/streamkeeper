import pytest
from pydantic import ValidationError

from packages.core.settings import Settings


def test_telegram_settings_validation():
    # 1. STORAGE_BACKEND=telegram thiếu token -> ValueError
    with pytest.raises(ValidationError, match="TELEGRAM_BOT_TOKEN is required"):
        Settings(
            storage_backend="telegram",
            telegram_bot_token="",
            telegram_chat_id="-1001234567890",
            secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        )

    # 2. thiếu TELEGRAM_CHAT_ID -> ValueError
    with pytest.raises(ValidationError, match="TELEGRAM_CHAT_ID is required"):
        Settings(
            storage_backend="telegram",
            telegram_bot_token="123456:ABC-DEF",
            telegram_chat_id="",
            secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        )

    # 3. RECORDING_FORMAT=mp4 + telegram -> ValueError
    with pytest.raises(ValidationError, match="requires RECORDING_FORMAT=hls"):
        Settings(
            storage_backend="telegram",
            telegram_bot_token="123456:ABC-DEF",
            telegram_chat_id="-1001234567890",
            recording_format="mkv", # mkv is the other format, mp4 triggers validation error format check
            secret_key="my-test-secret-key-that-is-long-enough-for-sure",
        )

    # 4. HLS_MAX_SEGMENT_MB=19 + telegram -> không ném lỗi, clamping to 18
    s = Settings(
        storage_backend="telegram",
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        hls_max_segment_mb=19,
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )
    assert s.hls_max_segment_mb == 18

    # 5. HLS_MAX_SEGMENT_MB=18 + đủ -> OK
    s2 = Settings(
        storage_backend="telegram",
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        hls_max_segment_mb=18,
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )
    assert s2.hls_max_segment_mb == 18

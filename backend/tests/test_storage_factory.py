import pytest
from packages.core.settings import Settings
from packages.storage import get_storage
from packages.storage.telegram import TelegramStorage
from packages.storage.local import LocalStorage


def test_get_storage_factory():
    settings_tg = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        storage_backend="telegram",
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )
    settings_local = Settings(
        storage_backend="local",
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )

    storage_tg1 = get_storage(settings_tg)
    storage_tg2 = get_storage(settings_tg)

    # TelegramStorage should be cached for the same settings instance
    assert isinstance(storage_tg1, TelegramStorage)
    assert storage_tg1 is storage_tg2

    # LocalStorage should be returned for local backend
    storage_local = get_storage(settings_local)
    assert isinstance(storage_local, LocalStorage)

    # Changing settings instance but same backend should return a new instance
    settings_tg_new = Settings(
        telegram_bot_token="123456:ABC-DEF",
        telegram_chat_id="-1001234567890",
        telegram_api_base="https://api.telegram.org",
        storage_backend="telegram",
        secret_key="my-test-secret-key-that-is-long-enough-for-sure",
    )
    storage_tg_new = get_storage(settings_tg_new)
    assert storage_tg_new is not storage_tg1

"""i18n / EN-VI switching (no network, no DB)."""
from packages.core.i18n import SUPPORTED, normalize_lang, t


def test_supported_languages():
    assert set(SUPPORTED) == {"en", "vi"}


def test_normalize_from_accept_language_and_query():
    assert normalize_lang("vi-VN,vi;q=0.9,en;q=0.8") == "vi"
    assert normalize_lang("en-US,en;q=0.9") == "en"
    assert normalize_lang("vi") == "vi"
    assert normalize_lang(None, default="vi") == "vi"
    assert normalize_lang("fr") == "en"  # unsupported -> default


def test_translations_exist_and_differ():
    for key in ("error.target_not_found", "app.tagline", "status.recordings"):
        assert t(key, "en")
        assert t(key, "vi")
    assert t("error.target_not_found", "en") != t("error.target_not_found", "vi")


def test_param_formatting():
    assert "tiktok" in t("error.platform_not_found", "en", platform="tiktok")
    assert "tiktok" in t("error.platform_not_found", "vi", platform="tiktok")


def test_unknown_key_returns_key():
    assert t("no.such.key", "en") == "no.such.key"

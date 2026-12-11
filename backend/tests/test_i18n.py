"""i18n / 11-language switching (no network, no DB)."""
from pathlib import Path

from packages.core.i18n import SUPPORTED, _load, normalize_lang, t

EXPECTED_SUPPORTED = {
    "zh-CN",
    "zh-TW",
    "en",
    "ja",
    "tr",
    "pt",
    "ko",
    "ru",
    "ar",
    "es",
    "ms",
}


def test_supported_languages():
    assert set(SUPPORTED) == EXPECTED_SUPPORTED
    assert "vi" not in SUPPORTED
    locales_dir = Path(__file__).resolve().parents[1] / "locales"
    assert not (locales_dir / "vi.json").exists()


def test_normalize_from_accept_language_and_query():
    assert normalize_lang("vi-VN,vi;q=0.9,en;q=0.8") == "en"
    assert normalize_lang("en-US,en;q=0.9") == "en"
    assert normalize_lang("vi") == "en"
    assert normalize_lang("zh-TW,zh;q=0.9,en;q=0.8") == "zh-TW"
    assert normalize_lang("zh-HK,zh;q=0.9,en;q=0.8") == "zh-TW"
    assert normalize_lang("zh-Hant") == "zh-TW"
    assert normalize_lang("zh-CN,zh;q=0.9,en;q=0.8") == "zh-CN"
    assert normalize_lang("zh") == "zh-CN"
    assert normalize_lang("ms-MY,ms;q=0.9") == "ms"
    assert normalize_lang("ja-JP,ja;q=0.9") == "ja"
    assert normalize_lang("ar-SA,ar;q=0.9") == "ar"
    assert normalize_lang("pt-BR,pt;q=0.9") == "pt"
    assert normalize_lang(None, default="vi") == "en"
    assert normalize_lang(None, default="ja") == "ja"
    assert normalize_lang("fr") == "en"  # unsupported -> default
    assert normalize_lang("my") == "en"  # Burmese ISO tag != Malay (ms)


def test_translations_exist_and_differ():
    en_keys = set(_load("en").keys())
    assert len(en_keys) >= 13
    for lang in SUPPORTED:
        data = _load(lang)
        assert set(data.keys()) == en_keys, f"locale {lang} keys mismatch"
        for key in en_keys:
            assert isinstance(data[key], str) and data[key].strip(), f"{lang}:{key} empty"
    assert t("error.target_not_found", "en") != t("error.target_not_found", "ja")
    assert t("error.target_not_found", "zh-CN") != t("error.target_not_found", "zh-TW")


def test_param_formatting():
    for lang in SUPPORTED:
        assert "tiktok" in t("error.platform_not_found", lang, platform="tiktok")


def test_unknown_key_returns_key():
    assert t("no.such.key", "en") == "no.such.key"

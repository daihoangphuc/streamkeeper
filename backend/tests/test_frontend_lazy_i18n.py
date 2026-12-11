"""Guard: non-English locale dictionaries must be lazy-loaded, not bundled in i18n.ts."""
from __future__ import annotations

from pathlib import Path

LIB = Path(__file__).resolve().parents[2] / "frontend/src/lib"
LAZY_LANGS = ("zh-CN", "zh-TW", "ja", "tr", "pt", "ko", "ru", "ar", "es", "ms")


def test_non_english_dictionaries_are_lazy():
    i18n = (LIB / "i18n.ts").read_text(encoding="utf-8")
    assert '"app.overview": "Tổng quan"' not in i18n
    assert '"nav.home": "ホーム"' not in i18n

    core_index = (LIB / "i18n/core/index.ts").read_text(encoding="utf-8").replace("'", '"')
    for lang in LAZY_LANGS:
        assert f'import("./{lang}")' in core_index
    assert 'import("./vi")' not in core_index
    assert not (LIB / "i18n/core/vi.ts").exists()

    en = (LIB / "i18n/core/en.ts").read_text(encoding="utf-8")
    assert '"app.overview": "Overview"' in en
    assert '"app.overview": "Tổng quan"' not in en

    ja = (LIB / "i18n/core/ja.ts").read_text(encoding="utf-8")
    assert '"nav.home": "ホーム"' in ja

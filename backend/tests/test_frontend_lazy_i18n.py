"""Guard: the English dictionary must not be in the initial bundle."""
from __future__ import annotations

from pathlib import Path

LIB = Path(__file__).resolve().parents[2] / "frontend/src/lib"


def test_en_dictionary_is_lazy():
    i18n = (LIB / "i18n.ts").read_text(encoding="utf-8")
    assert 'import("./i18n.en")' in i18n.replace("'", '"')
    assert '"app.overview": "Overview"' not in i18n
    en = (LIB / "i18n.en.ts").read_text(encoding="utf-8")
    assert '"app.overview": "Overview"' in en
    assert '"app.overview": "Tổng quan"' not in en

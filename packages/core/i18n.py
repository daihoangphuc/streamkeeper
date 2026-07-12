"""Lightweight i18n with English/Vietnamese switching.

Messages live in JSON files under `locales/<lang>.json`. Language is chosen
per-request (see apps/api/middleware.py): ?lang= query > Accept-Language header
> DEFAULT_LANGUAGE env. Adding a language = adding one locales/<code>.json file,
with no code change.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

SUPPORTED = ("en", "vi")
DEFAULT = "en"

_LOCALE_DIR = Path(__file__).resolve().parents[2] / "locales"


@lru_cache
def _load(lang: str) -> dict:
    path = _LOCALE_DIR / f"{lang}.json"
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def normalize_lang(value: str | None, default: str = DEFAULT) -> str:
    """Accepts a raw ?lang value or an Accept-Language header and returns a
    supported language code. Falls back to `default` (then DEFAULT)."""
    fallback = default if default in SUPPORTED else DEFAULT
    if not value:
        return fallback
    for part in value.split(","):
        code = part.split(";")[0].strip().lower()
        base = code.split("-")[0]
        if base in SUPPORTED:
            return base
    return fallback


def t(key: str, lang: str | None = DEFAULT, **kwargs) -> str:
    """Translate a message key for the given language, formatting any kwargs.
    Unknown keys return the key itself so nothing crashes on a missing string."""
    lang = normalize_lang(lang)
    template = _load(lang).get(key)
    if template is None and lang != DEFAULT:
        template = _load(DEFAULT).get(key)
    if template is None:
        return key
    if kwargs:
        try:
            return template.format(**kwargs)
        except (KeyError, IndexError, ValueError):
            return template
    return template

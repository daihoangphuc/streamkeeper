"""Lightweight i18n with 12-language switching.

Messages live in JSON files under `locales/<lang>.json`. Language is chosen
per-request (see apps/api/middleware.py): ?lang= query > Accept-Language header
> DEFAULT_LANGUAGE env. Adding a language = adding one locales/<code>.json file,
with no code change beyond registering it in SUPPORTED.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

SUPPORTED = (
    "zh-CN",
    "zh-TW",
    "en",
    "ja",
    "tr",
    "vi",
    "pt",
    "ko",
    "ru",
    "ar",
    "es",
    "ms",
)
DEFAULT = "en"

_SUPPORTED_BY_LOWER = {code.lower(): code for code in SUPPORTED}
_ZH_TRADITIONAL_TAGS = frozenset({"tw", "zh-tw", "zh-hk", "zh-mo", "zh-hant"})

_LOCALE_DIR = Path(__file__).resolve().parents[2] / "locales"


@lru_cache
def _load(lang: str) -> dict:
    path = _LOCALE_DIR / f"{lang}.json"
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _match_tag(raw_tag: str) -> str | None:
    tag = raw_tag.strip().lower().replace("_", "-")
    if not tag:
        return None
    if tag in _ZH_TRADITIONAL_TAGS or tag.startswith("zh-hant-"):
        return "zh-TW"
    if tag == "zh" or tag.startswith("zh-"):
        return "zh-CN"
    exact = _SUPPORTED_BY_LOWER.get(tag)
    if exact:
        return exact
    base = tag.split("-")[0]
    return _SUPPORTED_BY_LOWER.get(base)


def normalize_lang(value: str | None, default: str = DEFAULT) -> str:
    """Accepts a raw ?lang value or an Accept-Language header and returns a
    supported language code. Falls back to `default` (then DEFAULT)."""
    fallback = _match_tag(default) if default else DEFAULT
    fallback = fallback or DEFAULT
    if not value:
        return fallback
    for part in value.split(","):
        code = part.split(";")[0].strip()
        matched = _match_tag(code)
        if matched:
            return matched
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

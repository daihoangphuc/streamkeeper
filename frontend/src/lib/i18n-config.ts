/**
 * Canonical 12-language configuration for StreamKeeper (Layer 0 — zero runtime deps).
 * Order matches the language switcher dropdown design.
 */

export const SUPPORTED_LANGS = [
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
] as const;

export type Lang = (typeof SUPPORTED_LANGS)[number];

export interface LangMeta {
  readonly code: Lang;
  /** Short 2-letter uppercase display badge shown in the switcher menu and trigger. */
  readonly badge: string;
  /** Native language display name. */
  readonly nativeName: string;
  /** Full BCP-47 locale for Intl.* APIs. */
  readonly intlLocale: string;
  /** Cloudflare Turnstile widget language code. */
  readonly turnstileLang: string;
  /** Text direction. */
  readonly dir: "ltr" | "rtl";
}

export const DEFAULT_LANG: Lang = "en";

export const LANG_OPTIONS: readonly LangMeta[] = [
  {
    code: "zh-CN",
    badge: "ZH",
    nativeName: "简体中文",
    intlLocale: "zh-CN",
    turnstileLang: "zh-cn",
    dir: "ltr",
  },
  {
    code: "zh-TW",
    badge: "TW",
    nativeName: "繁體中文",
    intlLocale: "zh-TW",
    turnstileLang: "zh-tw",
    dir: "ltr",
  },
  {
    code: "en",
    badge: "EN",
    nativeName: "English",
    intlLocale: "en-US",
    turnstileLang: "en",
    dir: "ltr",
  },
  {
    code: "ja",
    badge: "JA",
    nativeName: "日本語",
    intlLocale: "ja-JP",
    turnstileLang: "ja",
    dir: "ltr",
  },
  {
    code: "tr",
    badge: "TR",
    nativeName: "Türkçe",
    intlLocale: "tr-TR",
    turnstileLang: "tr",
    dir: "ltr",
  },
  {
    code: "vi",
    badge: "VI",
    nativeName: "Tiếng Việt",
    intlLocale: "vi-VN",
    turnstileLang: "vi",
    dir: "ltr",
  },
  {
    code: "pt",
    badge: "PT",
    nativeName: "Português",
    intlLocale: "pt-BR",
    turnstileLang: "pt",
    dir: "ltr",
  },
  {
    code: "ko",
    badge: "KO",
    nativeName: "한국어",
    intlLocale: "ko-KR",
    turnstileLang: "ko",
    dir: "ltr",
  },
  {
    code: "ru",
    badge: "RU",
    nativeName: "Русский",
    intlLocale: "ru-RU",
    turnstileLang: "ru",
    dir: "ltr",
  },
  {
    code: "ar",
    badge: "AR",
    nativeName: "العربية",
    intlLocale: "ar",
    turnstileLang: "ar",
    dir: "rtl",
  },
  {
    code: "es",
    badge: "ES",
    nativeName: "Español",
    intlLocale: "es-ES",
    turnstileLang: "es",
    dir: "ltr",
  },
  {
    code: "ms",
    badge: "MY",
    nativeName: "Bahasa Melayu",
    intlLocale: "ms-MY",
    turnstileLang: "ms",
    dir: "ltr",
  },
] as const;

export const LANG_META_MAP: Readonly<Record<Lang, LangMeta>> = Object.fromEntries(
  LANG_OPTIONS.map((item) => [item.code, item]),
) as Readonly<Record<Lang, LangMeta>>;

const SUPPORTED_BY_LOWER = new Map<string, Lang>(
  SUPPORTED_LANGS.map((code) => [code.toLowerCase(), code]),
);

const ZH_TRADITIONAL_TAGS = new Set(["tw", "zh-tw", "zh-hk", "zh-mo", "zh-hant"]);

/**
 * Normalize a BCP-47 language tag (from navigator.languages or Accept-Language)
 * into one of the 12 supported Lang codes, or null if unsupported.
 *
 * Intentionally does NOT map "my" (ISO 639-1 for Burmese) to Malay ("ms").
 */
export function normalizeLangTag(raw: string | null | undefined): Lang | null {
  if (!raw) return null;
  const tag = raw.trim().toLowerCase().replace(/_/g, "-");
  if (!tag) return null;
  if (ZH_TRADITIONAL_TAGS.has(tag) || tag.startsWith("zh-hant-")) {
    return "zh-TW";
  }
  if (tag === "zh" || tag.startsWith("zh-")) {
    return "zh-CN";
  }
  const exact = SUPPORTED_BY_LOWER.get(tag);
  if (exact) return exact;
  const base = tag.split("-")[0];
  return SUPPORTED_BY_LOWER.get(base) ?? null;
}

/**
 * Normalize a value persisted in localStorage["streamkeeper.lang"].
 * Supports legacy "vi"/"en" plus canonical codes and badge shorthands ("zh", "tw").
 */
export function normalizeStoredLang(raw: string | null | undefined): Lang | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return normalizeLangTag(trimmed);
}

/**
 * Detect the best matching supported language from browser language preferences.
 * Falls back to DEFAULT_LANG ("en") when none match.
 */
export function detectBrowserLang(candidates?: readonly string[]): Lang {
  const list =
    candidates ??
    (typeof navigator !== "undefined"
      ? navigator.languages && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
      : []);

  for (const raw of list) {
    const matched = normalizeLangTag(raw);
    if (matched) return matched;
  }
  return DEFAULT_LANG;
}

export function isRtlLang(lang: Lang): boolean {
  return LANG_META_MAP[lang].dir === "rtl";
}

export function getIntlLocale(lang: Lang): string {
  return LANG_META_MAP[lang].intlLocale;
}

export function getTurnstileLang(lang: Lang): string {
  return LANG_META_MAP[lang].turnstileLang;
}

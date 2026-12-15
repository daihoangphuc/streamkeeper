/**
 * Zero-dependency 11-language i18n engine for StreamKeeper.
 * - EN core is bundled as the canonical fallback dictionary for all locales.
 * - The other 10 core dictionaries and long-form page bundles (landing, pricing,
 *   privacy, terms) are lazy-loaded per locale chunk on demand.
 * - First-time visitors auto-detect from navigator.languages (fallback EN), while
 *   explicit selections persist in localStorage["streamkeeper.lang"] across tabs.
 * - Automatically syncs <html lang="..." dir="ltr|rtl"> (RTL for Arabic).
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";

import { registerApiErrorTranslator } from "@/lib/api-error";
import {
  DEFAULT_LANG,
  detectBrowserLang,
  isRtlLang,
  normalizeStoredLang,
  type Lang,
} from "@/lib/i18n-config";
import { enCore, type CoreDict, type I18nKey } from "@/lib/i18n/core/en";
import { CORE_LOADERS } from "@/lib/i18n/core/index";
import { resolveSeoLandingPath } from "@/lib/seo-locales";

export {
  DEFAULT_LANG,
  LANG_META_MAP,
  LANG_OPTIONS,
  SUPPORTED_LANGS,
  detectBrowserLang,
  getIntlLocale,
  getTurnstileLang,
  isRtlLang,
  normalizeLangTag,
  normalizeStoredLang,
  type Lang,
  type LangMeta,
} from "@/lib/i18n-config";
export type { I18nKey } from "@/lib/i18n/core/en";

export type TranslationParams = Record<string, string | number>;
export type LocaleBundleLoader<T> = () => Promise<{ default: T }>;

const STORAGE_KEY = "streamkeeper.lang";

const listeners = new Set<() => void>();
let cached: Lang | null = null;
let hydrated = false;
let dictVersion = 0;
let snapshotToken = `${DEFAULT_LANG}:0`;

const coreDicts: Partial<Record<Lang, CoreDict>> = {
  en: enCore,
};
const coreLoads = new Map<Lang, Promise<void>>();

const bundleCache = new Map<string, unknown>();
const bundleLoads = new Map<string, Promise<void>>();

function emitChange() {
  dictVersion += 1;
  updateSnapshotToken();
  listeners.forEach((l) => l());
}

function updateSnapshotToken() {
  snapshotToken = `${cached ?? DEFAULT_LANG}:${dictVersion}`;
}

function syncHtmlAttributes(lang: Lang) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
    document.documentElement.dir = isRtlLang(lang) ? "rtl" : "ltr";
  }
}

function readInitialLang(): Lang {
  if (typeof window !== "undefined") {
    const seoRoute = resolveSeoLandingPath(window.location.pathname);
    if (seoRoute && seoRoute.path !== "/") {
      return seoRoute.lang;
    }
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const stored = normalizeStoredLang(raw);
    if (stored) return stored;
  } catch {
    /* private mode */
  }
  return detectBrowserLang();
}

/**
 * Load a lazy core language chunk. A failed import is discarded from `coreLoads`
 * so a later `setLang(lang)` can retry (e.g. in a tab that survived a deploy).
 */
function ensureCoreLang(lang: Lang): Promise<void> {
  if (lang === "en" || coreDicts[lang]) {
    return Promise.resolve();
  }
  const existing = coreLoads.get(lang);
  if (existing) return existing;

  const loader = CORE_LOADERS[lang];
  if (!loader) return Promise.resolve();

  const pending = loader()
    .then((mod) => {
      coreDicts[lang] = mod.default;
      emitChange();
    })
    .catch((error: unknown) => {
      coreLoads.delete(lang);
      console.warn(`[i18n] Core chunk for "${lang}" failed to load, falling back to EN`, error);
    });
  coreLoads.set(lang, pending);
  return pending;
}

function bundleCacheKey(namespace: string, lang: Lang): string {
  return `${namespace}:${lang}`;
}

/**
 * Load a page-specific locale bundle (e.g. landing, pricing, privacy, terms).
 * Discards failed imports so subsequent retries succeed after a deploy.
 */
export function ensureLocaleBundle<T>(
  namespace: string,
  loaders: Partial<Record<Lang, LocaleBundleLoader<T>>>,
  lang: Lang = getLang(),
): Promise<void> {
  if (lang === "en") return Promise.resolve();
  const key = bundleCacheKey(namespace, lang);
  if (bundleCache.has(key)) return Promise.resolve();

  const existing = bundleLoads.get(key);
  if (existing) return existing;

  const loader = loaders[lang];
  if (!loader) return Promise.resolve();

  const pending = loader()
    .then((mod) => {
      bundleCache.set(key, mod.default);
      emitChange();
    })
    .catch((error: unknown) => {
      bundleLoads.delete(key);
      console.warn(`[i18n] Bundle "${namespace}" for "${lang}" failed to load, using EN`, error);
    });
  bundleLoads.set(key, pending);
  return pending;
}

/**
 * Subscribe to a page-specific lazy locale bundle, falling back to `fallback` (EN)
 * until the active language's chunk resolves.
 */
export function useLocaleBundle<T>(
  namespace: string,
  loaders: Partial<Record<Lang, LocaleBundleLoader<T>>>,
  fallback: T,
): T {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => snapshotToken,
    () => `${DEFAULT_LANG}:0`,
  );
  const lang = snapshot.slice(0, snapshot.indexOf(":")) as Lang;

  useEffect(() => {
    if (lang !== "en") {
      void ensureLocaleBundle(namespace, loaders, lang);
    }
  }, [lang, namespace, loaders]);

  if (lang === "en") return fallback;
  const cachedBundle = bundleCache.get(bundleCacheKey(namespace, lang));
  return (cachedBundle as T | undefined) ?? fallback;
}

if (typeof window !== "undefined") {
  cached = readInitialLang();
  hydrated = true;
  updateSnapshotToken();
  syncHtmlAttributes(cached);
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    const next = normalizeStoredLang(e.newValue) ?? detectBrowserLang();
    if (next === cached) return;
    cached = next;
    syncHtmlAttributes(next);
    if (next !== "en") void ensureCoreLang(next);
    updateSnapshotToken();
    listeners.forEach((l) => l());
  });
}

export function getLang(): Lang {
  if (typeof window === "undefined") return DEFAULT_LANG;
  if (!hydrated) {
    cached = readInitialLang();
    hydrated = true;
    updateSnapshotToken();
  }
  return cached ?? DEFAULT_LANG;
}

export function setLang(lang: Lang): void {
  cached = lang;
  hydrated = true;
  syncHtmlAttributes(lang);
  if (lang !== "en") void ensureCoreLang(lang);
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* keep in-memory */
  }
  updateSnapshotToken();
  listeners.forEach((l) => l());
}

/**
 * Preload the active language's core dictionary (and initial public route bundle
 * when applicable) before React mounts to eliminate EN -> target text flash.
 */
export function preloadActiveLang(): Promise<void> {
  const lang = getLang();
  if (lang === "en") return Promise.resolve();

  const tasks: Promise<void>[] = [ensureCoreLang(lang)];

  if (typeof window !== "undefined") {
    const rawPath = window.location.pathname;
    const pathname = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    if (resolveSeoLandingPath(pathname) !== null) {
      tasks.push(
        import("@/lib/i18n/landing/index")
          .then((m) => ensureLocaleBundle("landing", m.LANDING_LOADERS, lang))
          .catch(() => {}),
      );
    } else if (pathname === "/pricing") {
      tasks.push(
        import("@/lib/i18n/pricing/index")
          .then((m) => ensureLocaleBundle("pricing", m.PRICING_LOADERS, lang))
          .catch(() => {}),
      );
    } else if (pathname === "/privacy") {
      tasks.push(
        import("@/lib/i18n/legal/privacy/index")
          .then((m) => ensureLocaleBundle("legal-privacy", m.PRIVACY_LOADERS, lang))
          .catch(() => {}),
      );
    } else if (pathname === "/terms") {
      tasks.push(
        import("@/lib/i18n/legal/terms/index")
          .then((m) => ensureLocaleBundle("legal-terms", m.TERMS_LOADERS, lang))
          .catch(() => {}),
      );
    }
  }

  return Promise.all(tasks).then(() => undefined);
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, () => DEFAULT_LANG);
}

export function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/** Pure lookup shared by useT(), api-error translator, and unit tests. Falls back to EN. */
export function translate(
  key: I18nKey,
  lang: Lang = getLang(),
  params?: TranslationParams,
): string {
  const raw = coreDicts[lang]?.[key] ?? enCore[key] ?? key;
  return params ? interpolate(raw, params) : raw;
}

export function useT(): (key: I18nKey, params?: TranslationParams) => string {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => snapshotToken,
    () => `${DEFAULT_LANG}:0`,
  );
  return useCallback(
    (key: I18nKey, params?: TranslationParams) => {
      const lang = snapshot.slice(0, snapshot.indexOf(":")) as Lang;
      return translate(key, lang, params);
    },
    [snapshot],
  );
}

// Wire Layer-0 api-error.ts to localize API error fallbacks into all 11 languages.
registerApiErrorTranslator((key, params) => translate(key, getLang(), params));

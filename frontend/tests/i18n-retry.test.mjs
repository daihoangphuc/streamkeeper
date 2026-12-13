// Behavioural regressions for 11-language i18n engine:
// 1) Lazy core & page bundle chunk retry after transient 404/network failure.
// 2) Locale tag normalization, browser auto-detection, RTL detection, Turnstile & Intl mapping.
// 3) 100% key coverage, structural schema parity, and {placeholder} parity across all 11 locales.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const libDir = path.resolve(root, "src/lib");
const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");

function transpileToFile(srcPath, outPath, transformSource) {
  let source = fs.readFileSync(srcPath, "utf8");
  if (transformSource) {
    source = transformSource(source);
  }
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  fs.writeFileSync(outPath, js);
  return outPath;
}

function extractPlaceholders(str) {
  const matches = [...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  return [...new Set(matches)].sort();
}

function assertBundleParity(enNode, locNode, label) {
  if (typeof enNode === "string") {
    assert.equal(typeof locNode, "string", `${label} must be a string`);
    assert.ok(locNode.trim().length > 0, `${label} must not be empty`);
    assert.deepEqual(
      extractPlaceholders(locNode),
      extractPlaceholders(enNode),
      `${label} placeholders must match English`,
    );
    return;
  }
  if (typeof enNode === "boolean" || typeof enNode === "number") {
    assert.equal(locNode, enNode, `${label} primitive value must match English`);
    return;
  }
  if (Array.isArray(enNode)) {
    assert.ok(Array.isArray(locNode), `${label} must be an array`);
    assert.equal(locNode.length, enNode.length, `${label} length must match English`);
    for (let i = 0; i < enNode.length; i += 1) {
      assertBundleParity(enNode[i], locNode[i], `${label}[${i}]`);
    }
    return;
  }
  if (enNode && typeof enNode === "object") {
    assert.ok(
      locNode && typeof locNode === "object" && !Array.isArray(locNode),
      `${label} must be an object`,
    );
    const enKeys = Object.keys(enNode).sort();
    const locKeys = Object.keys(locNode).sort();
    assert.deepEqual(locKeys, enKeys, `${label} keys must match English`);
    for (const k of enKeys) {
      if (k === "id") {
        assert.equal(locNode[k], enNode[k], `${label}.id must remain invariant`);
      } else {
        assertBundleParity(enNode[k], locNode[k], `${label}.${k}`);
      }
    }
    return;
  }
  assert.equal(locNode, enNode, `${label} must match`);
}

await test("i18n lazy chunk retry, locale detection, and 11-language parity", async () => {
  const probeFiles = [];
  const registerProbe = (p) => {
    probeFiles.push(p);
    return p;
  };

  try {
    // Transpile probes inside node_modules/.cache so bare `react` resolves cleanly
    // while keeping frontend/src untouched for concurrent `eslint .` / `tsc` in CI.
    fs.mkdirSync(probeDir, { recursive: true });
    const configProbe = registerProbe(
      transpileToFile(
        path.resolve(libDir, "i18n-config.ts"),
        path.resolve(probeDir, "__i18n_config_probe.mjs"),
      ),
    );
    const apiErrorProbe = registerProbe(
      transpileToFile(
        path.resolve(libDir, "api-error.ts"),
        path.resolve(probeDir, "__i18n_api_error_probe.mjs"),
      ),
    );
    const enCoreProbe = registerProbe(
      transpileToFile(
        path.resolve(libDir, "i18n/core/en.ts"),
        path.resolve(probeDir, "__i18n_core_en_probe.mjs"),
      ),
    );
    const seoLocalesProbe = registerProbe(
      transpileToFile(
        path.resolve(libDir, "seo-locales.ts"),
        path.resolve(probeDir, "__i18n_seo_locales_probe.mjs"),
      ),
    );

    const stubLoadersFile = registerProbe(path.resolve(probeDir, "__i18n_core_loaders_probe.mjs"));
    fs.writeFileSync(
      stubLoadersFile,
      `export const CORE_LOADERS = {
  ja: () => globalThis.__loadCoreChunk("ja"),
  ar: () => globalThis.__loadCoreChunk("ar"),
};
`,
    );

    const i18nProbe = registerProbe(
      transpileToFile(
        path.resolve(libDir, "i18n.ts"),
        path.resolve(probeDir, "__i18n_engine_probe.mjs"),
        (src) =>
          src
            .replace('"@/lib/api-error"', '"./__i18n_api_error_probe.mjs"')
            .replaceAll('"@/lib/i18n-config"', '"./__i18n_config_probe.mjs"')
            .replaceAll('"@/lib/i18n/core/en"', '"./__i18n_core_en_probe.mjs"')
            .replace('"@/lib/i18n/core/index"', '"./__i18n_core_loaders_probe.mjs"')
            .replace('"@/lib/seo-locales"', '"./__i18n_seo_locales_probe.mjs"'),
      ),
    );

    let coreCalls = 0;
    let shouldFailCore = true;
    globalThis.__loadCoreChunk = (lang) => {
      coreCalls += 1;
      if (shouldFailCore) {
        return Promise.reject(new Error(`stale chunk 404 for ${lang}`));
      }
      if (lang === "ja") return Promise.resolve({ default: { "nav.home": "ホーム" } });
      if (lang === "ar") return Promise.resolve({ default: { "nav.home": "الرئيسية" } });
      return Promise.resolve({ default: { "nav.home": "Trang chủ" } });
    };

    const fakeDocEl = { lang: "en", dir: "ltr" };
    globalThis.document = { documentElement: fakeDocEl };

    const cfg = await import(pathToFileURL(configProbe).href);
    const enCoreMod = await import(pathToFileURL(enCoreProbe).href);
    const seoLocalesMod = await import(pathToFileURL(seoLocalesProbe).href);
    const i18n = await import(pathToFileURL(i18nProbe).href);

    // 0) 11-language International SEO parity (1 entry per SUPPORTED_LANGS, unique paths & 6 FAQs)
    assert.equal(seoLocalesMod.SEO_LOCALE_ENTRIES.length, cfg.SUPPORTED_LANGS.length);
    const seoPaths = new Set();
    const seoHreflangs = new Set();
    for (const langCode of cfg.SUPPORTED_LANGS) {
      const entry = seoLocalesMod.getSeoLocaleByLang(langCode);
      assert.equal(entry.lang, langCode);
      assert.ok(entry.title.trim().length > 10);
      assert.ok(entry.description.trim().length > 30);
      assert.ok(entry.demoVideoHeading.trim().length > 5);
      assert.ok(entry.demoVideoSubtitle.trim().length > 15);
      assert.ok(entry.demoVideoPlayLabel.trim().length > 8);
      assert.ok(entry.demoVideoWatchOnYoutube.trim().length > 4);
      assert.equal(entry.faqs.length, 6, `SEO locale ${langCode} must have 6 FAQs`);
      for (const f of entry.faqs) {
        assert.ok(f.q.trim().length > 5 && f.a.trim().length > 15);
      }
      assert.equal(seoPaths.has(entry.path), false, `duplicate SEO path ${entry.path}`);
      assert.equal(seoHreflangs.has(entry.hreflang), false, `duplicate hreflang ${entry.hreflang}`);
      seoPaths.add(entry.path);
      seoHreflangs.add(entry.hreflang);
    }

    // 1) Lazy core chunk retry regression + RTL <html dir> syncing
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    i18n.setLang("ja");
    await flush();
    assert.equal(coreCalls, 1, "first setLang triggers core chunk import");
    assert.equal(fakeDocEl.lang, "ja");
    assert.equal(fakeDocEl.dir, "ltr");
    assert.equal(
      i18n.translate("nav.home", "ja"),
      "Home",
      "EN fallback while JA chunk is unavailable",
    );

    shouldFailCore = false;
    i18n.setLang("ja");
    await flush();
    assert.equal(coreCalls, 2, "failed coreLoad must be cleared so subsequent setLang retries");
    assert.equal(i18n.translate("nav.home", "ja"), "ホーム", "retry populates JA dictionary");

    // Switching to Arabic toggles <html dir="rtl"> and back to "ltr" for non-RTL
    i18n.setLang("ar");
    await flush();
    assert.equal(fakeDocEl.lang, "ar");
    assert.equal(fakeDocEl.dir, "rtl");
    assert.equal(i18n.translate("nav.home", "ar"), "الرئيسية");

    i18n.setLang("en");
    assert.equal(fakeDocEl.lang, "en");
    assert.equal(fakeDocEl.dir, "ltr");

    // 2) Lazy page bundle retry regression
    let bundleCalls = 0;
    let shouldFailBundle = true;
    const bundleLoaders = {
      ja: () => {
        bundleCalls += 1;
        return shouldFailBundle
          ? Promise.reject(new Error("bundle 404"))
          : Promise.resolve({ default: { heroTitle: "テスト" } });
      },
    };
    await i18n.ensureLocaleBundle("test-ns", bundleLoaders, "ja");
    assert.equal(bundleCalls, 1);
    shouldFailBundle = false;
    await i18n.ensureLocaleBundle("test-ns", bundleLoaders, "ja");
    assert.equal(bundleCalls, 2, "failed page bundle load must be cleared for retry");

    // 3) Locale normalization, browser detection, RTL & metadata
    assert.equal(cfg.SUPPORTED_LANGS.length, 11);
    assert.deepEqual(
      cfg.LANG_OPTIONS.map((o) => o.badge),
      ["ZH", "TW", "EN", "JA", "TR", "PT", "KO", "RU", "AR", "ES", "MY"],
      "language switcher must preserve the exact 11-badge order (Vietnamese removed)",
    );
    assert.equal(cfg.normalizeLangTag("vi"), null, "Vietnamese 'vi' must not be supported");
    assert.equal(cfg.normalizeLangTag("vi-VN"), null, "Vietnamese 'vi-VN' must not be supported");
    assert.equal(cfg.normalizeStoredLang("vi"), null, "legacy stored 'vi' must fall back to EN");
    assert.equal(cfg.normalizeLangTag("zh-TW"), "zh-TW");
    assert.equal(cfg.normalizeLangTag("zh-HK"), "zh-TW");
    assert.equal(cfg.normalizeLangTag("zh-MO"), "zh-TW");
    assert.equal(cfg.normalizeLangTag("zh-Hant"), "zh-TW");
    assert.equal(cfg.normalizeLangTag("zh-Hant-TW"), "zh-TW");
    assert.equal(cfg.normalizeLangTag("zh"), "zh-CN");
    assert.equal(cfg.normalizeLangTag("zh-CN"), "zh-CN");
    assert.equal(cfg.normalizeLangTag("zh-SG"), "zh-CN");
    assert.equal(cfg.normalizeLangTag("ms-MY"), "ms");
    assert.equal(cfg.normalizeLangTag("ms"), "ms");
    assert.equal(cfg.normalizeLangTag("my"), null, "Burmese 'my' must never map to Malay 'ms'");
    assert.equal(cfg.normalizeLangTag("my-MM"), null);
    assert.equal(cfg.normalizeLangTag("pt-BR"), "pt");
    assert.equal(cfg.normalizeLangTag("es-419"), "es");
    assert.equal(cfg.normalizeLangTag("ar-SA"), "ar");
    assert.equal(cfg.normalizeLangTag("fr-FR"), null);

    assert.equal(cfg.detectBrowserLang(["fr-FR", "zh-HK", "en-US"]), "zh-TW");
    assert.equal(cfg.detectBrowserLang(["vi-VN", "vi"]), "en");
    assert.equal(cfg.detectBrowserLang(["my-MM", "de-DE"]), "en");
    assert.equal(cfg.detectBrowserLang(["ms-MY"]), "ms");
    assert.equal(cfg.detectBrowserLang([]), "en");

    for (const lang of cfg.SUPPORTED_LANGS) {
      assert.equal(cfg.isRtlLang(lang), lang === "ar", `isRtlLang(${lang})`);
      assert.ok(cfg.getIntlLocale(lang).length > 0);
      assert.ok(cfg.getTurnstileLang(lang).length > 0);
    }

    // 4) Full 11-language completeness & {placeholder} parity across all 5 namespaces
    const enCore = enCoreMod.enCore;
    const adminOnly = enCoreMod.ADMIN_ONLY_CORE_KEYS;
    const allCoreKeys = Object.keys(enCore);
    const publicCoreKeys = allCoreKeys.filter((k) => !adminOnly.has(k));

    async function loadLocaleTs(relPath) {
      const fullPath = path.resolve(libDir, relPath);
      assert.ok(fs.existsSync(fullPath), `Missing locale file: ${relPath}`);
      const source = fs.readFileSync(fullPath, "utf8");
      const js = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const dataUrl = `data:text/javascript;base64,${Buffer.from(js, "utf8").toString("base64")}`;
      const mod = await import(dataUrl);
      return mod.default;
    }

    for (const lang of cfg.SUPPORTED_LANGS) {
      if (lang === "en") continue;
      const dict = await loadLocaleTs(`i18n/core/${lang}.ts`);
      const missing = publicCoreKeys.filter((k) => !(k in dict));
      assert.deepEqual(
        missing,
        [],
        `core/${lang}.ts is missing required keys: ${missing.slice(0, 10).join(", ")}`,
      );
      for (const [k, val] of Object.entries(dict)) {
        assert.ok(k in enCore, `core/${lang}.ts has unknown key "${k}"`);
        assert.equal(typeof val, "string", `core/${lang}.ts["${k}"] must be string`);
        assert.ok(val.trim().length > 0, `core/${lang}.ts["${k}"] must not be empty`);
        assert.deepEqual(
          extractPlaceholders(val),
          extractPlaceholders(enCore[k]),
          `core/${lang}.ts["${k}"] placeholders must match English`,
        );
      }
    }

    // Long-form page bundles: landing, pricing, legal/privacy, legal/terms
    const namespaces = ["i18n/landing", "i18n/pricing", "i18n/legal/privacy", "i18n/legal/terms"];
    for (const ns of namespaces) {
      const enBundle = await loadLocaleTs(`${ns}/en.ts`);
      for (const lang of cfg.SUPPORTED_LANGS) {
        if (lang === "en") continue;
        const locBundle = await loadLocaleTs(`${ns}/${lang}.ts`);
        assertBundleParity(enBundle, locBundle, `${ns}/${lang}.ts`);
      }
    }
  } finally {
    delete globalThis.__loadCoreChunk;
    delete globalThis.document;
    for (const f of probeFiles) {
      fs.rmSync(f, { force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  console.log("i18n retry, locale detection, and 11-language parity: OK");
});

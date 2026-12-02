// Behavioural regression for F5: a failed lazy English import must be discarded
// so a later setLang("en") retries, and must not surface as an unhandled rejection.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

await test("i18n lazy chunk retry regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = path.resolve(here, "../src/lib/i18n.ts");
  const source = fs.readFileSync(src, "utf8");
  const patched = source.replace('import("./i18n.en")', "globalThis.__loadEnChunk()");
  assert.notEqual(patched, source, "i18n.ts must contain the dynamic import of ./i18n.en");

  const js = ts.transpileModule(patched, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  // Written next to the source so the bare `react` import resolves via node_modules.
  const outFile = path.resolve(here, "../src/lib/__i18n_retry_probe.mjs");
  fs.writeFileSync(outFile, js);

  let calls = 0;
  let shouldFail = true;
  globalThis.__loadEnChunk = () => {
    calls += 1;
    return shouldFail
      ? Promise.reject(new Error("stale chunk 404"))
      : Promise.resolve({ default: { "app.overview": "Overview" } });
  };

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const mod = await import(pathToFileURL(outFile).href);
  try {
    mod.setLang("en");
    await flush();
    assert.equal(calls, 1, "first setLang triggers the import");
    assert.equal(
      mod.translate("app.overview", "en"),
      "Tổng quan",
      "VI fallback while EN is unavailable",
    );

    shouldFail = false;
    mod.setLang("en");
    await flush();
    assert.equal(calls, 2, "failed enLoad must be cleared so setLang retries");
    assert.equal(
      mod.translate("app.overview", "en"),
      "Overview",
      "retry populates the EN dictionary",
    );
  } finally {
    fs.rmSync(outFile, { force: true });
    delete globalThis.__loadEnChunk;
  }
  console.log("i18n retry regression: OK");
});

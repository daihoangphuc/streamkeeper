// Regressions for the Overview 14-day chart and the /system log level filter.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

// ---------------------------------------------------------------------------
// 1) buildDailyBuckets must keep EVERY day in the 14-day window when given all
//    records (the old bug was a 50-row fetch truncation, not this function).
// ---------------------------------------------------------------------------
const trendSrc = fs.readFileSync(
  path.resolve(root, "src/components/overview/archive-trend.tsx"),
  "utf8",
);
const from = trendSrc.indexOf("function dayKey");
const to = trendSrc.indexOf("export function TrendLegend");
assert.ok(from >= 0 && to > from, "archive-trend.tsx must expose dayKey/buildDailyBuckets");
const slice = trendSrc.slice(from, to).replace(/^export /gm, "");
const js = ts.transpileModule(slice + "\nglobalThis.__probe = { buildDailyBuckets, dayKey };", {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const probeFile = path.resolve(here, "../src/components/overview/__trend_probe.mjs");
fs.writeFileSync(probeFile, js);

try {
  const { buildDailyBuckets } =
    (await import(pathToFileURL(probeFile).href)).default ?? globalThis.__probe;
  const fn = globalThis.__probe.buildDailyBuckets ?? buildDailyBuckets;

  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const rows = [];
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(now);
    d.setDate(d.getDate() - i);
    rows.push({
      created_at: d.toISOString(),
      file_size_bytes: 1000 + i,
      duration_seconds: 60,
    });
  }
  // Một bản ghi cũ hơn cửa sổ phải bị bỏ, không làm lệch 14 ngày.
  const old = new Date(now);
  old.setDate(old.getDate() - 30);
  rows.push({ created_at: old.toISOString(), file_size_bytes: 99999, duration_seconds: 1 });

  const days = fn(rows, 14);
  assert.equal(days.length, 14, "14 buckets");
  assert.equal(days.filter((d) => d.count > 0).length, 14, "every day has a bar");
  assert.equal(
    days.reduce((s, d) => s + d.count, 0),
    14,
    "old record excluded",
  );
} finally {
  fs.rmSync(probeFile, { force: true });
  delete globalThis.__probe;
}

// ---------------------------------------------------------------------------
// 2) Overview must load ALL 14-day rows (paginated listPage + date_from) and
//    feed THAT array to ArchiveTrend — not the 50-row "recent" page.
// ---------------------------------------------------------------------------
const indexSrc = fs.readFileSync(path.resolve(root, "src/routes/index.tsx"), "utf8");
assert.match(indexSrc, /async function loadTrendRecordings/, "trend loader exists");
assert.match(
  indexSrc,
  /recordingsRepository\.listPage\(\{/,
  "trend loader uses paginated listPage",
);
assert.match(indexSrc, /date_from:/, "trend loader bounds by date_from");
assert.match(
  indexSrc,
  /<ArchiveTrend recordings=\{trendRecordings\}/,
  "chart receives the full 14-day array",
);
assert.match(
  indexSrc,
  /OVERVIEW_RECORDINGS_LIMIT = 50/,
  "recent panels keep their 50-row semantics",
);

// ---------------------------------------------------------------------------
// 3) Changing log level/search must clear buffered lines (server cannot
//    retract already-delivered INFO frames).
// ---------------------------------------------------------------------------
const systemSrc = fs.readFileSync(path.resolve(root, "src/routes/system.tsx"), "utf8");
assert.match(
  systemSrc,
  /useEffect\(\(\) => \{\s*setEvents\(\[\]\);\s*setError\(null\);\s*\}, \[level, query\]\)/,
  "level/query change clears the log buffer",
);

// ---------------------------------------------------------------------------
// 4) Behavioral check of the client-side filter: switching to WARNING+ must
//    hide already-buffered INFO lines immediately, without waiting for SSE.
// ---------------------------------------------------------------------------
const logFrom = systemSrc.indexOf("const LEVELS");
const logTo = systemSrc.indexOf("function levelColor");
assert.ok(logFrom >= 0 && logTo > logFrom, "system.tsx must expose the log filter");
const logSlice = systemSrc.slice(logFrom, logTo).replace(/^export /gm, "");
const logJs = ts.transpileModule(logSlice + "\nglobalThis.__logProbe = { filterLogEvents };", {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const logProbeFile = path.resolve(here, "../src/routes/__log_filter_probe.mjs");
fs.writeFileSync(logProbeFile, logJs);
try {
  await import(pathToFileURL(logProbeFile).href);
  const { filterLogEvents } = globalThis.__logProbe;
  const rows = [
    { seq: 1, level: "INFO", event: "sse.stream_opened", fields: {} },
    { seq: 2, level: "WARNING", event: "sse.slow_consumer", fields: { user: "x" } },
    { seq: 3, level: "ERROR", event: "telegram.download_failed", fields: { status: 404 } },
  ];
  assert.deepEqual(
    filterLogEvents(rows, "WARNING", "").map((e) => e.seq),
    [2, 3],
    "WARNING+ hides buffered INFO",
  );
  assert.deepEqual(
    filterLogEvents(rows, "ERROR", "").map((e) => e.seq),
    [3],
    "ERROR+ hides WARNING too",
  );
  assert.deepEqual(
    filterLogEvents(rows, "DEBUG", "").map((e) => e.seq),
    [1, 2, 3],
    "DEBUG+ keeps all",
  );
  assert.deepEqual(
    filterLogEvents(rows, "DEBUG", "download").map((e) => e.seq),
    [3],
    "search still applies",
  );
} finally {
  fs.rmSync(logProbeFile, { force: true });
  delete globalThis.__logProbe;
}

console.log("overview chart + system log filter regressions: OK");

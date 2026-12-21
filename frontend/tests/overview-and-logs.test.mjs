// Regressions for the Overview 14-day chart and the /system log level filter.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

await test("overview chart and system log filter regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });

  // ---------------------------------------------------------------------------
  // 1) The chart only decorates buckets built by the backend. It must preserve
  //    every key/size/count/duration it receives (no client-side filtering).
  // ---------------------------------------------------------------------------
  const trendSrc = fs.readFileSync(
    path.resolve(root, "src/components/overview/archive-trend.tsx"),
    "utf8",
  );
  const from = trendSrc.indexOf("export function buildDayBuckets");
  const to = trendSrc.indexOf("export function TrendLegend");
  assert.ok(from >= 0 && to > from, "archive-trend.tsx must expose buildDayBuckets");
  const slice = trendSrc.slice(from, to).replace(/^export /gm, "");
  const js = ts.transpileModule(slice + "\nglobalThis.__probe = { buildDayBuckets };", {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const probeFile = path.resolve(probeDir, "__trend_probe.mjs");
  fs.writeFileSync(probeFile, js);

  try {
    await import(pathToFileURL(probeFile).href);
    const { buildDayBuckets } = globalThis.__probe;
    const raw = [
      { key: "2026-11-28", bytes: 300, count: 2, duration: 180 },
      { key: "2026-11-27", bytes: 100, count: 1, duration: 60 },
    ];
    const days = buildDayBuckets(raw);
    assert.equal(days.length, 2, "no bucket is dropped or invented by the FE");
    assert.deepEqual(
      days.map((d) => [d.key, d.bytes, d.count, d.duration]),
      [
        ["2026-11-28", 300, 2, 180],
        ["2026-11-27", 100, 1, 60],
      ],
      "backend numbers pass through untouched",
    );
    assert.match(days[0].label, /^28\/11$/, "local label is derived from the key");
  } finally {
    fs.rmSync(probeFile, { force: true });
    delete globalThis.__probe;
  }

  // ---------------------------------------------------------------------------
  // 2) Overview must use /api/v1/overview/storage for BOTH the storage KPI and
  //    the chart. No client-side paginated loader / 1600-row cap may remain.
  // ---------------------------------------------------------------------------
  const indexSrc = fs.readFileSync(path.resolve(root, "src/routes/dashboard.tsx"), "utf8");
  assert.doesNotMatch(indexSrc, /loadTrendRecordings/, "no client-side trend loader");
  assert.doesNotMatch(indexSrc, /TREND_MAX_PAGES|TREND_PAGE_SIZE/, "no silent row cap");
  assert.match(
    indexSrc,
    /\.get<ArchiveStorageOut>\("\/api\/v1\/overview\/storage"/,
    "storage aggregate endpoint is used",
  );
  assert.match(indexSrc, /tz_offsets_minutes:/, "per-day viewer offsets are sent");
  assert.match(indexSrc, /viewerDayOffsets/, "offsets are computed per local midnight");
  assert.match(indexSrc, /\.catch\(\(\) => null\)/, "storage panel failure is isolated");
  assert.match(indexSrc, /storageStats\.storage_bytes/, "KPI reads the real all-time total");
  assert.match(
    indexSrc,
    /<ArchiveTrend days=\{storageStats\.days\}/,
    "chart and KPI share one source",
  );
  assert.match(
    indexSrc,
    /OVERVIEW_RECORDINGS_LIMIT = 50/,
    "recent panels keep their 50-row semantics",
  );
  // Every Overview data source must explicitly request the system-wide scope so
  // owner/admin Overview matches Nodes/targets instead of default scope=mine.
  assert.match(indexSrc, /useTargets\(overviewScope\)/, "overview targets use scoped query");
  assert.match(
    indexSrc,
    /\/api\/v1\/sessions", \{ query: \{ limit: 50, scope: overviewScope \} \}/,
    "overview live sessions request scoped list",
  );
  assert.match(
    indexSrc,
    /recordingsRepository\.list\(\{[\s\S]*?limit: OVERVIEW_RECORDINGS_LIMIT,[\s\S]*?scope: overviewScope/,
    "overview recent recordings request scoped list",
  );
  assert.match(
    indexSrc,
    /\/api\/v1\/overview\/storage", \{[\s\S]*?scope: overviewScope/,
    "overview storage aggregate requests scoped totals",
  );
  const queriesSrc = fs.readFileSync(path.resolve(root, "src/lib/queries.ts"), "utf8");
  assert.match(
    queriesSrc,
    /targets: \(scope\?: "mine" \| "all"\) =>[\s\S]*?scope === "all" \? \(\["targets", "all"\] as const\)/,
    "scope=all targets use a cache key separate from the Targets page",
  );
  const eventsStreamSrc = fs.readFileSync(
    path.resolve(root, "src/lib/events-stream.ts"),
    "utf8",
  );
  assert.match(
    eventsStreamSrc,
    /handlers\.scope === "all" \? \{ query: \{ scope: "all" \} \}/,
    "SSE ticket requests scope=all (backend downgrades non-admins)",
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
  const logProbeFile = path.resolve(probeDir, "__log_filter_probe.mjs");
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

  // ---------------------------------------------------------------------------
  // 5) Query arrays must repeat the key so FastAPI receives one offset per day.
  // ---------------------------------------------------------------------------
  const clientSrc = fs.readFileSync(path.resolve(root, "src/lib/api-client.ts"), "utf8");
  const urlFrom = clientSrc.indexOf("function buildUrl");
  const urlTo = clientSrc.indexOf("export function apiUrl");
  assert.ok(urlFrom >= 0 && urlTo > urlFrom, "api-client.ts must expose buildUrl");
  const urlSlice = clientSrc.slice(urlFrom, urlTo).replace(/^export /gm, "");
  const urlJs = ts.transpileModule(
    `const getApiBaseUrl = () => "http://api";\n${urlSlice}\nglobalThis.__urlProbe = { buildUrl };`,
    { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const urlProbeFile = path.resolve(probeDir, "__url_probe.mjs");
  fs.writeFileSync(urlProbeFile, urlJs);
  try {
    await import(pathToFileURL(urlProbeFile).href);
    const { buildUrl } = globalThis.__urlProbe;
    const url = buildUrl("/api/v1/overview/storage", {
      days: 2,
      tz_offsets_minutes: [0, -60, -60],
    });
    assert.equal(
      url,
      "http://api/api/v1/overview/storage?days=2&tz_offsets_minutes=0&tz_offsets_minutes=-60&tz_offsets_minutes=-60",
      "array params are repeated, not stringified as one value",
    );
  } finally {
    fs.rmSync(urlProbeFile, { force: true });
    delete globalThis.__urlProbe;
  }

  // ---------------------------------------------------------------------------
  // 6) Overview interactive drill-downs: target quick-action dropdown, day-bar
  //    navigation to /recordings?from=...&to=..., KPI links, and tz_offset_minutes.
  // ---------------------------------------------------------------------------
  const menuSrc = fs.readFileSync(
    path.resolve(root, "src/components/overview/target-action-menu.tsx"),
    "utf8",
  );
  assert.match(menuSrc, /to="\/recordings"/, "target menu offers recordings route");
  assert.match(menuSrc, /to="\/targets\/\$id"/, "target menu offers target details route");
  assert.match(menuSrc, /status === "archived"/, "archived targets disable dead detail link");
  assert.match(menuSrc, /role="menu"/, "target menu implements ARIA menu semantics");
  assert.match(menuSrc, /event\.key === "Escape"/, "target menu closes on Escape");

  const byTargetSrc = fs.readFileSync(
    path.resolve(root, "src/components/overview/by-target.tsx"),
    "utf8",
  );
  assert.match(byTargetSrc, /<TargetActionMenu/, "ByTarget rows open TargetActionMenu");

  assert.match(
    trendSrc,
    /onSelectRange\(\{ from: day\.key, to: day\.key \}\)/,
    "clicking a day bar filters recordings to that exact day",
  );
  assert.match(
    trendSrc,
    /onSelectRange\(\{ from: windowFrom, to: windowTo \}\)/,
    "clicking 14d summary stats filters recordings to the chart window",
  );

  assert.match(
    indexSrc,
    /navigate\(\{ to: "\/recordings", search: \{ from, to \} \}\)/,
    "dashboard routes chart selections to /recordings with from/to query params",
  );
  assert.match(
    indexSrc,
    /link=\{\{ to: "\/targets", search: \{ status: "live" \} \}\}/,
    "Live KPI drills down to /targets?status=live",
  );
  assert.match(
    indexSrc,
    /link=\{\{ to: "\/targets", search: \{ status: "paused" \} \}\}/,
    "Paused KPI drills down to /targets?status=paused",
  );
  assert.match(
    indexSrc,
    /to="\/users\/\$id"/,
    "Recent Transactions customers link to user workspace",
  );

  const recRepoSrc = fs.readFileSync(
    path.resolve(root, "src/lib/repositories/recordings.ts"),
    "utf8",
  );
  assert.match(
    recRepoSrc,
    /tz_offset_minutes:/,
    "recordings list sends viewer timezone offset for date_from/date_to parity",
  );

  console.log("overview chart + system log filter regressions: OK");
});

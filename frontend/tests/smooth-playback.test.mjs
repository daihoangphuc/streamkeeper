// Regressions for the Smooth Recording Playback plan (findings 12, 15, 18).
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const read = (rel) => fs.readFileSync(path.resolve(root, rel), "utf8");

await test("smooth playback: resume survives in-app recording switch (finding 12)", () => {
  const hls = read("src/components/player/use-hls-player.ts");
  assert.match(hls, /const sourceRecordingIdRef = useRef<string \| null>\(null\);/);
  assert.match(hls, /const resolvedSourceRef = useRef</);
  assert.match(
    hls,
    /source !== resolvedSourceRef\.current \|\| sourceRecordingIdRef\.current !== recordingId/,
  );
  const stamps = hls.match(/sourceRecordingIdRef\.current = recordingId;/g) ?? [];
  assert.ok(stamps.length >= 2, "both source-resolution paths must stamp the recording id");
  const page = read("src/routes/recordings.$id.tsx");
  assert.match(
    page,
    /setExportJob\(null\);[\s\S]*?setExportGateAction\(null\);[\s\S]*?\}, \[id\]\);/,
    "export/action state must reset on recording id change",
  );
});

await test("smooth playback: keyboard focus keeps shortcuts alive (finding 15)", () => {
  const sc = read("src/components/player/use-player-shortcuts.ts");
  assert.match(sc, /PLAYER_FORM_NATIVE_KEYS/);
  assert.match(sc, /formInsidePlayer/);
  assert.match(
    sc,
    /e\.code === "Space"[\s\S]{0,120}activeEl\?\.closest\(/,
    "Space on a focused player button must activate the button, not toggle play",
  );
});

await test("smooth playback: R2 probes bounded to the mirrored window (finding 18)", () => {
  const r2 = read("worker-r2.ts");
  assert.match(r2, /R2_HOT_EARLY_SEGMENTS/);
  assert.match(r2, /if \(segIdx >= hotLimit\) return null;/);
});

await test("playback optimization A-P3: player mount is not gated on recording detail", () => {
  const page = read("src/routes/recordings.$id.tsx");
  // No early-return skeleton may precede the player: detail-pending must
  // fall through to the single render tree that contains RecordingPlayer.
  assert.doesNotMatch(
    page,
    /if \(initialLoading\) \{\s*return/,
    "recordings.$id.tsx must not early-return a skeleton while detail loads (A-P3)",
  );
  // Player is keyed by the route id, not by detail data, so it mounts (and
  // starts loading once the playback URL resolves) before detail arrives.
  assert.match(page, /<RecordingPlayer\s+recordingId=\{id\}/);
  assert.match(page, /poster=\{recording\?\.thumbnail_url \?\? null\}/);
  // Full-page error only when playback also failed; a detail failure with a
  // working playback URL degrades inline instead of unmounting the player.
  assert.match(
    page,
    /if \(detailFailed && !playbackQuery\.data && !playbackQuery\.isPending\)/,
    "detail error must not unmount a working player (A-P3)",
  );
  assert.match(page, /detailFailed \? \(\s*<LoadError/);
});

await test("playback optimization A-P4: initialData stamped with real list fetch time", () => {
  const page = read("src/routes/recordings.$id.tsx");
  assert.doesNotMatch(
    page,
    /initialDataUpdatedAt: 0/,
    "initialDataUpdatedAt: 0 forces a redundant detail refetch from list (A-P4)",
  );
  assert.match(page, /initialDataUpdatedAt: \(\) => cachedRecording\?\.dataUpdatedAt/);
  assert.match(
    page,
    /getQueryState\(queryKey\)\?\.dataUpdatedAt/,
    "freshness stamp must come from the source list query (RecordingOut has no updated_at)",
  );
});

await test("playback optimization A-P5: storyboard sprite preload is first-sheet, low priority, lazy rest", () => {
  const timeline = read("src/components/player/player-timeline.tsx");
  assert.match(timeline, /fetchPriority\?: string \}\)\.fetchPriority = "low"/);
  assert.match(
    timeline,
    /const firstSheet = story\.cues\.find\([\s\S]*?warmStoryboardSheet\(firstSheet\)/,
    "only the first sprite sheet may preload eagerly (A-P5)",
  );
  assert.doesNotMatch(
    timeline,
    /for \(const cue of story\.cues\) \{\s*if \(cue\.x !== null && cue\.baseUrl\) urls\.add/,
    "preloading every sprite sheet competes with the first segment (A-P5)",
  );
  assert.match(
    timeline,
    /storyCueForTime\(currentStory\.cues, next\.time\)[\s\S]*?warmStoryboardSheet\(cue\.baseUrl\)/,
    "later sheets must warm lazily on hover/scrub (A-P5)",
  );
});

await test("playback optimization A-P6: hls.worker.js cached without immutable pinning", () => {
  const headers = read("public/_headers");
  const workerBlock = headers.match(/\/hls\.worker\.js\s*\n\s*Cache-Control: ([^\n]+)/);
  assert.ok(workerBlock, "public/_headers must set Cache-Control for /hls.worker.js (A-P6)");
  assert.match(workerBlock[1], /max-age=\d+/);
  assert.match(workerBlock[1], /stale-while-revalidate=\d+/);
  assert.doesNotMatch(
    workerBlock[1],
    /immutable/,
    "fixed-name worker must not be immutable: stale worker vs new hls.js breaks playback (A-P6)",
  );
});

await test("playback optimization A-P7: fetch priorities on playback path", () => {
  const client = read("src/lib/api-client.ts");
  assert.match(client, /priority\?: FetchPriority/);
  assert.match(client, /options\.priority \? \{ priority: options\.priority \}/);

  const page = read("src/routes/recordings.$id.tsx");
  assert.match(page, /recordingsRepository\.get\(id, \{ priority: "high" \}\)/);
  assert.match(page, /priority: "high" \}\)\s*\n?\s*\.catch\(\(\) => null\)/);
  assert.match(
    page,
    /limit: 31,[\s\S]*?priority: "low"/,
    "sidebar list must fetch at low priority (A-P7)",
  );

  const hls = read("src/components/player/use-hls-player.ts");
  const seekHints = hls.match(/seek-hint\?time_seconds=[\s\S]{0,220}?priority: "low"/g) ?? [];
  assert.equal(seekHints.length, 3, "all three seek-hint posts must be low priority (A-P7)");
  assert.match(hls, /storyboard\.vtt`, \{[\s\S]*?priority: "low"/);
  assert.match(
    hls,
    /fetchSetup: \(context, initParams\) => \{[\s\S]*?firstFragRequested[\s\S]*?priority = "high"/,
    "manifest/first fragment must fetch at high priority via fetchSetup (A-P7)",
  );

  const prefetch = read("src/lib/playback-prefetch.ts");
  assert.match(prefetch, /priority: "low"/, "hover prefetch must be low priority (A-P7)");
});

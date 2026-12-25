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

// Regressions for automatic Video+Audio <-> Audio-only MSE track mode switching.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

await test("hls track mode regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const srcPath = path.resolve(root, "src/lib/hls-track-mode.ts");
  const source = fs.readFileSync(srcPath, "utf8");

  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });
  const probeFile = path.resolve(probeDir, "__hls_track_mode_probe.mjs");
  fs.writeFileSync(probeFile, js);

  try {
    const mod = await import(pathToFileURL(probeFile).href);
    const {
      detectFragTrackMode,
      detectCodecTrackMode,
      extractAudioOnlyRanges,
      fragCoversTime,
      shouldSwitchTrackMode,
      trackModeAtTime,
    } = mod;

    // 1) Fragment track mode detection
    assert.equal(
      detectFragTrackMode({ video: { startPTS: 0 }, audio: { startPTS: 0 }, audiovideo: null }),
      "av",
    );
    assert.equal(
      detectFragTrackMode({ audiovideo: { startPTS: 0 }, audio: null, video: null }),
      "av",
    );
    assert.equal(
      detectFragTrackMode({ audio: { startPTS: 5500 }, video: null, audiovideo: null }),
      "audio",
    );
    assert.equal(detectFragTrackMode({}), "unknown");
    assert.equal(detectFragTrackMode(null), "unknown");
    assert.equal(detectFragTrackMode(undefined), "unknown");

    // 2) BUFFER_CODECS payload detection
    assert.equal(detectCodecTrackMode({ video: {}, audio: {} }), "av");
    assert.equal(detectCodecTrackMode({ audio: {} }), "audio");
    assert.equal(detectCodecTrackMode({ tracks: { audio: {} } }), "audio");
    assert.equal(detectCodecTrackMode({ tracks: { video: {}, audio: {} } }), "av");
    assert.equal(detectCodecTrackMode({}), "unknown");
    assert.equal(detectCodecTrackMode(undefined), "unknown");

    // 3) Coverage check prevents switching prematurely during prefetch
    assert.equal(fragCoversTime(5520, 5540, 5537), true, "seek at minute 92 hits audio segment");
    assert.equal(
      fragCoversTime(2490, 2510, 2485),
      false,
      "prefetch ahead by 5s must not switch mid-video",
    );
    assert.equal(
      fragCoversTime(2490, 2510, 2489),
      true,
      "boundary tolerance triggers right on edge",
    );
    assert.equal(fragCoversTime(Number.NaN, 10, 5), false);

    // 4) Switch gating and anti-loop cooldown
    assert.equal(
      shouldSwitchTrackMode("av", "audio", { targetTime: 5537, nowMs: 1000 }),
      true,
      "av -> audio allowed",
    );
    assert.equal(
      shouldSwitchTrackMode("audio", "av", { targetTime: 600, nowMs: 5000 }),
      true,
      "audio -> av allowed when seeking back",
    );
    assert.equal(shouldSwitchTrackMode("av", "av", { targetTime: 10, nowMs: 1000 }), false);
    assert.equal(shouldSwitchTrackMode("unknown", "audio", { targetTime: 10, nowMs: 1000 }), false);
    assert.equal(shouldSwitchTrackMode("av", "unknown", { targetTime: 10, nowMs: 1000 }), false);

    const last = { mode: "audio", time: 5537, at: 1000 };
    assert.equal(
      shouldSwitchTrackMode("av", "audio", {
        targetTime: 5537.5,
        nowMs: 2000,
        lastSwitch: last,
      }),
      false,
      "cooldown blocks immediate loop at same timestamp",
    );
    assert.equal(
      shouldSwitchTrackMode("av", "audio", {
        targetTime: 5537.5,
        nowMs: 4000,
        lastSwitch: last,
      }),
      true,
      "switch allowed again after cooldown expires",
    );
    assert.equal(
      shouldSwitchTrackMode("av", "audio", {
        targetTime: 4000,
        nowMs: 2000,
        lastSwitch: last,
      }),
      true,
      "switch allowed immediately at a distant seek target",
    );

    // 5) Track-map extraction and lookup for audio-only chapters
    const ranges = extractAudioOnlyRanges([
      { start: 0, duration: 20, title: null },
      { start: 5520, duration: 20, title: "sk:audio" },
      { start: 5540, duration: 20, title: "sk:audio" },
      { start: 6000, duration: 20, title: "other" },
      { start: 6200, duration: 15, title: "sk:audio" },
    ]);
    assert.deepEqual(ranges, [
      { start: 5520, end: 5560 },
      { start: 6200, end: 6215 },
    ]);
    assert.equal(trackModeAtTime(ranges, 5537), "audio");
    assert.equal(trackModeAtTime(ranges, 600), "av");
    assert.equal(trackModeAtTime(ranges, 6210), "audio");
  } finally {
    fs.rmSync(probeFile, { force: true });
  }

  console.log("hls track mode regressions: OK");
});

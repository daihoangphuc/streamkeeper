// Playback QoE session: TTFF/seek/stall definitions, sampling, buffer math.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
fs.mkdirSync(probeDir, { recursive: true });
const source = fs.readFileSync(path.resolve(root, "src/lib/playback-qoe.ts"), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const probeFile = path.resolve(probeDir, "playback-qoe.mjs");
fs.writeFileSync(probeFile, js);
const { PlaybackQoeSession, computeBufferConfig, fragDurationStats, qoeSampled } = await import(
  pathToFileURL(probeFile).href
);

await test("buffer config follows measured fragment duration", () => {
  const d8 = computeBufferConfig(8, 6_000_000);
  assert.equal(d8.maxBufferLength, 48);
  assert.equal(d8.backBufferLength, 24);
  assert.ok(d8.maxBufferSize <= 48 * 1000 * 1000);
  const d20 = computeBufferConfig(20, 6_000_000);
  assert.equal(d20.maxBufferLength, 60);
  assert.equal(d20.backBufferLength, 30);
  // Low rendition: never below two fragments of bytes.
  const low = computeBufferConfig(8, 950_000);
  assert.ok(low.maxBufferSize >= (2 * 8 * 950_000) / 8);
  // Garbage inputs fall back to the 8s profile.
  assert.equal(computeBufferConfig(0, 0).maxBufferLength, 48);
});

await test("frag duration stats median/p95, junk filtered", () => {
  const stats = fragDurationStats([8, 8, 8.1, 7.9, 8, Number.NaN, -1, 999]);
  assert.equal(stats.medianMs, 8000);
  assert.ok(stats.p95Ms >= 8000);
  assert.deepEqual(fragDurationStats([]), { medianMs: null, p95Ms: null });
});

await test("sampling is deterministic per view", () => {
  assert.equal(qoeSampled("abc", 1), true);
  assert.equal(qoeSampled("abc", 0), false);
  assert.equal(qoeSampled("view-1", 0.5), qoeSampled("view-1", 0.5));
});

await test("session: ttff, seek classes, stall exclusion, payload caps", () => {
  const q = new PlaybackQoeSession("view-1", 1000);
  q.recordAttempt();
  q.recordReady(2500);
  q.recordPlayIntent(3000); // preloaded: ready before click
  q.recordFirstFrame(3200);
  // Cold seek 2.3s, buffered seek 80ms, one superseded.
  q.recordSeekStart(5000, false);
  q.recordSeekFrame(7300);
  q.recordSeekStart(8000, true);
  q.recordSeekFrame(8080);
  q.recordSeekStart(9000, false);
  q.recordSeekStart(9100, false);
  q.recordSeekFrame(10000);
  // Waiting during seek is not a stall; waiting while playing is.
  q.recordWaiting(11000, true);
  q.recordPlaying(10000);
  q.recordWaiting(12000, false);
  q.recordPlaying(13500);
  q.recordLevelLoaded([8, 8, 8, 8, 2.5], 8); // short tail dropped
  q.recordFragLoaded(6_000_000);
  const payload = q.buildPayload("pagehide", true, 20000, 42, 3600);
  assert.equal(payload.startup.outcome, "played");
  assert.equal(payload.startup.click_to_frame_ms, 200);
  assert.equal(payload.startup.mount_to_ready_ms, 1500);
  assert.equal(payload.startup.preloaded, true);
  assert.deepEqual(payload.seeks.latency_ms, [2300, 900]);
  assert.deepEqual(payload.seeks.buffered_latency_ms, [80]);
  assert.equal(payload.seeks.superseded_count, 1);
  assert.equal(payload.stalls.count, 1);
  assert.deepEqual(payload.stalls.duration_ms, [1500]);
  assert.equal(payload.frag.duration_median_ms, 8000);
  assert.equal(payload.frag.target_duration_s, 8);
  assert.equal(payload.seq, 1);
});

await test("player wires beacon keepalive + csrf header, no console timing", () => {
  const apiClient = fs.readFileSync(path.resolve(root, "src/lib/api-client.ts"), "utf8");
  assert.match(apiClient, /apiBeacon[\s\S]*keepalive: true/);
  assert.match(apiClient, /"X-Requested-With": "StreamKeeper"/);
  const player = fs.readFileSync(
    path.resolve(root, "src/components/player/use-hls-player.ts"),
    "utf8",
  );
  assert.doesNotMatch(
    player,
    /console\.info\("\[streamkeeper\.playback\] (first-frame|seek-frame)"/,
  );
  assert.match(player, /computeBufferConfig\(/);
  assert.doesNotMatch(player, /20s chunks|15-18 MB/);
});

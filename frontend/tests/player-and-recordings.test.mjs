// Regressions for player preferences, recordings UI preferences, timeline tooltip clamping,
// H:MM:SS time formatting, and SSE query invalidation isolation.
// Run with: npm test  (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

await test("player and recordings regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });

  function transpileProbe(relTsPath, probeRelPath) {
    const srcPath = path.resolve(root, relTsPath);
    const source = fs.readFileSync(srcPath, "utf8");
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const probeFile = path.resolve(probeDir, path.basename(probeRelPath));
    fs.writeFileSync(probeFile, js);
    return probeFile;
  }

  function makeMemoryStorage(seed = {}) {
    const map = new Map(Object.entries(seed));
    return {
      getItem(k) {
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        map.set(k, String(v));
      },
    };
  }

  const probeFiles = [];
  try {
    const prefsProbe = transpileProbe(
      "src/lib/player-prefs.ts",
      "src/lib/__player_prefs_probe.mjs",
    );
    const storyProbe = transpileProbe(
      "src/components/video-storyboard.ts",
      "src/components/__video_storyboard_probe.mjs",
    );
    const queryProbe = transpileProbe(
      "src/lib/query-client.ts",
      "src/lib/__query_client_probe.mjs",
    );
    const recDisplayProbe = transpileProbe(
      "src/lib/recording-display.ts",
      "src/lib/__recording_display_probe.mjs",
    );
    const bootHintProbe = transpileProbe(
      "src/lib/ui-boot-hint.ts",
      "src/lib/__ui_boot_hint_probe.mjs",
    );
    const apiErrorProbe = transpileProbe("src/lib/api-error.ts", "src/lib/__api_error_probe.mjs");
    probeFiles.push(
      prefsProbe,
      storyProbe,
      queryProbe,
      recDisplayProbe,
      bootHintProbe,
      apiErrorProbe,
    );

    const prefs = await import(pathToFileURL(prefsProbe).href);
    const story = await import(pathToFileURL(storyProbe).href);
    const qc = await import(pathToFileURL(queryProbe).href);
    const recDisplay = await import(pathToFileURL(recDisplayProbe).href);
    const bootHint = await import(pathToFileURL(bootHintProbe).href);
    const apiError = await import(pathToFileURL(apiErrorProbe).href);

    // 1) Player preferences load/save + validation + clamping + corrupt JSON safety
    const storage = makeMemoryStorage();
    assert.deepEqual(prefs.loadPlayerPrefs(storage), { volume: 1, muted: false, playbackRate: 1 });
    const saved = prefs.savePlayerPrefs({ volume: 2.5, muted: true, playbackRate: 1.5 }, storage);
    assert.deepEqual(saved, { volume: 1, muted: true, playbackRate: 1.5 });
    assert.deepEqual(prefs.loadPlayerPrefs(storage), { volume: 1, muted: true, playbackRate: 1.5 });

    const badRate = prefs.savePlayerPrefs({ volume: -0.4, playbackRate: 99 }, storage);
    assert.deepEqual(badRate, { volume: 0, muted: true, playbackRate: 1 });

    const corruptStorage = makeMemoryStorage({ "streamkeeper.player.prefs.v1": "{not-valid-json" });
    assert.deepEqual(prefs.loadPlayerPrefs(corruptStorage), {
      volume: 1,
      muted: false,
      playbackRate: 1,
    });

    // 2) Recordings UI preferences load/save + fallback
    const uiStorage = makeMemoryStorage({
      "streamkeeper.recordings.ui.v1": JSON.stringify({ view: "table", limit: 999 }),
    });
    assert.deepEqual(prefs.loadRecordingsUiPrefs(uiStorage), { view: "grid", limit: 24 });
    assert.deepEqual(prefs.saveRecordingsUiPrefs({ view: "list", limit: 48 }, uiStorage), {
      view: "list",
      limit: 48,
    });
    assert.deepEqual(prefs.loadRecordingsUiPrefs(uiStorage), { view: "list", limit: 48 });

    // 3) Timeline tooltip clamping prevents left/right edge clipping
    assert.equal(prefs.clampTooltipPct(0), 7);
    assert.equal(prefs.clampTooltipPct(100), 93);
    assert.equal(prefs.clampTooltipPct(50), 50);
    assert.equal(prefs.clampTooltipPct(Number.NaN), 50);

    // 4) formatPlayerTime for <1h and >=1h timestamps
    assert.equal(story.formatPlayerTime(65), "1:05");
    assert.equal(story.formatPlayerTime(3605), "1:00:05");
    assert.equal(story.formatPlayerTime(5537), "1:32:17");
    assert.equal(story.formatPlayerTime(-3), "0:00");

    // 5) SSE invalidation must NOT cascade "recordings" -> "playback" / "recording-bundle"
    const wantedRec = new Set(["recordings"]);
    assert.equal(qc.shouldInvalidateQuery(["recordings-page", 24, 0], wantedRec), true);
    assert.equal(qc.shouldInvalidateQuery(["recording", "rec-1"], wantedRec), true);
    assert.equal(qc.shouldInvalidateQuery(["playback", "rec-1"], wantedRec), false);
    assert.equal(qc.shouldInvalidateQuery(["recording-bundle", "rec-1"], wantedRec), false);
    // Explicit playback invalidation remains supported if ever requested directly
    assert.equal(qc.shouldInvalidateQuery(["playback", "rec-1"], new Set(["playback"])), true);

    // 6) Watch progress persistence, resume threshold, completion snap, and LRU eviction
    const watchStorage = makeMemoryStorage();
    prefs.saveWatchProgress("too-short", 2.4, 600, watchStorage, 1000);
    assert.equal(prefs.getWatchProgress("too-short", watchStorage), null);
    assert.equal(prefs.getResumeSeconds(prefs.getWatchProgress("too-short", watchStorage)), null);

    prefs.saveWatchProgress("mid-watch", 3134.8, 6850, watchStorage, 2000);
    const mid = prefs.getWatchProgress("mid-watch", watchStorage);
    assert.equal(prefs.getResumeSeconds(mid), 3134);
    assert.equal(Math.round(prefs.getWatchProgressPct("mid-watch", 6850, watchStorage)), 46);

    // Near end (>= 96%) marks card 100% watched while returning null for resume
    prefs.saveWatchProgress("nearly-done", 97, 100, watchStorage, 3000);
    assert.equal(prefs.getWatchProgressPct("nearly-done", 100, watchStorage), 100);
    assert.equal(prefs.getResumeSeconds(prefs.getWatchProgress("nearly-done", watchStorage)), null);

    prefs.clearWatchProgress("mid-watch", watchStorage);
    assert.equal(prefs.getWatchProgress("mid-watch", watchStorage), null);

    // LRU eviction caps stored entries at 120
    for (let i = 0; i < 125; i++) {
      prefs.saveWatchProgress(`rec-${i}`, 60, 600, watchStorage, 10_000 + i);
    }
    const watchMap = prefs.loadWatchProgressMap(watchStorage);
    assert.equal(Object.keys(watchMap).length, 120);
    assert.equal("rec-0" in watchMap, false);
    assert.equal("rec-124" in watchMap, true);

    // 7) Buffered range check + hover pre-warm rate/bucket gate
    const buffered = [
      { start: 0, end: 20 },
      { start: 100, end: 140 },
    ];
    assert.equal(prefs.isTimeInBufferedRanges(buffered, 10), true);
    assert.equal(prefs.isTimeInBufferedRanges(buffered, 19.9), false);
    assert.equal(prefs.isTimeInBufferedRanges(buffered, 50), false);
    assert.equal(prefs.isTimeInBufferedRanges(buffered, 120), true);
    assert.equal(prefs.isTimeInBufferedRanges(buffered, -1), false);

    const initialHover = { lastBucket: -1, lastSentAt: 0 };
    assert.deepEqual(prefs.shouldDispatchHoverWarm(initialHover, 0, 1000), {
      shouldSend: false,
      bucket: -1,
    });
    assert.deepEqual(prefs.shouldDispatchHoverWarm(initialHover, Number.NaN, 1000), {
      shouldSend: false,
      bucket: -1,
    });

    const firstHover = prefs.shouldDispatchHoverWarm(initialHover, 20, 1000);
    assert.deepEqual(firstHover, { shouldSend: true, bucket: 2 });

    const hoverState1 = { lastBucket: firstHover.bucket, lastSentAt: 1000 };
    // Cross-bucket within 1200ms minIntervalMs is suppressed
    assert.deepEqual(prefs.shouldDispatchHoverWarm(hoverState1, 45, 1800), {
      shouldSend: false,
      bucket: 5,
    });
    // Cross-bucket after 1200ms minIntervalMs succeeds
    assert.deepEqual(prefs.shouldDispatchHoverWarm(hoverState1, 45, 2250), {
      shouldSend: true,
      bucket: 5,
    });
    // Same bucket within 15000ms cooldown is suppressed
    assert.deepEqual(prefs.shouldDispatchHoverWarm(hoverState1, 22, 10_000), {
      shouldSend: false,
      bucket: 2,
    });
    // Same bucket after 15000ms cooldown succeeds
    assert.deepEqual(prefs.shouldDispatchHoverWarm(hoverState1, 22, 16_500), {
      shouldSend: true,
      bucket: 2,
    });

    // 7b) Continuous playhead ahead-warm gate & micro-gap jumper
    const aheadState0 = { lastBucket: -1, lastSentAt: 0 };
    assert.deepEqual(prefs.shouldDispatchPlayheadAheadWarm(aheadState0, 31, 600, 1000), {
      shouldSend: true,
      bucket: 1,
    });
    const aheadState1 = { lastBucket: 1, lastSentAt: 1000 };
    // Near end of recording is suppressed
    assert.deepEqual(prefs.shouldDispatchPlayheadAheadWarm(aheadState1, 599, 600, 10_000), {
      shouldSend: false,
      bucket: 1,
    });
    // Cross-bucket within 4000ms minInterval is suppressed, allowed after 4000ms
    assert.deepEqual(prefs.shouldDispatchPlayheadAheadWarm(aheadState1, 52, 600, 3500), {
      shouldSend: false,
      bucket: 2,
    });
    assert.deepEqual(prefs.shouldDispatchPlayheadAheadWarm(aheadState1, 52, 600, 5500), {
      shouldSend: true,
      bucket: 2,
    });

    // Micro-gap jump across a 0.35s discontinuity gap, ignored if comfortably buffered or gap too wide
    const gappedRanges = [
      { start: 0, end: 10.0 },
      { start: 10.35, end: 20.0 },
      { start: 30.0, end: 40.0 },
    ];
    assert.equal(prefs.findBufferedGapJumpTarget(gappedRanges, 5.0), null);
    const jumpTarget = prefs.findBufferedGapJumpTarget(gappedRanges, 10.0);
    assert.ok(jumpTarget !== null && Math.abs(jumpTarget - 10.39) < 1e-6);
    assert.equal(prefs.findBufferedGapJumpTarget(gappedRanges, 20.0), null);
    // Wider watchdog gap jump crosses a 4.5s dropped-frame hole on multi-hour recordings
    const wideHoleRanges = [
      { start: 2100, end: 2179.0 },
      { start: 2183.5, end: 2220.0 },
    ];
    assert.equal(prefs.findBufferedGapJumpTarget(wideHoleRanges, 2179.0), null);
    const wideJump = prefs.findBufferedGapJumpTarget(wideHoleRanges, 2179.0, { maxGapSec: 8.0 });
    assert.ok(wideJump !== null && Math.abs(wideJump - 2183.54) < 1e-6);

    // 7c) Seek-hint bucket/cooldown coalescing, 429 Retry-After backoff, and buffered-ahead probe
    const seek0 = { lastBucket: -1, lastSentAt: 0 };
    const firstSeek = prefs.shouldDispatchSeekWarm(seek0, 2179.12, 10_000);
    assert.deepEqual(firstSeek, { shouldSend: true, bucket: 217, deferMs: 0 });
    const seek1 = { lastBucket: firstSeek.bucket, lastSentAt: 10_000 };
    // Duplicate fire in same 10s bucket within 8s cooldown is suppressed with no defer
    assert.deepEqual(prefs.shouldDispatchSeekWarm(seek1, 2175.0, 10_200), {
      shouldSend: false,
      bucket: 217,
      deferMs: 0,
    });
    // Rapid jump to new bucket within 600ms returns trailing deferMs so landing position still warms
    assert.deepEqual(prefs.shouldDispatchSeekWarm(seek1, 2714.86, 10_250), {
      shouldSend: false,
      bucket: 271,
      deferMs: 350,
    });
    assert.deepEqual(prefs.shouldDispatchSeekWarm(seek1, 2714.86, 10_700), {
      shouldSend: true,
      bucket: 271,
      deferMs: 0,
    });
    assert.equal(prefs.computeSeekHintBackoffUntil(1_000, undefined), 16_000);
    assert.equal(prefs.computeSeekHintBackoffUntil(1_000, 2), 6_000);
    assert.equal(prefs.computeSeekHintBackoffUntil(1_000, 30), 31_000);
    assert.equal(prefs.computeSeekHintBackoffUntil(1_000, 120), 66_000);

    assert.equal(prefs.bufferedAheadSeconds(wideHoleRanges, 2170), 9);
    assert.equal(prefs.bufferedAheadSeconds(wideHoleRanges, 2181), 0);

    // Seek-jitter loop detector: ignores scattered seeks, triggers at 5 clustered seeks in 2.5s,
    // respects 1.5s escape cooldown, and escalates levels 1 -> 2 -> 3.
    const loopState = prefs.createSeekLoopState();
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.58, 100), {
      triggered: false,
      count: 1,
      escapeLevel: 0,
    });
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.58, 160), {
      triggered: false,
      count: 2,
      escapeLevel: 0,
    });
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.58, 220), {
      triggered: false,
      count: 3,
      escapeLevel: 0,
    });
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.6, 280), {
      triggered: false,
      count: 4,
      escapeLevel: 0,
    });
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.6, 340), {
      triggered: true,
      count: 5,
      escapeLevel: 1,
    });
    // Cooldown prevents instant re-trigger before 1500ms
    for (let i = 0; i < 5; i++) {
      const r = prefs.recordSeekLoopEvent(loopState, 893.6, 400 + i * 50);
      assert.equal(r.triggered, false);
    }
    // After cooldown expires (340 + 1500 = 1840), next event in cluster escalates to level 2
    assert.deepEqual(prefs.recordSeekLoopEvent(loopState, 893.6, 1_900), {
      triggered: true,
      count: 6,
      escapeLevel: 2,
    });
    prefs.resetSeekLoopState(loopState);
    assert.equal(loopState.escapeLevel, 0);
    assert.equal(loopState.anchorSec, -1);

    const hlsPlayerSrc = fs.readFileSync(
      path.resolve(root, "src/components/player/use-hls-player.ts"),
      "utf8",
    );
    assert.match(
      hlsPlayerSrc,
      /computeSeekHintBackoffUntil/,
      "use-hls-player.ts must back off seek-hint requests when server returns 429",
    );
    assert.match(
      hlsPlayerSrc,
      /maxTimeToFirstByteMs:\s*25_000/,
      "use-hls-player.ts must align fragment TTFB timeout with backend 25s Telegram download budget",
    );
    assert.match(
      hlsPlayerSrc,
      /lastWatchdogTime[\s\S]*recoverMediaError/,
      "use-hls-player.ts stall watchdog must monitor actual playhead progress and escalate to recoverMediaError",
    );
    assert.match(
      hlsPlayerSrc,
      /teardownHlsInstance[\s\S]*stopLoad\(\)[\s\S]*detachMedia\(\)[\s\S]*destroy\(\)/,
      "use-hls-player.ts must cleanly stopLoad, detachMedia, and destroy hls.js instances on teardown/switch",
    );
    assert.match(
      hlsPlayerSrc,
      /backBufferLength:\s*30[\s\S]*maxBufferLength:\s*50[\s\S]*maxMaxBufferLength:\s*70[\s\S]*maxBufferSize:\s*48 \* 1000 \* 1000/,
      "use-hls-player.ts must keep 50s forward runway (2.5x 20s segment) while bounding back-buffer to 30s and MSE RAM to 48 MB",
    );
    assert.match(
      hlsPlayerSrc,
      /r\.end - now < 35/,
      "use-hls-player.ts must only trigger onTimeUpdate ahead-warm when forward buffer drops below 35s",
    );
    assert.match(
      hlsPlayerSrc,
      /nowMs - lastWatchSaveAt < 15_000[\s\S]*visibilitychange/,
      "use-hls-player.ts must throttle periodic watch-progress saves to 15s and flush on visibilitychange",
    );
    assert.match(
      hlsPlayerSrc,
      /nowMs - lastBufferBarAt < 250/,
      "use-hls-player.ts must throttle updateBufferBar during progressive chunk progress storms",
    );
    assert.match(
      hlsPlayerSrc,
      /unbufferedSeekCommitTimer[\s\S]*activeSeekTargetRef/,
      "use-hls-player.ts must accumulate rapid seekBy jumps and coalesce unbuffered commits",
    );
    assert.match(
      hlsPlayerSrc,
      /addEventListener\("loadeddata",\s*onLoadedData\)/,
      "use-hls-player.ts must clear buffering state on loadeddata to prevent seeked race spinners",
    );
    assert.match(
      hlsPlayerSrc,
      /MANIFEST_PARSED[\s\S]*dispatchAheadWarm\(0\.5\)/,
      "use-hls-player.ts must dispatch opening ahead-warm on MANIFEST_PARSED to cancel stale backend tasks",
    );
    assert.match(
      hlsPlayerSrc,
      /const isScrubPreview = isScrubbingRef\.current && !committed/,
      "use-hls-player.ts must route uncommitted drag/pointerdown scrub previews to single-segment hover=true warming",
    );
    assert.match(
      hlsPlayerSrc,
      /!\s*gate\.shouldSend && !\(forceCommit && gate\.deferMs > 0\)/,
      "use-hls-player.ts must let committed explicit seeks bypass 600ms drag-cooldown deferral when jumping to a new bucket",
    );
    assert.match(
      hlsPlayerSrc,
      /healthySince[\s\S]*softRemountCount = 0/,
      "use-hls-player.ts watchdog must reset softRemountCount after sustained healthy playback",
    );
    assert.match(
      hlsPlayerSrc,
      /BUFFER_SEEK_OVER_HOLE[\s\S]*BUFFER_NUDGE_ON_STALL[\s\S]*handleSeekLoopEscape/,
      "use-hls-player.ts must treat hls.js internal hole/nudge seeks as internal nudges and feed the seek-loop breaker",
    );
    assert.match(
      hlsPlayerSrc,
      /sameFragMediaErrorCount[\s\S]*media-error-skip-fragment[\s\S]*softRemountHls\(skipTo/,
      "use-hls-player.ts must skip past repeatedly failing bufferAppendError fragments instead of looping recoverMediaError forever",
    );
    assert.match(
      hlsPlayerSrc,
      /stallLoadingGraceSince[\s\S]*15_000/,
      "use-hls-player.ts watchdog must bound loadingNearPlayhead grace so a looping broken fragment cannot starve stall recovery",
    );
    const fragLoadedBlock = hlsPlayerSrc.match(
      /Hls\.Events\.FRAG_LOADED,[\s\S]*?Hls\.Events\.ERROR/,
    );
    assert.ok(fragLoadedBlock, "expected FRAG_LOADED handler before ERROR handler");
    assert.doesNotMatch(
      fragLoadedBlock[0],
      /mediaErrors\s*=\s*0/,
      "FRAG_LOADED must NOT reset mediaErrors before MSE SourceBuffer.appendBuffer() executes",
    );

    const overlaysSrc = fs.readFileSync(
      path.resolve(root, "src/components/player/player-overlays.tsx"),
      "utf8",
    );
    assert.match(
      overlaysSrc,
      /isBuffering && !loading && hasStarted/,
      "player-overlays.tsx must not paint buffering spinner over the initial Play button before playback starts",
    );

    const timelineSrc = fs.readFileSync(
      path.resolve(root, "src/components/player/player-timeline.tsx"),
      "utf8",
    );
    assert.match(
      timelineSrc,
      /onPointerDown[\s\S]*sendSeekHintRef\.current\(target,\s*true\)/,
      "player-timeline.tsx must trigger immediate seek pre-warm on pointerdown",
    );

    const prefetchSrc = fs.readFileSync(path.resolve(root, "src/lib/playback-prefetch.ts"), "utf8");
    assert.match(
      prefetchSrc,
      /delayMs = 650/,
      "playback-prefetch.ts must use 650ms hover dwell to avoid multi-video prefetch storms",
    );
    assert.match(
      prefetchSrc,
      /_abortActivePrefetch[\s\S]*new AbortController\(\)/,
      "playback-prefetch.ts must abort superseded in-flight card hover prefetches",
    );

    const metadataSidebarSrc = fs.readFileSync(
      path.resolve(root, "src/components/recordings/recording-metadata-sidebar.tsx"),
      "utf8",
    );
    assert.match(
      metadataSidebarSrc,
      /<details[\s\S]*Recording session/,
      "recording-metadata-sidebar.tsx must compact Metadata and Recording session into one collapsible panel",
    );
    const recordingDetailSrc = fs.readFileSync(
      path.resolve(root, "src/routes/recordings.$id.tsx"),
      "utf8",
    );
    assert.match(
      recordingDetailSrc,
      /<TargetRecordingsList[\s\S]*currentRecordingId=\{recording\.id\}/,
      "recordings.$id.tsx must render TargetRecordingsList for the recording's username in the sidebar",
    );
    assert.match(
      recordingDetailSrc,
      /qk\.targetRecordingsSidebar\([\s\S]*useMemo\(\s*\(\)\s*=>\s*\(hasMoreTargetRecordings/,
      "recordings.$id.tsx must isolate sidebar query key and memoize targetRecordings slice",
    );
    assert.match(
      recordingDetailSrc,
      /prev\?\.id === id && prev\.value === rounded \? prev : \{ id, value: rounded \}/,
      "recordings.$id.tsx must guard setResolvedDurationById against duplicate durationchange re-renders",
    );

    const playerUiSrc = fs.readFileSync(
      path.resolve(root, "src/components/player/use-player-ui.ts"),
      "utf8",
    );
    assert.match(
      playerUiSrc,
      /controlsVisibleRef[\s\S]*revealControls = useCallback/,
      "use-player-ui.ts must read controlsVisibleRef inside revealControls so fullscreen/keydown listeners stay stable",
    );
    const playerControlsSrc = fs.readFileSync(
      path.resolve(root, "src/components/player/player-controls.tsx"),
      "utf8",
    );
    assert.match(playerControlsSrc, /export const PlayerControls = memo\(/);
    assert.match(overlaysSrc, /export const PlayerOverlays = memo\(/);
    assert.match(overlaysSrc, /export const PlayerFooterBar = memo\(/);
    assert.match(timelineSrc, /export const PlayerTimeline = memo\(/);
    assert.match(timelineSrc, /const TimelineTrack = memo\(/);

    const recordingThumbSrc = fs.readFileSync(
      path.resolve(root, "src/components/recording-thumb.tsx"),
      "utf8",
    );
    assert.match(
      recordingThumbSrc,
      /eager && canLoad && !isLoaded && !failed/,
      "recording-thumb.tsx must only run infinite sk-shimmer on eager thumbnails so off-screen lazy rows do not waste GPU cycles",
    );
    const targetListSrc = fs.readFileSync(
      path.resolve(root, "src/components/recordings/target-recordings-list.tsx"),
      "utf8",
    );
    assert.match(
      targetListSrc,
      /contentVisibility:\s*"auto"[\s\S]*deferOffscreenPaint=\{idx >= 6\}/,
      "target-recordings-list.tsx must defer paint only for below-the-fold sidebar rows (idx >= 6)",
    );

    // 8) Broadcast title resolution replaces raw UUID storage keys with friendly titles
    assert.equal(recDisplay.isUuidLikeLabel("b8cf22c7-2019-4b4b-b014-cfaf99f18fe7"), true);
    assert.equal(recDisplay.isUuidLikeLabel("luna.streams · 2026-07-20"), false);

    assert.equal(
      recDisplay.formatRecordingTitle({
        recording: {
          storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
          created_at: "2026-11-30T13:15:00Z",
          title: "Late night gaming stream",
        },
        session: { title: "Fallback session title" },
        target: { username: "alex_live", display_name: "Alex Stream" },
        lang: "en",
      }),
      "Late night gaming stream",
    );

    assert.equal(
      recDisplay.formatRecordingTitle({
        recording: {
          storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
          created_at: "2026-11-30T13:15:00Z",
        },
        session: { title: "Evening Q&A session" },
        target: { username: "alex_live", display_name: "Alex Stream" },
        lang: "en",
      }),
      "Evening Q&A session",
    );

    assert.equal(
      recDisplay.formatRecordingTitle({
        recording: {
          storage_key: "recordings/luna.streams/2026-07-20/session-4/output.mp4",
          created_at: "2026-11-30T13:15:00Z",
        },
        lang: "en",
      }),
      "luna.streams · 2026-07-20 · session-4",
    );

    const fallbackEn = recDisplay.formatRecordingTitle({
      recording: {
        storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
        created_at: "2026-11-30T13:15:00Z",
      },
      target: { username: "alex_live", display_name: "Alex Stream" },
      lang: "en",
    });
    assert.match(fallbackEn, /^Alex Stream live · /);
    assert.doesNotMatch(fallbackEn, /b8cf22c7/i);

    const fallbackTargetDetailEn = recDisplay.formatRecordingTitle({
      recording: {
        storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
        created_at: "2026-11-30T13:15:00Z",
      },
      target: { username: "nguynhong01", display_name: "Nguyễn Hong" },
      lang: "en",
      includeCreator: false,
    });
    assert.match(fallbackTargetDetailEn, /^Livestream · /);

    const fallbackJa = recDisplay.formatRecordingTitle({
      recording: {
        storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
        created_at: "2026-11-30T13:15:00Z",
      },
      target: { username: "hana_live", display_name: "Hana" },
      lang: "ja",
    });
    assert.match(fallbackJa, /^Hana のライブ · /);

    const fallbackAr = recDisplay.formatRecordingTitle({
      recording: {
        storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
        created_at: "2026-11-30T13:15:00Z",
      },
      target: { username: "ali_stream", display_name: "Ali" },
      lang: "ar",
      includeCreator: false,
    });
    assert.match(fallbackAr, /^بث مباشر · /);

    const fallbackTw = recDisplay.formatRecordingTitle({
      recording: {
        storage_key: "b8cf22c7-2019-4b4b-b014-cfaf99f18fe7/index.m3u8",
        created_at: "2026-11-30T13:15:00Z",
      },
      target: { username: "taipei_stream", display_name: "小美" },
      lang: "zh-TW",
    });
    assert.match(fallbackTw, /^小美 的直播 · /);

    // 9) Non-sensitive UI boot hint helpers read/write/clear safely in SSR & browser
    assert.equal(bootHint.readUiBootHint(), null);
    const memHintStore = makeMemoryStorage();
    globalThis.window = {
      localStorage: {
        getItem: (k) => memHintStore.getItem(k),
        setItem: (k, v) => memHintStore.setItem(k, v),
        removeItem: (k) => {
          if (typeof memHintStore.setItem === "function") memHintStore.setItem(k, "");
        },
      },
    };
    try {
      bootHint.writeUiBootHint({
        authenticated: true,
        isAdmin: false,
        planTier: "pro",
        email: "  User@Example.COM ",
      });
      assert.deepEqual(bootHint.readUiBootHint(), {
        authenticated: true,
        isAdmin: false,
        planTier: "pro",
        email: "user@example.com",
      });
      bootHint.writeUiBootHint({
        authenticated: true,
        isAdmin: false,
        planTier: "studio",
        email: "member@example.com",
        name: "  Member Name  ",
        picture: "https://lh3.googleusercontent.com/a/avatar.png",
      });
      assert.deepEqual(bootHint.readUiBootHint(), {
        authenticated: true,
        isAdmin: false,
        planTier: "studio",
        email: "member@example.com",
        name: "Member Name",
        picture: "https://lh3.googleusercontent.com/a/avatar.png",
      });
      bootHint.clearUiBootHint();
      assert.equal(bootHint.readUiBootHint(), null);
    } finally {
      delete globalThis.window;
    }

    // 10) HTML / Cloudflare WAF error sanitization must never leak raw markup into UI
    const cfBlockHtml =
      '<!DOCTYPE html><html lang="en-US"><head><title>Attention Required! | Cloudflare</title></head>' +
      '<body><div id="cf-wrapper"><h1>Sorry, you have been blocked</h1>' +
      '<span>Cloudflare Ray ID: <strong class="font-semibold">a652c423f805a990</strong></span>' +
      "</div></body></html>";
    const cfExtracted = apiError.extractDetail(cfBlockHtml, {
      contentType: "text/html; charset=UTF-8",
      status: 403,
    });
    assert.equal(cfExtracted.rayId, "a652c423f805a990");
    assert.ok(cfExtracted.detail && !cfExtracted.detail.includes("<html"));
    assert.doesNotMatch(cfExtracted.detail, /Cloudflare/i);
    assert.match(cfExtracted.detail, /security firewall/i);

    apiError.registerApiErrorTranslator((key) =>
      key === "apiError.waf403" ? "Yêu cầu tạm thời bị chặn bởi tường lửa bảo mật." : key,
    );
    const cfExtractedVi = apiError.extractDetail(cfBlockHtml, {
      contentType: "text/html; charset=UTF-8",
      status: 403,
    });
    assert.match(cfExtractedVi.detail, /tường lửa bảo mật/);

    const genericHtml = "<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>";
    assert.deepEqual(
      apiError.extractDetail(genericHtml, { contentType: "text/html", status: 502 }),
      {},
    );

    assert.deepEqual(apiError.extractDetail({ detail: "Invalid token" }), {
      detail: "Invalid token",
    });
    const longPlain = "x".repeat(450);
    const boundedPlain = apiError.extractDetail(longPlain);
    assert.ok(boundedPlain.detail && boundedPlain.detail.length <= 301);

    // 11) Full pagination pure helpers & wiring across list views
    const paginationProbe = transpileProbe(
      "src/lib/pagination.ts",
      "src/lib/__pagination_probe.mjs",
    );
    probeFiles.push(paginationProbe);
    const pg = await import(pathToFileURL(paginationProbe).href);

    assert.equal(pg.computeTotalPages(null, 24), null);
    assert.equal(pg.computeTotalPages(0, 24), 1);
    assert.equal(pg.computeTotalPages(24, 24), 1);
    assert.equal(pg.computeTotalPages(25, 24), 2);
    assert.equal(pg.computeTotalPages(1615, 24), 68);

    assert.equal(pg.clampPage(0, 10), 1);
    assert.equal(pg.clampPage(15, 10), 10);
    assert.equal(pg.clampPage(4, null), 4);

    assert.deepEqual(pg.buildPaginationTokens(1, 1), [1]);
    assert.deepEqual(pg.buildPaginationTokens(3, 5), [1, 2, 3, 4, 5]);
    assert.deepEqual(pg.buildPaginationTokens(4, 7), [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(pg.buildPaginationTokens(1, 10), [1, 2, 3, 4, 5, "ellipsis-right", 10]);
    assert.deepEqual(pg.buildPaginationTokens(5, 10), [
      1,
      "ellipsis-left",
      4,
      5,
      6,
      "ellipsis-right",
      10,
    ]);
    assert.deepEqual(pg.buildPaginationTokens(10, 10), [1, "ellipsis-left", 6, 7, 8, 9, 10]);
    assert.deepEqual(pg.buildPaginationTokens(34, 68), [
      1,
      "ellipsis-left",
      33,
      34,
      35,
      "ellipsis-right",
      68,
    ]);

    assert.equal(pg.parsePageJumpInput("", 10), null);
    assert.equal(pg.parsePageJumpInput("abc", 10), null);
    assert.equal(pg.parsePageJumpInput("0", 10), null);
    assert.equal(pg.parsePageJumpInput("7", 10), 7);
    assert.equal(pg.parsePageJumpInput("99", 10), 10);

    for (const rel of [
      "src/components/recordings/recordings-bulk-bar.tsx",
      "src/routes/targets.$id.tsx",
      "src/routes/users_.$id.tsx",
      "src/components/users/users-list.tsx",
    ]) {
      assert.match(
        fs.readFileSync(path.resolve(root, rel), "utf8"),
        /<PaginationBar[\s>]/,
        `${rel} must render the shared PaginationBar component`,
      );
    }

    // 12) YouTube-style In-Stream Video Ads (frequency cap, ad-free tiers, mid-roll & lazy UI)
    const adsCfgProbe = transpileProbe("src/lib/ads-config.ts", "src/lib/__ads_cfg_probe.mjs");
    probeFiles.push(adsCfgProbe);
    const playerAdsRaw = fs
      .readFileSync(path.resolve(root, "src/lib/player-ads.ts"), "utf8")
      .replace(`from "@/lib/ads-config"`, `from "${pathToFileURL(adsCfgProbe).href}"`);
    const playerAdsJs = ts.transpileModule(playerAdsRaw, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const playerAdsProbe = path.resolve(probeDir, "__player_ads_probe.mjs");
    fs.writeFileSync(playerAdsProbe, playerAdsJs);
    probeFiles.push(playerAdsProbe);
    const pAds = await import(pathToFileURL(playerAdsProbe).href);

    const hybridAds = {
      enabled: true,
      hasCookieProviders: true,
      requiresConsent: false,
      frameOrigin: "https://ads.streamkeeper.loc.cc",
      adsterra: { hasRect: true },
      renewGateSeconds: 5,
      exportGateSeconds: 5,
      player: {
        mode: "hybrid",
        hasVastPreroll: true,
        hasVastMidroll: true,
        skipSeconds: 5,
        cooldownMinutes: 15,
        midrollMinutes: 15,
      },
    };

    // Paid / Admin users NEVER see in-stream ads
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: true,
        nowMs: 1_000_000,
        lastAdAtMs: 0,
      }).eligible,
      false,
    );

    // Free non-EEA user gets Hybrid (VAST + Overlay fallback) on first play
    assert.deepEqual(
      pAds.evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        nowMs: 1_000_000,
        lastAdAtMs: 0,
      }),
      { eligible: true, tryVast: true, allowOverlayFallback: true, skipSeconds: 5 },
    );

    // Pre-roll respects 15-minute cooldown across video switches
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        nowMs: 1_000_000 + 10 * 60_000,
        lastAdAtMs: 1_000_000,
      }).eligible,
      false,
    );
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        nowMs: 1_000_000 + 16 * 60_000,
        lastAdAtMs: 1_000_000,
      }).eligible,
      true,
    );

    // EEA visitor without cookie opt-in does NOT trigger cookie VAST/Adsterra
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "preroll",
        adsConfig: { ...hybridAds, requiresConsent: true },
        consent: "unset",
        isAdFreeUser: false,
        nowMs: 1_000_000,
        lastAdAtMs: 0,
      }).eligible,
      false,
    );

    // Mid-roll skips short videos (<20m), skips near-end (<90s left), and fires on long continuous watch
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "midroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        durationSeconds: 900,
        currentTimeSeconds: 600,
        watchedSecondsSinceLastAd: 900,
        midrollsShown: 0,
      }).eligible,
      false,
    );
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "midroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        durationSeconds: 2400,
        currentTimeSeconds: 2350,
        watchedSecondsSinceLastAd: 950,
        midrollsShown: 0,
      }).eligible,
      false,
    );
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "midroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        durationSeconds: 2400,
        currentTimeSeconds: 920,
        watchedSecondsSinceLastAd: 905,
        midrollsShown: 0,
      }).eligible,
      true,
    );
    assert.equal(
      pAds.evaluatePlayerAdBreak({
        slot: "midroll",
        adsConfig: hybridAds,
        consent: "unset",
        isAdFreeUser: false,
        durationSeconds: 7200,
        currentTimeSeconds: 4000,
        watchedSecondsSinceLastAd: 1000,
        midrollsShown: 4,
      }).eligible,
      false,
    );

    // Payload parser rejects non-HTTPS or script MIME
    assert.equal(
      pAds.parseVastCreativePayload({
        mediaUrl: "http://insecure.example/ad.mp4",
        mediaType: "video/mp4",
      }),
      null,
    );
    assert.equal(
      pAds.parseVastCreativePayload({
        mediaUrl: "https://cdn.example/vpaid.js",
        mediaType: "application/javascript",
      }),
      null,
    );

    // Architectural wiring checks: lazy overlay in video-player.tsx + adFree passed from recordings.$id.tsx
    const videoPlayerSrc = fs.readFileSync(
      path.resolve(root, "src/components/video-player.tsx"),
      "utf8",
    );
    assert.match(videoPlayerSrc, /LazyPlayerAdOverlay/);
    assert.match(videoPlayerSrc, /usePlayerAdBreak\(/);
    assert.match(recordingDetailSrc, /adFree=\{isAdFreeUser\}/);
  } finally {
    for (const file of probeFiles) {
      fs.rmSync(file, { force: true });
    }
  }

  console.log("player and recordings regressions: OK");
});

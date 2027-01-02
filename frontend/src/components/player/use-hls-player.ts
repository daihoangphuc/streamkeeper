import { type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { PlaybackSource, RecordingPlayerProps } from "@/components/player/player-types";
import {
  formatPlayerTime,
  parseStoryboardVtt,
  type StoryData,
} from "@/components/video-storyboard";
import { api, ApiError, apiBeacon, apiUrl, describeApiError } from "@/lib/api-client";
import { translate } from "@/lib/i18n";
import {
  type BufferCodecsLike,
  detectCodecTrackMode,
  detectFragTrackMode,
  type ElementaryStreamsLike,
  extractAudioOnlyRanges,
  fragCoversTime,
  type FragmentMetaLike,
  type MediaTrackMode,
  shouldSwitchTrackMode,
  type TimeRange,
  trackModeAtTime,
} from "@/lib/hls-track-mode";
import {
  bufferedAheadSeconds,
  clearWatchProgress,
  computeSeekHintBackoffUntil,
  createSeekLoopState,
  findBufferedGapJumpTarget,
  getResumeSeconds,
  getWatchProgress,
  isTimeInBufferedRanges,
  loadPlayerPrefs,
  recordSeekLoopEvent,
  resetSeekLoopState,
  savePlayerPrefs,
  saveWatchProgress,
  shouldDispatchHoverWarm,
  shouldDispatchPlayheadAheadWarm,
  shouldDispatchSeekWarm,
} from "@/lib/player-prefs";
import { computeBufferConfig, PlaybackQoeSession, qoeSampled } from "@/lib/playback-qoe";
import { recordingsRepository } from "@/lib/repositories/recordings";

let hlsModulePromise: Promise<typeof import("hls.js")> | null = null;
function getHlsModule(): Promise<typeof import("hls.js")> {
  if (!hlsModulePromise) {
    hlsModulePromise =
      typeof window !== "undefined"
        ? import("hls.js")
        : Promise.reject(new Error("hls.js is browser-only"));
  }
  return hlsModulePromise;
}

export function preloadHlsModule(): void {
  void getHlsModule().catch(() => {});
}

function isAbortPlayError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function useHlsPlayer({
  recordingId,
  poster,
  initialSource,
  initialSourcePending = false,
  storyboardUrl,
  title,
  artist,
  isAdmin = false,
  onDurationResolved,
  revealControls,
  showSeekFeedback,
  playLabel,
  replayLabel,
  pauseLabel,
  controlsShown = true,
  controlsShownRef: externalControlsShownRef,
}: Pick<
  RecordingPlayerProps,
  | "recordingId"
  | "poster"
  | "initialSource"
  | "initialSourcePending"
  | "storyboardUrl"
  | "title"
  | "artist"
  | "isAdmin"
  | "onDurationResolved"
> & {
  revealControls: () => void;
  showSeekFeedback: (text: string) => void;
  playLabel: string;
  replayLabel: string;
  pauseLabel: string;
  controlsShown?: boolean;
  controlsShownRef?: RefObject<boolean>;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isAdminRef = useRef(isAdmin);
  useEffect(() => {
    isAdminRef.current = isAdmin;
  }, [isAdmin]);
  const controlsShownRef = useRef(controlsShown);
  const externalControlsShownRefHolder = useRef(externalControlsShownRef);
  useEffect(() => {
    controlsShownRef.current = controlsShown;
    externalControlsShownRefHolder.current = externalControlsShownRef;
  }, [controlsShown, externalControlsShownRef]);
  const timeDisplayRef = useRef<HTMLSpanElement | null>(null);
  const currentTimeRef = useRef(0);
  const loadStartRef = useRef<number>(0);
  const playRequestedAtRef = useRef<number | null>(null);
  const qoeRef = useRef<PlaybackQoeSession | null>(null);
  const qoeSampleRateRef = useRef(1);
  const qoeFinalSentRef = useRef(false);
  const flushQoe = useCallback(
    (reason: string, final: boolean) => {
      const qoe = qoeRef.current;
      if (!qoe || (final && qoeFinalSentRef.current)) return;
      if (!qoeSampled(qoe.viewId, qoeSampleRateRef.current)) return;
      if (final) qoeFinalSentRef.current = true;
      const video = videoRef.current;
      const quality =
        video && typeof video.getVideoPlaybackQuality === "function"
          ? video.getVideoPlaybackQuality()
          : null;
      apiBeacon(
        `/api/v1/recordings/${recordingId}/playback-qoe`,
        qoe.buildPayload(
          reason,
          final,
          performance.now(),
          video?.currentTime ?? 0,
          video && Number.isFinite(video.duration) ? video.duration : 0,
          quality?.droppedVideoFrames ?? 0,
          quality?.totalVideoFrames ?? 0,
        ),
      );
    },
    [recordingId],
  );
  const playedRef = useRef(0);
  const bufferedRef = useRef(0);

  const [initialPrefs] = useState(() => loadPlayerPrefs());
  const [source, setSource] = useState<PlaybackSource | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isAudioOnly, setIsAudioOnly] = useState(false);
  const [audioOnlyRanges, setAudioOnlyRanges] = useState<TimeRange[]>([]);
  const [bufferedRanges, setBufferedRanges] = useState<Array<{ start: number; end: number }>>([]);
  const [bufferedPct, setBufferedPct] = useState(0);
  const [playedPct, setPlayedPct] = useState(0);
  const [ttffMs, setTtffMs] = useState<number | null>(null);
  const [qualityLevels, setQualityLevels] = useState<
    Array<{ bitrate: number; width: number; height: number }>
  >([]);
  const [qualityChoice, setQualityChoice] = useState(-1); // -1 = Auto (ABR)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hlsRef = useRef<any>(null);
  const [story, setStory] = useState<StoryData | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [canSkipFailedSegment, setCanSkipFailedSegment] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isEnded, setIsEnded] = useState(false);
  const [isMuted, setIsMuted] = useState<boolean>(initialPrefs.muted);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(initialPrefs.playbackRate);
  const [volume, setVolume] = useState<number>(initialPrefs.volume);
  const [isPip, setIsPip] = useState(false);
  const [resumePrompt, setResumePrompt] = useState<number | null>(null);

  const ttffDoneRef = useRef(false);
  const initialSeekResetRef = useRef(false);
  const pendingSeekRef = useRef<number | null>(null);
  const retryPositionRef = useRef<number | null>(null);
  const recoveryPositionRef = useRef<number | null>(null);
  const failedSegmentEndRef = useRef<number | null>(null);
  const resumeAfterRecoveryRef = useRef(false);
  const volumeRef = useRef<number>(initialPrefs.volume);
  const mutedRef = useRef<boolean>(initialPrefs.muted);
  const playbackRateRef = useRef<number>(initialPrefs.playbackRate);
  const isScrubbingRef = useRef(false);
  const initialStartPosRef = useRef(0);
  const audioRangesRef = useRef<TimeRange[]>([]);
  const hasTrackMapRef = useRef(false);
  const seekToSecondsRef = useRef<(targetSec: number) => void>(() => {});
  const seekByDebouncedRef = useRef<(targetSec: number) => void>(() => {});
  const onDurationResolvedRef = useRef(onDurationResolved);
  const loadedRecordingIdRef = useRef<string | null>(null);
  const hasLoadedSourceRef = useRef(false);
  const sourceRecordingIdRef = useRef<string | null>(null);
  const resolvedSourceRef = useRef<{ url: string; format: string } | null>(null);
  const hasStartedRef = useRef(false);
  const activeSeekTargetRef = useRef<number | null>(null);
  const lastKeySeekAtRef = useRef(0);
  const lastAuto403RefreshAtRef = useRef(0);
  const sendSeekHintRef = useRef<
    (timeSec: number, immediate?: boolean, committed?: boolean) => void
  >(() => {});
  const scheduleHoverSeekHintRef = useRef<(timeSec: number) => void>(() => {});
  const cancelHoverSeekHintRef = useRef<() => void>(() => {});
  const resumePromptTimerRef = useRef<number | null>(null);

  useEffect(() => {
    onDurationResolvedRef.current = onDurationResolved;
  }, [onDurationResolved]);

  useEffect(() => {
    return () => {
      if (resumePromptTimerRef.current !== null) window.clearTimeout(resumePromptTimerRef.current);
      loadedRecordingIdRef.current = null;
      hasLoadedSourceRef.current = false;
      lastAuto403RefreshAtRef.current = 0;
    };
  }, [recordingId]);

  useEffect(() => {
    let cancelled = false;
    const isSameLoadedRecording =
      loadedRecordingIdRef.current === recordingId && hasLoadedSourceRef.current;

    if (isSameLoadedRecording) {
      if (poster !== undefined) {
        setPosterUrl(poster ? apiUrl(poster) : null);
      }
      return () => {
        cancelled = true;
      };
    }

    loadedRecordingIdRef.current = recordingId;
    hasLoadedSourceRef.current = false;
    hasStartedRef.current = false;
    pendingSeekRef.current = null;
    activeSeekTargetRef.current = null;
    lastKeySeekAtRef.current = 0;
    setLoading(true);
    setIsBuffering(false);
    setRetrying(false);
    setError(null);
    setSource(null);
    sourceRecordingIdRef.current = null;
    resolvedSourceRef.current = null;
    setPosterUrl(poster ? apiUrl(poster) : null);
    setHasStarted(false);
    setIsPlaying(false);
    setIsEnded(false);
    setIsPip(false);
    setIsAudioOnly(false);
    audioRangesRef.current = [];
    hasTrackMapRef.current = false;
    setAudioOnlyRanges([]);
    isScrubbingRef.current = false;

    const savedEntry = getWatchProgress(recordingId);
    const resumeAt = getResumeSeconds(savedEntry);
    initialStartPosRef.current = resumeAt ?? 0;
    setResumePrompt(resumeAt);
    if (resumePromptTimerRef.current !== null) {
      window.clearTimeout(resumePromptTimerRef.current);
      resumePromptTimerRef.current = null;
    }
    if (resumeAt !== null) {
      resumePromptTimerRef.current = window.setTimeout(() => {
        resumePromptTimerRef.current = null;
        setResumePrompt(null);
      }, 8000);
    }
    currentTimeRef.current = resumeAt ?? 0;
    if (timeDisplayRef.current) {
      timeDisplayRef.current.textContent = formatPlayerTime(resumeAt ?? 0);
    }
    retryPositionRef.current = null;
    recoveryPositionRef.current = null;
    failedSegmentEndRef.current = null;
    setCanSkipFailedSegment(false);
    resumeAfterRecoveryRef.current = false;
    setDuration(0);
    setBufferedRanges([]);
    setBufferedPct(0);
    setPlayedPct(0);
    playedRef.current = 0;
    bufferedRef.current = 0;
    setTtffMs(null);
    setQualityLevels([]);
    setQualityChoice(-1);
    ttffDoneRef.current = false;
    playRequestedAtRef.current = null;
    initialSeekResetRef.current = false;
    loadStartRef.current = typeof performance !== "undefined" ? performance.now() : 0;
    qoeFinalSentRef.current = false;
    qoeRef.current = new PlaybackQoeSession(
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      loadStartRef.current,
    );
    qoeRef.current.resume = resumeAt !== null && resumeAt > 0;

    void (async () => {
      if (poster === undefined) {
        void recordingsRepository
          .thumbnailUrl(recordingId)
          .then((thumb) => {
            if (!cancelled && thumb) setPosterUrl(thumb);
          })
          .catch(() => {});
      }

      if (initialSource?.url) {
        if (initialSource.format === "hls" || initialSource.url.includes(".m3u8")) {
          preloadHlsModule();
        }
        hasLoadedSourceRef.current = true;
        sourceRecordingIdRef.current = recordingId;
        qoeSampleRateRef.current = initialSource.qoe_sample_rate ?? 1;
        const nextSource = {
          url: apiUrl(initialSource.url),
          format: initialSource.format ?? "mp4",
          qoe_sample_rate: initialSource.qoe_sample_rate,
        };
        resolvedSourceRef.current = nextSource;
        setSource(nextSource);
        setLoading(false);
        return;
      }

      if (initialSourcePending) {
        preloadHlsModule();
        setLoading(true);
        return;
      }

      // Warm the hls.js chunk in parallel with GET /playback to eliminate the 3-step waterfall.
      preloadHlsModule();
      try {
        const playbackUrl =
          resumeAt !== null && resumeAt > 0
            ? `/api/v1/recordings/${recordingId}/playback?start_seconds=${resumeAt.toFixed(2)}`
            : `/api/v1/recordings/${recordingId}/playback`;
        const res = await api.get<PlaybackSource>(playbackUrl, { priority: "high" });
        if (cancelled) return;
        if (!res.data?.url) {
          setError(translate("player.errNoSource"));
          return;
        }
        hasLoadedSourceRef.current = true;
        sourceRecordingIdRef.current = recordingId;
        qoeSampleRateRef.current = res.data.qoe_sample_rate ?? 1;
        const nextSource = {
          url: apiUrl(res.data.url),
          format: res.data.format ?? "mp4",
          qoe_sample_rate: res.data.qoe_sample_rate,
        };
        resolvedSourceRef.current = nextSource;
        setSource(nextSource);
      } catch (err) {
        if (cancelled) return;
        const described = describeApiError(err);
        setError(`${described.title}: ${described.message}`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    recordingId,
    poster,
    initialSource?.url,
    initialSource?.format,
    initialSource?.qoe_sample_rate,
    initialSourcePending,
  ]);

  const hasResolvedSource = Boolean(source);
  useEffect(() => {
    setStory(null);
    if (!storyboardUrl || !hasResolvedSource) return;

    let cancelled = false;
    let triggered = false;
    let timer: number | null = null;
    const storyboardAbort = new AbortController();
    const video = videoRef.current;

    const startFetch = () => {
      if (triggered || cancelled) return;
      triggered = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      video?.removeEventListener("loadedmetadata", startFetch);
      void (async () => {
        try {
          const res = await api.get<string>(`/api/v1/recordings/${recordingId}/storyboard.vtt`, {
            parse: "text",
            suppressUnauthorizedRedirect: true,
            signal: storyboardAbort.signal,
            // Hover thumbnails must not compete with manifest/first segment.
            priority: "low",
          });
          const text = typeof res.data === "string" ? res.data : "";
          const parsed = parseStoryboardVtt(text);
          if (!cancelled && parsed) setStory(parsed);
        } catch {
          /* storyboard is non-critical */
        }
      })();
    };

    if (video && video.readyState >= 1) {
      startFetch();
    } else {
      video?.addEventListener("loadedmetadata", startFetch, { once: true });
      timer = window.setTimeout(startFetch, 1500);
    }

    return () => {
      cancelled = true;
      storyboardAbort.abort();
      if (timer !== null) window.clearTimeout(timer);
      video?.removeEventListener("loadedmetadata", startFetch);
    };
  }, [recordingId, storyboardUrl, hasResolvedSource]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;
    // On an in-app recording switch this effect re-runs with the OLD source
    // before the new playback URL resolves; mounting it would consume the new
    // recording's resume position (finding 12). Only mount the source that was
    // resolved for the current recording (object identity + recording id).
    if (source !== resolvedSourceRef.current || sourceRecordingIdRef.current !== recordingId)
      return;

    let destroyed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hls: any = null;
    let fatalRetryTimer: number | null = null;
    let watchdogTimer: number | null = null;
    let seekHintTimer: number | null = null;
    let throttleTimer: number | null = null;
    let hoverHintTimer: number | null = null;
    let aheadWarmTimer: number | null = null;
    let seekCoalesceTimer: number | null = null;
    let seekFrameFallbackTimer: number | null = null;
    let unbufferedSeekCommitTimer: number | null = null;
    let pendingAheadFrontierSec = 0;
    let pendingSeekHintSec = 0;
    let seekHintBackoffUntil = 0;
    let lastExplicitSeekTarget = -1;
    let lastExplicitSeekAt = 0;
    let lastPlayingTime = 0;
    let internalNudgeUntil = 0;
    const seekLoopState = createSeekLoopState();
    let lastLoopEscapeTarget = -1;
    let lastLoopEscapeAt = -Infinity;
    let handleSeekLoopEscape: ((targetSec: number, nowMs: number) => boolean) | null = null;
    let onHealthyPlaybackProgress: ((currentSec: number) => void) | null = null;

    // Cleanly abort in-flight fragment XHRs, detach MSE SourceBuffers, and free
    // the Web Worker whenever tearing down or switching recordings.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const teardownHlsInstance = (inst: any) => {
      if (!inst) return;
      try {
        inst.stopLoad();
      } catch {
        /* ignore */
      }
      try {
        inst.detachMedia();
      } catch {
        /* ignore */
      }
      try {
        inst.destroy();
      } catch {
        /* ignore */
      }
    };

    const applyMediaPrefs = () => {
      video.volume = volumeRef.current;
      video.muted = mutedRef.current;
      video.playbackRate = playbackRateRef.current;
    };
    applyMediaPrefs();

    const isHls = source.format === "hls" || source.url.includes(".m3u8");
    const savedInitialStart = initialStartPosRef.current;
    initialStartPosRef.current = 0;
    const startPos =
      savedInitialStart > 0
        ? savedInitialStart
        : recoveryPositionRef.current !== null && recoveryPositionRef.current > 0
          ? recoveryPositionRef.current
          : 0;
    if (startPos > 0) {
      initialSeekResetRef.current = true;
      if (!isHls && recoveryPositionRef.current === null) {
        recoveryPositionRef.current = startPos;
      }
    }

    let seekStartedAt: number | null = null;
    let seekTargetSeconds = 0;
    let seekGeneration = 0;
    let seekAwaitingFrame = false;
    let sessionTrackMode: MediaTrackMode = "unknown";
    let pendingModeBoundary: {
      start: number;
      end: number;
      targetMode: "av" | "audio";
    } | null = null;
    let lastTrackSwitch: { mode: "av" | "audio"; time: number; at: number } | null = null;
    let isSwitchingTrackMode = false;
    let pendingResumeAfterSwitch = false;
    let switchTrackMode: ((targetMode: "av" | "audio", targetTime: number) => void) | null = null;

    let lastWatchSaveAt = 0;
    const persistWatchProgress = (force = false) => {
      const dur = video.duration;
      const pos = video.ended ? dur : video.currentTime;
      if (!Number.isFinite(dur) || dur <= 0 || !Number.isFinite(pos) || pos < 3) return;
      const nowMs = performance.now();
      if (!force && nowMs - lastWatchSaveAt < 15_000) return;
      lastWatchSaveAt = nowMs;
      saveWatchProgress(recordingId, pos, dur);
    };

    const readBufferedRanges = (): Array<{ start: number; end: number }> => {
      const out: Array<{ start: number; end: number }> = [];
      try {
        const buf = video.buffered;
        for (let i = 0; i < buf.length; i++) {
          out.push({ start: buf.start(i), end: buf.end(i) });
        }
      } catch {
        /* ignore while source is resetting */
      }
      return out;
    };

    const seekHintState = { lastBucket: -1, lastSentAt: 0 };
    let seekHintAbort: AbortController | null = null;
    const hoverHintState = { lastBucket: -1, lastSentAt: 0 };
    const aheadHintState = { lastBucket: -1, lastSentAt: 0 };
    const recordSeekHintError = (err: unknown) => {
      if (err instanceof ApiError && err.status === 429) {
        const until = computeSeekHintBackoffUntil(performance.now(), err.retryAfterSeconds);
        if (until > seekHintBackoffUntil) {
          seekHintBackoffUntil = until;
        }
      }
    };
    const dispatchAheadWarm = (frontierSec: number) => {
      if (!isHls || destroyed || !Number.isFinite(frontierSec) || frontierSec <= 0) return;
      const nowMs = performance.now();
      if (nowMs < seekHintBackoffUntil) return;
      if (
        Number.isFinite(video.duration) &&
        video.duration > 0 &&
        frontierSec >= video.duration - 2
      ) {
        return;
      }
      const ranges = readBufferedRanges();
      if (isTimeInBufferedRanges(ranges, frontierSec, 1.0)) return;
      const gate = shouldDispatchPlayheadAheadWarm(
        aheadHintState,
        frontierSec,
        video.duration,
        nowMs,
        { bucketSec: 20, minIntervalMs: 4_000, sameBucketCooldownMs: 30_000 },
      );
      if (gate.shouldSend) {
        if (aheadWarmTimer !== null) {
          window.clearTimeout(aheadWarmTimer);
          aheadWarmTimer = null;
        }
        pendingAheadFrontierSec = 0;
        aheadHintState.lastBucket = gate.bucket;
        aheadHintState.lastSentAt = nowMs;
        void api
          .post(
            `/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${frontierSec.toFixed(2)}&ahead=true`,
            undefined,
            { priority: "low" },
          )
          .catch(recordSeekHintError);
        return;
      }
      if (aheadHintState.lastBucket >= 0 && gate.bucket !== aheadHintState.lastBucket) {
        pendingAheadFrontierSec = Math.max(pendingAheadFrontierSec, frontierSec);
        if (aheadWarmTimer === null) {
          const delayMs = Math.max(250, 4_050 - (nowMs - aheadHintState.lastSentAt));
          aheadWarmTimer = window.setTimeout(() => {
            aheadWarmTimer = null;
            const target = pendingAheadFrontierSec;
            pendingAheadFrontierSec = 0;
            if (!destroyed && target > 0) {
              dispatchAheadWarm(target);
            }
          }, delayMs);
        }
      }
    };
    const dispatchSeekHint = (timeSec: number, hover = false, forceCommit = false) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
      const nowMs = performance.now();
      if (nowMs < seekHintBackoffUntil) return;
      if (isTimeInBufferedRanges(readBufferedRanges(), timeSec)) return;
      if (hover) {
        const gate = shouldDispatchHoverWarm(hoverHintState, timeSec, nowMs, {
          bucketSec: 15,
          minIntervalMs: forceCommit ? 0 : 1_800,
          sameBucketCooldownMs: 20_000,
        });
        if (!gate.shouldSend) return;
        hoverHintState.lastBucket = gate.bucket;
        hoverHintState.lastSentAt = nowMs;
        void api
          .post(
            `/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${timeSec.toFixed(2)}&hover=true`,
            undefined,
            { priority: "low" },
          )
          .catch(recordSeekHintError);
        return;
      }
      const gate = shouldDispatchSeekWarm(seekHintState, timeSec, nowMs);
      if (!gate.shouldSend && !(forceCommit && gate.deferMs > 0)) {
        if (gate.deferMs > 0) {
          pendingSeekHintSec = timeSec;
          if (seekCoalesceTimer === null) {
            seekCoalesceTimer = window.setTimeout(() => {
              seekCoalesceTimer = null;
              const deferredTarget = pendingSeekHintSec;
              pendingSeekHintSec = 0;
              if (!destroyed && deferredTarget > 0) {
                dispatchSeekHint(deferredTarget, false);
              }
            }, gate.deferMs);
          }
        }
        return;
      }
      if (seekCoalesceTimer !== null) {
        window.clearTimeout(seekCoalesceTimer);
        seekCoalesceTimer = null;
      }
      pendingSeekHintSec = 0;
      seekHintState.lastBucket = gate.bucket;
      seekHintState.lastSentAt = nowMs;
      if (seekHintAbort) {
        seekHintAbort.abort();
      }
      const controller = new AbortController();
      seekHintAbort = controller;
      void api
        .post(
          `/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${timeSec.toFixed(2)}`,
          undefined,
          { signal: controller.signal, priority: "low" },
        )
        .catch(recordSeekHintError);
    };

    cancelHoverSeekHintRef.current = () => {
      if (hoverHintTimer !== null) {
        window.clearTimeout(hoverHintTimer);
        hoverHintTimer = null;
      }
    };

    scheduleHoverSeekHintRef.current = (timeSec: number) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
      if (performance.now() < seekHintBackoffUntil) {
        cancelHoverSeekHintRef.current();
        return;
      }
      if (isTimeInBufferedRanges(readBufferedRanges(), timeSec)) {
        cancelHoverSeekHintRef.current();
        return;
      }
      cancelHoverSeekHintRef.current();
      const target = timeSec;
      hoverHintTimer = window.setTimeout(() => {
        hoverHintTimer = null;
        if (!destroyed && !isScrubbingRef.current) {
          dispatchSeekHint(target, true);
        }
      }, 180);
    };

    sendSeekHintRef.current = (timeSec: number, immediate = false, committed = false) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
      if (performance.now() < seekHintBackoffUntil) return;
      // Uncommitted timeline pointerdown / drag-scrubbing pre-warms ONLY the single
      // target segment (hover=true, window=0) so dragging across a long recording never
      // launches 4-segment (64 MB) bursts or imposes a 600ms cooldown on the final release.
      const isScrubPreview = isScrubbingRef.current && !committed;
      if (immediate) {
        if (seekHintTimer !== null) {
          window.clearTimeout(seekHintTimer);
          seekHintTimer = null;
        }
        if (throttleTimer !== null) {
          window.clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        dispatchSeekHint(timeSec, isScrubPreview, true);
        return;
      }
      // Trailing settle debounce while dragging or tapping keyboard arrows:
      // coalesce rapid jumps into one seek-hint at the final landing position.
      if (throttleTimer !== null) {
        window.clearTimeout(throttleTimer);
      }
      const target = timeSec;
      throttleTimer = window.setTimeout(() => {
        throttleTimer = null;
        if (!destroyed) dispatchSeekHint(target, isScrubbingRef.current && !committed, false);
      }, 220);
    };

    const seekToSecondsWithOpts = (rawTargetSec: number, debounceHint = false) => {
      if (destroyed) return;
      if (unbufferedSeekCommitTimer !== null) {
        window.clearTimeout(unbufferedSeekCommitTimer);
        unbufferedSeekCommitTimer = null;
      }
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const clamped = Math.max(0, Math.min(dur, rawTargetSec));
      qoeRef.current?.recordSeekStart(
        performance.now(),
        isTimeInBufferedRanges(readBufferedRanges(), clamped, 0.5),
      );
      const floorSec = Math.floor(clamped);
      currentTimeRef.current = floorSec;
      lastExplicitSeekTarget = clamped;
      lastExplicitSeekAt = performance.now();
      if (!debounceHint) {
        activeSeekTargetRef.current = null;
      }
      if (timeDisplayRef.current) {
        timeDisplayRef.current.textContent = formatPlayerTime(floorSec);
      }
      if (dur !== Infinity && dur > 0) {
        const pct = Math.min(100, (clamped / dur) * 100);
        playedRef.current = pct;
        setPlayedPct(pct);
      }
      if (isHls && hasTrackMapRef.current && sessionTrackMode !== "unknown") {
        const desiredMode = trackModeAtTime(audioRangesRef.current, clamped);
        if (desiredMode !== sessionTrackMode && switchTrackMode) {
          sendSeekHintRef.current(clamped, !debounceHint, !debounceHint);
          switchTrackMode(desiredMode, clamped);
          return;
        }
      }
      sendSeekHintRef.current(clamped, !debounceHint, !debounceHint);
      // StallFreeSeek coalescing: keep buffered jumps instantaneous (0ms), but coalesce
      // rapid back-to-back keyboard/double-tap unbuffered seeks (110ms) so intermediate
      // jumps never trigger aborted multi-MB cold origin downloads.
      if (debounceHint && !isTimeInBufferedRanges(readBufferedRanges(), clamped, 0.5)) {
        const commitTarget = clamped;
        unbufferedSeekCommitTimer = window.setTimeout(() => {
          unbufferedSeekCommitTimer = null;
          if (destroyed) return;
          lastExplicitSeekTarget = commitTarget;
          lastExplicitSeekAt = performance.now();
          video.currentTime = commitTarget;
        }, 110);
        return;
      }
      video.currentTime = clamped;
    };

    seekToSecondsRef.current = (rawTargetSec: number) => seekToSecondsWithOpts(rawTargetSec, false);
    seekByDebouncedRef.current = (rawTargetSec: number) =>
      seekToSecondsWithOpts(rawTargetSec, true);

    const onWaiting = () => {
      qoeRef.current?.recordWaiting(performance.now(), video.seeking);
      if (isSwitchingTrackMode) return;
      setIsBuffering(true);
      if (
        pendingModeBoundary &&
        fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, video.currentTime)
      ) {
        switchTrackMode?.(pendingModeBoundary.targetMode, video.currentTime);
      }
    };
    const onPlay = () => {
      hasStartedRef.current = true;
      setHasStarted(true);
      setIsEnded(false);
      setIsPlaying(true);
      resumeAfterRecoveryRef.current = true;
    };
    const onPlaying = () => {
      qoeRef.current?.recordPlaying(performance.now());
      setIsBuffering(false);
      setIsEnded(false);
      seekAwaitingFrame = false;
      pendingResumeAfterSwitch = false;
      setError(null);
      failedSegmentEndRef.current = null;
      setCanSkipFailedSegment(false);
      const startedAt = playRequestedAtRef.current ?? loadStartRef.current;
      if (!ttffDoneRef.current && startedAt) {
        ttffDoneRef.current = true;
        const elapsedMs = Math.round(performance.now() - startedAt);
        setTtffMs(elapsedMs);
        qoeRef.current?.recordFirstFrame(performance.now());
        window.setTimeout(() => flushQoe("startup", false), 2000);
      }
    };
    const onEnded = () => {
      if (qoeRef.current) qoeRef.current.ended = true;
      flushQoe("ended", false);
      persistWatchProgress(true);
      setIsEnded(true);
      setIsPlaying(false);
      setIsBuffering(false);
      resumeAfterRecoveryRef.current = false;
    };
    const onSeeked = () => {
      if (isSwitchingTrackMode) return;
      if (seekFrameFallbackTimer !== null) {
        window.clearTimeout(seekFrameFallbackTimer);
        seekFrameFallbackTimer = null;
      }
      if (seekStartedAt === null) {
        if (sessionTrackMode === "audio" || video.readyState >= 2 || video.paused) {
          seekAwaitingFrame = false;
          setIsBuffering(false);
        } else {
          // Guard against double-seeked race where a second seeked fires while
          // readyState < 2 after seekStartedAt was already cleared.
          seekFrameFallbackTimer = window.setTimeout(() => {
            seekFrameFallbackTimer = null;
            if (!destroyed && (video.readyState >= 2 || video.paused || !video.seeking)) {
              seekAwaitingFrame = false;
              setIsBuffering(false);
            }
          }, 300);
        }
        return;
      }

      qoeRef.current?.recordSeekFrame(performance.now());
      const startedAt = seekStartedAt;
      const targetSeconds = seekTargetSeconds;
      const generation = seekGeneration;
      seekStartedAt = null;
      let reported = false;
      const reportSeek = () => {
        if (reported || generation !== seekGeneration) return;
        reported = true;
        if (seekFrameFallbackTimer !== null) {
          window.clearTimeout(seekFrameFallbackTimer);
          seekFrameFallbackTimer = null;
        }
        seekAwaitingFrame = false;
        setIsBuffering(false);
        void targetSeconds;
        void startedAt;
      };
      if (
        !video.paused &&
        sessionTrackMode !== "audio" &&
        video.videoWidth > 0 &&
        typeof video.requestVideoFrameCallback === "function"
      ) {
        video.requestVideoFrameCallback(reportSeek);
        // Safety fallback: if the browser does not paint a new frame (duplicate frame or
        // stalled decoder), never leave seekAwaitingFrame/isBuffering stuck forever.
        seekFrameFallbackTimer = window.setTimeout(reportSeek, 250);
      } else {
        window.requestAnimationFrame(reportSeek);
      }
    };
    const onLoadedData = () => {
      if (isSwitchingTrackMode) return;
      if (video.readyState >= 2 && !video.seeking) {
        seekAwaitingFrame = false;
        setIsBuffering(false);
      }
    };
    const onCanPlay = () => {
      if (isSwitchingTrackMode) return;
      applyMediaPrefs();
      if (sessionTrackMode === "audio") {
        seekAwaitingFrame = false;
        setIsBuffering(false);
      } else if (!seekAwaitingFrame) {
        setIsBuffering(false);
      }
      if (pendingResumeAfterSwitch) {
        pendingResumeAfterSwitch = false;
        resumeAfterRecoveryRef.current = false;
        void video.play().catch((err: unknown) => {
          if (!isAbortPlayError(err)) {
            console.warn("Play failed after track mode switch:", err);
          }
        });
      }
    };
    const onPause = () => {
      qoeRef.current?.recordPause(performance.now());
      if (isSwitchingTrackMode || pendingResumeAfterSwitch) return;
      persistWatchProgress(true);
      updateBufferBar(true);
      resumeAfterRecoveryRef.current = false;
      setIsBuffering(false);
      setIsPlaying(false);
    };
    let lastBufferedKey = "";
    let lastBufferBarAt = 0;
    const updateBufferBar = (force = false) => {
      try {
        const isControlsShown =
          externalControlsShownRefHolder.current?.current ?? controlsShownRef.current;
        if (!force && !isControlsShown && !isScrubbingRef.current) return;
        const nowMs = performance.now();
        if (!force && nowMs - lastBufferBarAt < 250) return;
        lastBufferBarAt = nowMs;
        const dur = video.duration;
        if (!dur || !Number.isFinite(dur) || dur <= 0) return;
        const played = Math.min(100, (video.currentTime / dur) * 100);
        // While actively playing with controls visible, PlayerTimeline's 60 FPS rAF
        // owns the visual playhead transform; throttle React playedPct updates to 1%
        // steps so React only updates aria-valuenow instead of re-rendering every ~1s.
        const playedThreshold = !force && !video.paused && !isScrubbingRef.current ? 1.0 : 0.25;
        if (
          Math.abs(played - playedRef.current) >= playedThreshold ||
          played === 0 ||
          played === 100
        ) {
          playedRef.current = played;
          setPlayedPct(played);
        }
        const buf = video.buffered;
        if (buf.length > 0) {
          const now = video.currentTime;
          let end = -1;
          let maxEnd = 0;
          const nextRanges: Array<{ start: number; end: number }> = [];
          let keyParts = "";
          for (let i = 0; i < buf.length; i++) {
            try {
              const s = Math.max(0, Math.min(dur, buf.start(i)));
              const e = Math.max(s, Math.min(dur, buf.end(i)));
              maxEnd = Math.max(maxEnd, e);
              if (s <= now && now < e) end = e;
              if (e > s) {
                nextRanges.push({ start: s, end: e });
                keyParts += `${Math.round((s / dur) * 200)}-${Math.round((e / dur) * 200)},`;
              }
            } catch {
              /* range evicted mid-seek */
            }
          }
          if (keyParts !== lastBufferedKey) {
            lastBufferedKey = keyParts;
            setBufferedRanges(nextRanges);
          }
          const buffered = Math.min(100, ((end >= 0 ? end : maxEnd) / dur) * 100);
          if (Math.abs(buffered - bufferedRef.current) >= 0.5) {
            bufferedRef.current = buffered;
            setBufferedPct(buffered);
          }
        }
      } catch {
        /* metadata unavailable */
      }
    };
    const onProgress = () => updateBufferBar(false);
    const onTimeUpdate = () => {
      updateBufferBar(false);
      persistWatchProgress(false);
      if (
        !video.paused &&
        !video.ended &&
        !video.seeking &&
        !isScrubbingRef.current &&
        Number.isFinite(video.currentTime)
      ) {
        const now = video.currentTime;
        if (Math.abs(now - lastPlayingTime) >= 0.08) {
          lastPlayingTime = now;
          seekAwaitingFrame = false;
          setIsBuffering(false);
          if (seekLoopState.anchorSec >= 0 && Math.abs(now - seekLoopState.anchorSec) >= 1.5) {
            resetSeekLoopState(seekLoopState);
          }
          onHealthyPlaybackProgress?.(now);
        }
        if (isHls) {
          const ranges = readBufferedRanges();
          for (const r of ranges) {
            if (r.start - 0.5 <= now && now <= r.end + 0.5) {
              if (r.end - now < 35) {
                dispatchAheadWarm(r.end + 1.0);
              }
              break;
            }
          }
        }
      }
      if (
        !isSwitchingTrackMode &&
        pendingModeBoundary &&
        fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, video.currentTime)
      ) {
        switchTrackMode?.(pendingModeBoundary.targetMode, video.currentTime);
      }
    };
    const onTimeDisplay = () => {
      if (isScrubbingRef.current) return;
      const next = Math.floor(video.currentTime);
      if (next === currentTimeRef.current) return;
      currentTimeRef.current = next;
      if (timeDisplayRef.current) timeDisplayRef.current.textContent = formatPlayerTime(next);
    };
    const onDurationChange = () => {
      if (!Number.isFinite(video.duration)) return;
      setDuration(video.duration);
      onDurationResolvedRef.current?.(video.duration);
      const recoveryPosition = recoveryPositionRef.current;
      if (recoveryPosition === null) {
        if (!initialSeekResetRef.current) {
          initialSeekResetRef.current = true;
          if (video.paused && video.currentTime > 1) video.currentTime = 0;
        }
        return;
      }
      recoveryPositionRef.current = null;
      const clamped = Math.max(0, Math.min(recoveryPosition, Math.max(0, video.duration - 0.05)));
      if (Math.abs(video.currentTime - clamped) > 0.5) {
        video.currentTime = clamped;
      }
      if (resumeAfterRecoveryRef.current) {
        resumeAfterRecoveryRef.current = false;
        pendingResumeAfterSwitch = false;
        window.setTimeout(() => {
          if (!destroyed) {
            void video.play().catch((err: unknown) => {
              if (!isAbortPlayError(err)) {
                console.warn("Play failed after stream recovery:", err);
              }
            });
          }
        }, 0);
      }
    };

    const onSeeking = () => {
      if (isSwitchingTrackMode) return;
      setIsEnded(false);
      const nowMs = performance.now();
      const target = video.currentTime;
      const isRecentExplicit =
        nowMs - lastExplicitSeekAt < 450 && Math.abs(target - lastExplicitSeekTarget) <= 1.5;
      // Ignore silent initial resume/startPosition seeks before the user starts
      // playback so the loading spinner never covers the initial Play button.
      if (!hasStartedRef.current && video.paused && !isRecentExplicit && !isScrubbingRef.current) {
        return;
      }
      if (isRecentExplicit || isScrubbingRef.current) {
        resetSeekLoopState(seekLoopState);
      } else if (isHls && !video.paused && !video.ended) {
        const isOwnLoopEscape =
          nowMs - lastLoopEscapeAt < 400 && Math.abs(target - lastLoopEscapeTarget) <= 0.5;
        if (!isOwnLoopEscape && handleSeekLoopEscape?.(target, nowMs)) {
          return;
        }
      }
      const isInternalTinyNudge =
        nowMs < internalNudgeUntil ||
        (!isRecentExplicit &&
          !isScrubbingRef.current &&
          Math.abs(target - lastPlayingTime) < 1.5 &&
          video.readyState >= 2);
      if (isInternalTinyNudge) {
        return;
      }
      setIsBuffering(true);
      seekGeneration += 1;
      seekAwaitingFrame = true;
      seekStartedAt = nowMs;
      seekTargetSeconds = target;
      if (
        pendingModeBoundary &&
        !fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, target)
      ) {
        pendingModeBoundary = null;
      }
      // Avoid duplicate seek-hint when seekToSecondsWithOpts already queued/sent it.
      if (isHls && target > 0 && !isRecentExplicit) {
        if (seekHintTimer) window.clearTimeout(seekHintTimer);
        seekHintTimer = window.setTimeout(() => {
          seekHintTimer = null;
          dispatchSeekHint(target);
        }, 140);
      }
    };

    const onEnterPip = () => setIsPip(true);
    const onLeavePip = () => setIsPip(false);
    const onPageHide = () => {
      flushQoe("pagehide", true);
      persistWatchProgress(true);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushQoe("hidden", false);
        persistWatchProgress(true);
      }
    };
    const qoeInterval = window.setInterval(() => flushQoe("interval", false), 60_000);

    video.addEventListener("waiting", onWaiting);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("ended", onEnded);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("loadeddata", onLoadedData);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("progress", onProgress);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("timeupdate", onTimeDisplay);
    video.addEventListener("loadedmetadata", onDurationChange);
    video.addEventListener("durationchange", onDurationChange);
    video.addEventListener("enterpictureinpicture", onEnterPip);
    video.addEventListener("leavepictureinpicture", onLeavePip);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);

    if (!isHls) {
      if (qoeRef.current) qoeRef.current.engine = "mp4";
      qoeRef.current?.recordAttempt();
      video.src = source.url;
    } else {
      void (async () => {
        try {
          const mod = await getHlsModule();
          const Hls = mod.default;
          if (destroyed) return;
          if (!Hls.isSupported()) {
            if (
              video.canPlayType("application/vnd.apple.mpegurl") ||
              video.canPlayType("application/x-mpegURL")
            ) {
              if (startPos > 0 && recoveryPositionRef.current === null) {
                recoveryPositionRef.current = startPos;
              }
              if (qoeRef.current) qoeRef.current.engine = "native";
              qoeRef.current?.recordAttempt();
              video.src = source.url;
              return;
            }
            setError(
              isAdminRef.current
                ? "This browser does not support HLS playback."
                : translate("player.errUnsupported"),
            );
            return;
          }
          let fragLoadingSince = 0;
          let fragLoadingStart: number | null = null;
          let fragLoadingEnd: number | null = null;
          let mediaErrorSkipCount = 0;
          const clearFragLoadingState = () => {
            fragLoadingSince = 0;
            fragLoadingStart = null;
            fragLoadingEnd = null;
          };
          const softRemountHls = (nextTarget: number, resume: boolean) => {
            const prev = hls;
            hls = null;
            teardownHlsInstance(prev);
            pendingResumeAfterSwitch = resume;
            recoveryPositionRef.current = nextTarget;
            resumeAfterRecoveryRef.current = resume;
            video.pause();
            video.removeAttribute("src");
            video.load();
            applyMediaPrefs();
            if (!destroyed) {
              mountHls(nextTarget, resume);
              dispatchSeekHint(nextTarget, false, true);
            }
          };
          const mountHls = (mountStartPos: number, resumeAfterMount: boolean) => {
            if (qoeRef.current) qoeRef.current.engine = "hlsjs";
            qoeRef.current?.recordAttempt();
            clearFragLoadingState();
            pendingResumeAfterSwitch = resumeAfterMount;
            // A-P7: manifest/level/init-segment and the FIRST fragment gate
            // first frame, so they fetch at high priority; later fragments
            // keep the browser default so they cannot starve seek targets
            // or UI requests. Browsers without fetch priority ignore it.
            let firstFragRequested = false;
            const instance = new Hls({
              fetchSetup: (context, initParams) => {
                // hls.js 1.6: only playlist contexts carry `type`
                // ("manifest" | "level"); fragment contexts carry `frag`
                // (sn === "initSegment" for the init segment).
                const ctx = context as {
                  type?: string;
                  frag?: { sn?: number | string };
                };
                const isInitSegment = ctx.frag?.sn === "initSegment";
                const isFragment = ctx.frag !== undefined && !isInitSegment;
                const gatesFirstFrame =
                  ctx.type === "manifest" ||
                  ctx.type === "level" ||
                  isInitSegment ||
                  (isFragment && !firstFragRequested);
                if (isFragment) firstFragRequested = true;
                if (gatesFirstFrame) {
                  (initParams as RequestInit & { priority?: string }).priority = "high";
                }
                return new Request(context.url, initParams);
              },
              manifestLoadPolicy: {
                default: {
                  maxTimeToFirstByteMs: 10_000,
                  maxLoadTimeMs: 30_000,
                  timeoutRetry: { maxNumRetry: 2, retryDelayMs: 300, maxRetryDelayMs: 1_000 },
                  errorRetry: { maxNumRetry: 4, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
                },
              },
              playlistLoadPolicy: {
                default: {
                  maxTimeToFirstByteMs: 10_000,
                  maxLoadTimeMs: 30_000,
                  timeoutRetry: { maxNumRetry: 2, retryDelayMs: 300, maxRetryDelayMs: 1_000 },
                  errorRetry: { maxNumRetry: 4, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
                },
              },
              fragLoadPolicy: {
                default: {
                  // Match backend origin download timeout (25s) so a cold segment
                  // finishes on the first request instead of aborting and restarting.
                  maxTimeToFirstByteMs: 25_000,
                  maxLoadTimeMs: 60_000,
                  timeoutRetry: { maxNumRetry: 2, retryDelayMs: 400, maxRetryDelayMs: 1_500 },
                  errorRetry: { maxNumRetry: 3, retryDelayMs: 400, maxRetryDelayMs: 2_000 },
                },
              },
              enableWorker: true,
              workerPath: import.meta.env.BASE_URL + "hls.worker.js",
              lowLatencyMode: false,
              progressive: true,
              // Buffer sizing follows the measured fragment duration (backend
              // default 8s; older recordings vary) -- see computeBufferConfig.
              // Starts at the 8s profile and is refined on LEVEL_LOADED once the
              // real EXTINF distribution is known.
              ...computeBufferConfig(
                qoeRef.current?.fragDurationMedianSec ?? 8,
                qoeRef.current?.levelBitrateBps || 6_000_000,
              ),
              highBufferWatchdogPeriod: 2,
              maxStarvationDelay: 2,
              maxLoadingDelay: 2,
              startFragPrefetch: true,
              testBandwidth: false,
              capLevelToPlayerSize: true,
              startLevel: -1,
              startPosition: mountStartPos > 0 ? mountStartPos : -1,
              // Start ABR from a weak-network-friendly estimate; EWMA
              // adapts up within a few fragments on fast links.
              abrEwmaDefaultEstimate: 2_500_000,
              maxBufferHole: 0.8,
              maxFragLookUpTolerance: 0.25,
              nudgeOffset: 0.2,
              nudgeMaxRetry: 8,
            });
            hls = instance;
            hlsRef.current = instance;

            let netErrors = 0;
            type HlsErrorPayload = {
              fatal?: boolean;
              type?: string;
              details?: string;
              response?: { code?: number };
              frag?: {
                sn?: number | string;
                start?: number;
                end?: number;
                duration?: number;
                elementaryStreams?: ElementaryStreamsLike;
              };
            };
            let mediaErrors = 0;
            let lastMediaErrorFragSn: number | null = null;
            let sameFragMediaErrorCount = 0;
            let lastMediaErrorPos = -1;
            onHealthyPlaybackProgress = (currentSec: number) => {
              if (
                mediaErrors > 0 &&
                lastMediaErrorPos >= 0 &&
                Math.abs(currentSec - lastMediaErrorPos) >= 1.5
              ) {
                mediaErrors = 0;
                lastMediaErrorFragSn = null;
                sameFragMediaErrorCount = 0;
                lastMediaErrorPos = -1;
              }
            };
            const failPlayback = (message: string, skipTo?: number) => {
              isSwitchingTrackMode = false;
              pendingResumeAfterSwitch = false;
              retryPositionRef.current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
              failedSegmentEndRef.current = skipTo ?? null;
              setCanSkipFailedSegment(skipTo !== undefined);
              setIsBuffering(false);
              setIsPlaying(false);
              setError(message);
              teardownHlsInstance(instance);
            };

            instance.on(
              Hls.Events.MANIFEST_PARSED,
              (
                _evt: unknown,
                data?: { levels?: Array<{ bitrate?: number; width?: number; height?: number }> },
              ) => {
                if (instance !== hls) return;
                qoeRef.current?.recordReady(performance.now());
                const levels = (data?.levels ?? instance.levels ?? []).map(
                  (l: { bitrate?: number; width?: number; height?: number }) => ({
                    bitrate: l.bitrate ?? 0,
                    width: l.width ?? 0,
                    height: l.height ?? 0,
                  }),
                );
                setQualityLevels(levels);
                if (qoeRef.current) {
                  qoeRef.current.levelsCount = levels.length;
                  const cur = levels[instance.currentLevel] ?? levels[0];
                  if (cur) {
                    qoeRef.current.levelBitrateBps = cur.bitrate ?? 0;
                    qoeRef.current.levelWidth = cur.width ?? 0;
                    qoeRef.current.levelHeight = cur.height ?? 0;
                  }
                }
                if (levels.length > 1) {
                  // Restore saved preference: auto | low | source.
                  let pref = "auto";
                  try {
                    pref = window.localStorage.getItem("sk-quality-pref") ?? "auto";
                  } catch {
                    /* private mode */
                  }
                  if (pref === "low" || pref === "source") {
                    const sorted = levels
                      .map((l, i) => ({ ...l, i }))
                      .sort((a, b) => a.bitrate - b.bitrate);
                    const idx = pref === "low" ? sorted[0]!.i : sorted[sorted.length - 1]!.i;
                    instance.nextLevel = idx;
                    setQualityChoice(idx);
                  }
                }
                isSwitchingTrackMode = false;
                applyMediaPrefs();
                // Wake backend on every HLS mount (even when GET /playback hit client
                // query cache) so stale tasks from previously viewed videos cancel at once
                // and the opening runway stays warm on the VPS cache.
                if (mountStartPos <= 0) {
                  dispatchAheadWarm(0.5);
                }
              },
            );
            instance.on(
              Hls.Events.LEVEL_LOADED,
              (
                _evt: unknown,
                data: {
                  details?: { fragments?: FragmentMetaLike[] };
                  networkDetails?: { responseText?: string } | null;
                },
              ) => {
                if (instance !== hls) return;
                const fragments = data?.details?.fragments;
                const rawText =
                  typeof data?.networkDetails?.responseText === "string"
                    ? data.networkDetails.responseText
                    : "";
                // QoE: real EXTINF distribution for this recording (settles the
                // 8s-settings vs 20s-comment question per recording) + refine
                // buffer sizing from the measured fragment duration.
                if (fragments && fragments.length > 0) {
                  const durations = fragments.map((f) => f.duration ?? 0).filter((d) => d > 0);
                  const target = (data?.details as { targetduration?: number } | undefined)
                    ?.targetduration;
                  qoeRef.current?.recordLevelLoaded(durations, target ?? null);
                  const median = qoeRef.current?.fragDurationMedianSec;
                  if (median) {
                    Object.assign(
                      instance.config,
                      computeBufferConfig(median, qoeRef.current?.levelBitrateBps || 6_000_000),
                    );
                  }
                }
                const ranges = extractAudioOnlyRanges(fragments);
                const hasMap = ranges.length > 0 || rawText.includes("#EXT-X-SK-TRACK-MAP:1");
                audioRangesRef.current = ranges;
                hasTrackMapRef.current = hasMap;
                setAudioOnlyRanges(ranges);
                if (
                  mountStartPos > 0 &&
                  ranges.length > 0 &&
                  trackModeAtTime(ranges, mountStartPos) === "audio"
                ) {
                  setIsAudioOnly(true);
                }
              },
            );
            instance.on(Hls.Events.BUFFER_CODECS, (_evt: unknown, data: BufferCodecsLike) => {
              if (instance !== hls) return;
              const detected = detectCodecTrackMode(data);
              if (detected !== "unknown") {
                if (sessionTrackMode === "unknown") {
                  sessionTrackMode = detected;
                  setIsAudioOnly(detected === "audio");
                  isSwitchingTrackMode = false;
                } else if (detected !== sessionTrackMode) {
                  isSwitchingTrackMode = false;
                  if (video.seeking || seekAwaitingFrame || video.readyState < 2) {
                    switchTrackMode?.(detected, video.currentTime);
                  }
                  return;
                }
              }
              isSwitchingTrackMode = false;
            });
            instance.on(
              Hls.Events.FRAG_PARSED,
              (
                _evt: unknown,
                data: {
                  frag?: {
                    start?: number;
                    end?: number;
                    duration?: number;
                    elementaryStreams?: ElementaryStreamsLike;
                  };
                },
              ) => {
                const frag = data?.frag;
                if (!frag || instance !== hls) return;
                const fragMode = detectFragTrackMode(frag.elementaryStreams);
                if (
                  fragMode === "unknown" ||
                  sessionTrackMode === "unknown" ||
                  fragMode === sessionTrackMode
                ) {
                  return;
                }
                const start = Number.isFinite(frag.start) ? frag.start! : 0;
                const end = Number.isFinite(frag.end)
                  ? frag.end!
                  : start + (Number.isFinite(frag.duration) ? frag.duration! : 0);
                if (fragCoversTime(start, end, video.currentTime)) {
                  switchTrackMode?.(fragMode, video.currentTime);
                } else {
                  pendingModeBoundary = { start, end, targetMode: fragMode };
                }
              },
            );
            instance.on(
              Hls.Events.FRAG_LOADING,
              (
                _evt: unknown,
                data: { frag?: { start?: number; end?: number; duration?: number } },
              ) => {
                if (instance !== hls) return;
                fragLoadingSince = performance.now();
                const frag = data?.frag;
                if (frag && Number.isFinite(frag.start)) {
                  fragLoadingStart = frag.start!;
                  fragLoadingEnd = Number.isFinite(frag.end)
                    ? frag.end!
                    : frag.start! + (Number.isFinite(frag.duration) ? frag.duration! : 20);
                } else {
                  fragLoadingStart = null;
                  fragLoadingEnd = null;
                }
              },
            );
            instance.on(Hls.Events.FRAG_LOAD_EMERGENCY_ABORTED, () => {
              if (instance !== hls) return;
              clearFragLoadingState();
            });
            instance.on(
              Hls.Events.BUFFER_APPENDED,
              (_evt: unknown, data?: { frag?: { sn?: number | string } }) => {
                if (instance !== hls) return;
                clearFragLoadingState();
                const sn = typeof data?.frag?.sn === "number" ? data.frag.sn : null;
                if (
                  mediaErrors > 0 &&
                  sn !== null &&
                  (lastMediaErrorFragSn === null || sn > lastMediaErrorFragSn)
                ) {
                  mediaErrors = 0;
                  lastMediaErrorFragSn = null;
                  sameFragMediaErrorCount = 0;
                  lastMediaErrorPos = -1;
                }
              },
            );
            instance.on(
              Hls.Events.FRAG_LOADED,
              (
                _evt: unknown,
                data: {
                  frag?: { start?: number; end?: number; duration?: number };
                  fragStats?: { total?: number; loaded?: number };
                },
              ) => {
                clearFragLoadingState();
                netErrors = 0;
                qoeRef.current?.recordFragLoaded(
                  data?.fragStats?.total ?? data?.fragStats?.loaded ?? 0,
                );
                if (qoeRef.current && instance.bandwidthEstimate) {
                  qoeRef.current.bwEstimateBps = instance.bandwidthEstimate;
                }
                if (instance !== hls) return;
                // Bridge the R2 / CF Edge / Pingora cache-hit prefetch blindspot:
                // whenever fragments finish loading near the forward buffer edge,
                // ask the origin to non-destructively warm the next 30-40s window.
                const frag = data?.frag;
                const fragEnd =
                  frag && Number.isFinite(frag.end)
                    ? frag.end!
                    : frag && Number.isFinite(frag.start) && Number.isFinite(frag.duration)
                      ? frag.start! + frag.duration!
                      : 0;
                if (fragEnd > 0) {
                  dispatchAheadWarm(fragEnd + 1.0);
                }
              },
            );
            instance.on(Hls.Events.LEVEL_SWITCHED, (_evt: unknown, data?: { level?: number }) => {
              if (instance !== hls) return;
              qoeRef.current?.recordLevelSwitch();
              const lvl = instance.levels?.[data?.level ?? instance.currentLevel];
              if (qoeRef.current && lvl) {
                qoeRef.current.levelBitrateBps = lvl.bitrate ?? 0;
                qoeRef.current.levelWidth = lvl.width ?? 0;
                qoeRef.current.levelHeight = lvl.height ?? 0;
              }
            });
            instance.on(Hls.Events.ERROR, (_evt: unknown, data: HlsErrorPayload) => {
              qoeRef.current?.recordError(
                data?.fatal
                  ? "fatal"
                  : data?.type === Hls.ErrorTypes.MEDIA_ERROR
                    ? "media"
                    : "network",
              );
              if (instance !== hls) return;
              clearFragLoadingState();
              if (data.type === Hls.ErrorTypes.MEDIA_ERROR && data.frag) {
                const fragMode = detectFragTrackMode(data.frag.elementaryStreams);
                if (
                  fragMode !== "unknown" &&
                  sessionTrackMode !== "unknown" &&
                  fragMode !== sessionTrackMode
                ) {
                  switchTrackMode?.(fragMode, video.currentTime);
                  return;
                }
              }
              if (
                !data?.fatal &&
                (data?.details === Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE ||
                  data?.details === Hls.ErrorDetails.BUFFER_NUDGE_ON_STALL) &&
                !isSwitchingTrackMode
              ) {
                const nowMs = performance.now();
                internalNudgeUntil = Math.max(internalNudgeUntil, nowMs + 800);
                if (!video.paused && !video.ended && Number.isFinite(video.currentTime)) {
                  handleSeekLoopEscape?.(video.currentTime, nowMs);
                }
                return;
              }
              if (
                !data?.fatal &&
                data?.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR &&
                !video.paused &&
                !video.ended &&
                !isSwitchingTrackMode
              ) {
                const jumpTarget = findBufferedGapJumpTarget(
                  readBufferedRanges(),
                  video.currentTime,
                  { maxGapSec: 2.5 },
                );
                if (jumpTarget !== null && Number.isFinite(jumpTarget)) {
                  try {
                    internalNudgeUntil = performance.now() + 800;
                    video.currentTime = jumpTarget;
                  } catch {
                    /* ignore seek race during buffer update */
                  }
                }
              }
              if (!data?.fatal) return;
              console.error("[HLS Error]", data);
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                netErrors++;
                const status = data.response?.code;
                if (status === 403) {
                  const nowMs = performance.now();
                  if (nowMs - lastAuto403RefreshAtRef.current > 30_000) {
                    lastAuto403RefreshAtRef.current = nowMs;
                    const resumePos = Number.isFinite(video.currentTime)
                      ? video.currentTime
                      : currentTimeRef.current;
                    const shouldResume = !video.paused || resumeAfterRecoveryRef.current;
                    console.info("[streamkeeper.playback] auto-refresh-signed-url", {
                      recordingId,
                      positionSeconds: Number(resumePos.toFixed(2)),
                    });
                    resumeAfterRecoveryRef.current = shouldResume;
                    recoveryPositionRef.current = resumePos;
                    teardownHlsInstance(instance);
                    const refreshUrl =
                      resumePos > 0
                        ? `/api/v1/recordings/${recordingId}/playback?start_seconds=${resumePos.toFixed(2)}`
                        : `/api/v1/recordings/${recordingId}/playback`;
                    void api
                      .get<PlaybackSource>(refreshUrl)
                      .then((res) => {
                        if (destroyed || !mountedRef.current || !res.data?.url) return;
                        const nextSource = {
                          url: apiUrl(res.data.url),
                          format: res.data.format ?? "hls",
                        };
                        resolvedSourceRef.current = nextSource;
                        setSource(nextSource);
                      })
                      .catch(() => {
                        if (destroyed || !mountedRef.current) return;
                        failPlayback(
                          isAdminRef.current
                            ? `Failed to load video (403, ${data.details ?? "network error"}). Playback link expired or segment is no longer available. Click Retry to resume from the current position.`
                            : translate("player.errLinkExpired"),
                        );
                      });
                    return;
                  }
                }
                if (status === 403 || status === 404 || netErrors > 2) {
                  resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                  const reason =
                    status !== 403 && status !== 404
                      ? "Media server encountered a temporary error."
                      : "Playback link expired or segment is no longer available.";
                  failPlayback(
                    isAdminRef.current
                      ? `Failed to load video (${status || "Network"}, ${data.details ?? "network error"}). ${reason} Click Retry to resume from the current position.`
                      : translate("player.errLoadFailed"),
                    data.frag &&
                      Number.isFinite(data.frag.start) &&
                      Number.isFinite(data.frag.duration)
                      ? data.frag.start! + data.frag.duration! + 0.05
                      : undefined,
                  );
                  return;
                }
                if (fatalRetryTimer) window.clearTimeout(fatalRetryTimer);
                const retryAt = video.currentTime;
                fatalRetryTimer = window.setTimeout(
                  () => {
                    fatalRetryTimer = null;
                    if (!destroyed && hls === instance) instance.startLoad(retryAt);
                  },
                  Math.min(2000, 500 * 2 ** (netErrors - 1)),
                );
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                mediaErrors++;
                const fragSn = typeof data.frag?.sn === "number" ? data.frag.sn : null;
                if (fragSn !== null && fragSn === lastMediaErrorFragSn) {
                  sameFragMediaErrorCount++;
                } else {
                  lastMediaErrorFragSn = fragSn;
                  sameFragMediaErrorCount = 1;
                }
                lastMediaErrorPos = Number.isFinite(video.currentTime) ? video.currentTime : 0;
                const fragEnd =
                  data.frag && Number.isFinite(data.frag.end)
                    ? data.frag.end!
                    : data.frag &&
                        Number.isFinite(data.frag.start) &&
                        Number.isFinite(data.frag.duration)
                      ? data.frag.start! + data.frag.duration!
                      : null;
                const dur =
                  Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
                const skipTo =
                  fragEnd !== null && fragEnd + 0.15 < dur - 0.1 ? fragEnd + 0.15 : undefined;

                if (sameFragMediaErrorCount === 1 && mediaErrors <= 2) {
                  instance.recoverMediaError();
                } else if (
                  skipTo !== undefined &&
                  mediaErrorSkipCount < 4 &&
                  skipTo > lastMediaErrorPos + 0.2
                ) {
                  mediaErrorSkipCount += 1;
                  console.warn("[streamkeeper.playback] media-error-skip-fragment", {
                    recordingId,
                    details: data.details,
                    fragSn,
                    skipToSeconds: Number(skipTo.toFixed(2)),
                  });
                  resetSeekLoopState(seekLoopState);
                  softRemountHls(skipTo, !video.paused || resumeAfterRecoveryRef.current);
                } else if (mediaErrors <= 2) {
                  instance.recoverMediaError();
                } else {
                  resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                  failPlayback(
                    isAdminRef.current
                      ? `Video decoding error (${data.details ?? "media error"}): recovery failed after ${mediaErrors} attempts. Click Retry to resume from the current position.`
                      : translate("player.errMediaPlayback"),
                    skipTo,
                  );
                }
              } else {
                resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                failPlayback(
                  isAdminRef.current
                    ? `HLS playback error: ${data.details ?? "unknown"}. Click Retry to resume from the current position.`
                    : translate("player.errGeneric"),
                );
              }
            });
            instance.loadSource(source.url);
            instance.attachMedia(video);
          };

          switchTrackMode = (targetMode: "av" | "audio", rawTargetTime: number) => {
            const targetTime = Math.max(0, Number.isFinite(rawTargetTime) ? rawTargetTime : 0);
            const nowMs = performance.now();
            if (
              !shouldSwitchTrackMode(sessionTrackMode, targetMode, {
                targetTime,
                nowMs,
                lastSwitch: lastTrackSwitch,
              })
            ) {
              return;
            }
            lastTrackSwitch = { mode: targetMode, time: targetTime, at: nowMs };
            pendingModeBoundary = null;
            if (fatalRetryTimer) {
              window.clearTimeout(fatalRetryTimer);
              fatalRetryTimer = null;
            }
            const shouldResume = !video.paused || resumeAfterRecoveryRef.current;
            isSwitchingTrackMode = true;
            pendingResumeAfterSwitch = shouldResume;
            sessionTrackMode = "unknown";
            setIsAudioOnly(targetMode === "audio");
            setIsBuffering(true);
            initialSeekResetRef.current = true;
            recoveryPositionRef.current = targetTime;
            resumeAfterRecoveryRef.current = shouldResume;
            seekStartedAt = nowMs;
            seekTargetSeconds = targetTime;
            seekAwaitingFrame = true;
            seekGeneration += 1;
            if (timeDisplayRef.current) {
              timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(targetTime));
            }

            console.info("[streamkeeper.playback] track-mode-switch", {
              recordingId,
              targetMode,
              targetSeconds: Number(targetTime.toFixed(2)),
            });

            const prev = hls;
            hls = null;
            teardownHlsInstance(prev);
            video.pause();
            video.removeAttribute("src");
            video.load();
            applyMediaPrefs();
            if (!destroyed) {
              mountHls(targetTime, shouldResume);
            }
          };

          mountHls(startPos, false);
          if (startPos > 0) {
            dispatchSeekHint(startPos, false);
          }

          let stallSince = 0;
          let stallLoadingGraceSince = 0;
          let healthySince = 0;
          let pausedSeekStallSince = 0;
          let lastWatchdogTime = -1;
          let stallRecoveryStage = 0;
          let lastRecoveryAt = 0;
          let softRemountCount = 0;
          let lastSoftRemountTime = -1;

          handleSeekLoopEscape = (targetSec: number, nowMs: number): boolean => {
            const loop = recordSeekLoopEvent(seekLoopState, targetSec, nowMs);
            if (!loop.triggered) return false;
            const dur =
              Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
            if (targetSec >= dur - 0.25) return false;
            const ranges = readBufferedRanges();
            const gapJump = findBufferedGapJumpTarget(ranges, targetSec, {
              minGapSec: 0.05,
              maxGapSec: 25.0,
            });
            const rawEscape =
              loop.escapeLevel === 1
                ? (gapJump ?? targetSec + 1.0)
                : Math.max(gapJump ?? targetSec + 5.0, targetSec + 5.0);
            const escapeTarget = Math.min(dur - 0.1, rawEscape);
            if (!Number.isFinite(escapeTarget) || escapeTarget <= targetSec + 0.05) {
              return false;
            }
            console.warn("[streamkeeper.playback] seek-loop-escape", {
              recordingId,
              fromSeconds: Number(targetSec.toFixed(2)),
              toSeconds: Number(escapeTarget.toFixed(2)),
              level: loop.escapeLevel,
              count: loop.count,
            });
            lastLoopEscapeTarget = escapeTarget;
            lastLoopEscapeAt = nowMs;
            internalNudgeUntil = nowMs + 1_000;
            if (loop.escapeLevel >= 3 && softRemountCount < 3) {
              softRemountCount += 1;
              lastSoftRemountTime = targetSec;
              stallSince = 0;
              stallRecoveryStage = 0;
              softRemountHls(escapeTarget, !video.paused || resumeAfterRecoveryRef.current);
              return true;
            }
            try {
              video.currentTime = escapeTarget;
              if (loop.escapeLevel >= 2) {
                dispatchSeekHint(escapeTarget, false, true);
                hls?.startLoad(escapeTarget);
              }
            } catch {
              /* ignore seek race during buffer update */
            }
            return true;
          };

          watchdogTimer = window.setInterval(() => {
            if (destroyed || isSwitchingTrackMode || video.ended || isScrubbingRef.current) {
              stallSince = 0;
              stallLoadingGraceSince = 0;
              healthySince = 0;
              pausedSeekStallSince = 0;
              stallRecoveryStage = 0;
              lastWatchdogTime = Number.isFinite(video.currentTime) ? video.currentTime : -1;
              return;
            }
            const now = performance.now();
            const ct = Number.isFinite(video.currentTime) ? video.currentTime : 0;
            if (video.paused) {
              stallSince = 0;
              stallLoadingGraceSince = 0;
              healthySince = 0;
              stallRecoveryStage = 0;
              lastWatchdogTime = ct;
              // Never leave a paused explicit seek stuck in infinite spinning loading.
              if (video.seeking || seekAwaitingFrame) {
                if (video.readyState >= 2 && !video.seeking) {
                  seekAwaitingFrame = false;
                  setIsBuffering(false);
                  pausedSeekStallSince = 0;
                  return;
                }
                if (!pausedSeekStallSince) pausedSeekStallSince = now;
                if (now - pausedSeekStallSince >= 4_000) {
                  const ranges = readBufferedRanges();
                  const aheadSec = bufferedAheadSeconds(ranges, ct);
                  const loadingNearPlayhead =
                    fragLoadingSince > 0 &&
                    now - fragLoadingSince < 26_000 &&
                    (fragLoadingStart === null ||
                      fragCoversTime(
                        fragLoadingStart,
                        fragLoadingEnd ?? fragLoadingStart + 25,
                        ct,
                        4.0,
                      ));
                  if (aheadSec >= 0.5 || video.readyState >= 2) {
                    seekAwaitingFrame = false;
                    setIsBuffering(false);
                    pausedSeekStallSince = 0;
                  } else if (!loadingNearPlayhead) {
                    dispatchSeekHint(ct, false);
                    try {
                      hls?.startLoad(ct);
                    } catch {
                      /* ignore if destroyed */
                    }
                    pausedSeekStallSince = now;
                  }
                }
              } else {
                pausedSeekStallSince = 0;
              }
              return;
            }
            pausedSeekStallSince = 0;
            // Track actual playhead advancement rather than video.readyState >= 2:
            // Chromium often freezes mid-video with readyState === HAVE_CURRENT_DATA (2)
            // at PTS/DTS gaps on >1h recordings while spinning the loading overlay forever.
            if (lastWatchdogTime >= 0 && Math.abs(ct - lastWatchdogTime) >= 0.05) {
              lastWatchdogTime = ct;
              stallSince = 0;
              stallLoadingGraceSince = 0;
              stallRecoveryStage = 0;
              if (softRemountCount > 0 || mediaErrorSkipCount > 0) {
                if (!healthySince) {
                  healthySince = now;
                } else if (now - healthySince >= 15_000) {
                  softRemountCount = 0;
                  mediaErrorSkipCount = 0;
                  lastSoftRemountTime = -1;
                  healthySince = 0;
                }
              }
              return;
            }
            healthySince = 0;
            lastWatchdogTime = ct;

            if (
              pendingModeBoundary &&
              fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, ct)
            ) {
              stallSince = 0;
              stallRecoveryStage = 0;
              switchTrackMode?.(pendingModeBoundary.targetMode, ct);
              return;
            }

            const ranges = readBufferedRanges();
            const aheadSec = bufferedAheadSeconds(ranges, ct);
            const loadingNearPlayhead =
              fragLoadingSince > 0 &&
              now - fragLoadingSince < 26_000 &&
              (fragLoadingStart === null ||
                fragCoversTime(fragLoadingStart, fragLoadingEnd ?? fragLoadingStart + 25, ct, 4.0));

            // Only wait on an active fragment download when the playhead itself lacks
            // buffered runway AND that download is actually fetching near currentTime.
            // Cap the grace window to 15s so an endlessly failing/retrying broken fragment
            // can never starve stall recovery forever.
            if (aheadSec < 0.5 && loadingNearPlayhead) {
              if (!stallLoadingGraceSince) stallLoadingGraceSince = now;
              if (now - stallLoadingGraceSince < 15_000) {
                stallSince = 0;
                return;
              }
            } else {
              stallLoadingGraceSince = 0;
            }

            if (!stallSince) stallSince = now;
            const stalledMs = now - stallSince;
            const sinceRecovery = now - lastRecoveryAt;
            const dur =
              Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;

            // Stage 1 (>= 3.5s frozen): jump across a buffered hole (up to 8s), nudge out of
            // an in-buffer MSE stall, or warm + reload an unbuffered cold segment.
            if (stalledMs >= 3_500 && stallRecoveryStage === 0) {
              stallRecoveryStage = 1;
              lastRecoveryAt = now;
              const jumpTarget = findBufferedGapJumpTarget(ranges, ct, { maxGapSec: 8.0 });
              if (jumpTarget !== null && Number.isFinite(jumpTarget)) {
                try {
                  internalNudgeUntil = now + 800;
                  video.currentTime = jumpTarget;
                  return;
                } catch {
                  /* fall through */
                }
              }
              if (aheadSec < 0.5) {
                dispatchSeekHint(ct, false);
                if (!loadingNearPlayhead) {
                  try {
                    hls?.startLoad(ct);
                  } catch {
                    /* ignore if destroyed */
                  }
                }
              } else if (ct + 0.15 < dur - 0.1) {
                try {
                  internalNudgeUntil = now + 800;
                  video.currentTime = ct + 0.15;
                  void video.play().catch(() => {});
                } catch {
                  /* ignore nudge failure */
                }
              }
              return;
            }

            // Stage 2 (>= 7.5s frozen at same spot): jump a wider hole or reset wedged MSE decoder.
            if (stalledMs >= 7_500 && stallRecoveryStage === 1 && sinceRecovery >= 3_500) {
              stallRecoveryStage = 2;
              lastRecoveryAt = now;
              const wideJump = findBufferedGapJumpTarget(ranges, ct, { maxGapSec: 15.0 });
              if (wideJump !== null && Number.isFinite(wideJump)) {
                try {
                  internalNudgeUntil = now + 800;
                  video.currentTime = wideJump;
                  return;
                } catch {
                  /* fall through */
                }
              }
              try {
                hls?.recoverMediaError();
                void video.play().catch(() => {});
              } catch {
                /* ignore */
              }
              return;
            }

            // Stage 3 (>= 13s frozen at same spot): soft-remount HLS past the wedged boundary.
            if (stalledMs >= 13_000 && stallRecoveryStage === 2 && sinceRecovery >= 4_500) {
              stallRecoveryStage = 3;
              lastRecoveryAt = now;
              const nextTarget =
                findBufferedGapJumpTarget(ranges, ct, { maxGapSec: 25.0 }) ??
                (ct + 0.35 < dur - 0.1 ? ct + 0.35 : ct);
              if (softRemountCount < 2 && Math.abs(ct - lastSoftRemountTime) > 1.0) {
                softRemountCount += 1;
                lastSoftRemountTime = ct;
                stallSince = 0;
                stallLoadingGraceSince = 0;
                stallRecoveryStage = 0;
                softRemountHls(nextTarget, true);
                return;
              }
              try {
                hls?.startLoad(nextTarget);
              } catch {
                /* ignore if destroyed */
              }
            }
          }, 1000);
        } catch {
          if (!destroyed) {
            setError(
              isAdminRef.current
                ? "Failed to load video player module (hls.js)."
                : translate("player.errInitFailed"),
            );
          }
        }
      })();
    }

    return () => {
      destroyed = true;
      persistWatchProgress(true);
      sendSeekHintRef.current = () => {};
      scheduleHoverSeekHintRef.current = () => {};
      cancelHoverSeekHintRef.current = () => {};
      seekToSecondsRef.current = () => {};
      seekByDebouncedRef.current = () => {};
      if (fatalRetryTimer) window.clearTimeout(fatalRetryTimer);
      if (watchdogTimer !== null) window.clearInterval(watchdogTimer);
      if (seekHintTimer) window.clearTimeout(seekHintTimer);
      if (throttleTimer) window.clearTimeout(throttleTimer);
      if (hoverHintTimer !== null) window.clearTimeout(hoverHintTimer);
      if (aheadWarmTimer !== null) window.clearTimeout(aheadWarmTimer);
      if (seekCoalesceTimer !== null) window.clearTimeout(seekCoalesceTimer);
      if (seekFrameFallbackTimer !== null) window.clearTimeout(seekFrameFallbackTimer);
      if (unbufferedSeekCommitTimer !== null) window.clearTimeout(unbufferedSeekCommitTimer);
      if (seekHintAbort) {
        seekHintAbort.abort();
        seekHintAbort = null;
      }
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("loadeddata", onLoadedData);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("timeupdate", onTimeDisplay);
      video.removeEventListener("loadedmetadata", onDurationChange);
      video.removeEventListener("durationchange", onDurationChange);
      video.removeEventListener("enterpictureinpicture", onEnterPip);
      video.removeEventListener("leavepictureinpicture", onLeavePip);
      window.clearInterval(qoeInterval);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (hls) {
        teardownHlsInstance(hls);
        hls = null;
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
  }, [source, recordingId, flushQoe]);

  useEffect(() => {
    if (!loading && timeDisplayRef.current) {
      timeDisplayRef.current.textContent = formatPlayerTime(currentTimeRef.current);
    }
  }, [loading]);

  const applyVolume = useCallback((nextVolume: number) => {
    const clamped = Math.min(1, Math.max(0, nextVolume));
    const nextMuted = clamped === 0;
    if (videoRef.current) {
      videoRef.current.volume = clamped;
      videoRef.current.muted = nextMuted;
    }
    volumeRef.current = clamped;
    mutedRef.current = nextMuted;
    setVolume(clamped);
    setIsMuted(nextMuted);
    savePlayerPrefs({ volume: clamped, muted: nextMuted });
  }, []);

  const applyMuted = useCallback((nextMuted: boolean) => {
    if (videoRef.current) videoRef.current.muted = nextMuted;
    mutedRef.current = nextMuted;
    setIsMuted(nextMuted);
    savePlayerPrefs({ muted: nextMuted });
  }, []);

  const applyPlaybackRate = useCallback((nextRate: number) => {
    if (videoRef.current) videoRef.current.playbackRate = nextRate;
    playbackRateRef.current = nextRate;
    setPlaybackRate(nextRate);
    savePlayerPrefs({ playbackRate: nextRate });
  }, []);

  const applyQualityLevel = useCallback(
    (choice: number) => {
      setQualityChoice(choice);
      const inst = hlsRef.current;
      if (inst) {
        // nextLevel switches at the next fragment boundary without flushing
        // the buffer (currentLevel would stall); -1 re-enables ABR.
        inst.nextLevel = choice;
      }
      try {
        const pref =
          choice < 0
            ? "auto"
            : qualityLevels.length > 1 &&
                choice ===
                  qualityLevels.indexOf(
                    [...qualityLevels].sort((a, b) => a.bitrate - b.bitrate)[0]!,
                  )
              ? "low"
              : "source";
        window.localStorage.setItem("sk-quality-pref", pref);
      } catch {
        /* private mode */
      }
    },
    [qualityLevels],
  );

  const seekBy = useCallback(
    (deltaSec: number) => {
      const video = videoRef.current;
      if (!video) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const base =
        activeSeekTargetRef.current !== null && nowMs - lastKeySeekAtRef.current < 900
          ? activeSeekTargetRef.current
          : Number.isFinite(video.currentTime)
            ? video.currentTime
            : currentTimeRef.current;
      const next = Math.max(0, Math.min(dur, base + deltaSec));
      activeSeekTargetRef.current = next;
      lastKeySeekAtRef.current = nowMs;
      seekByDebouncedRef.current(next);
      revealControls();
      showSeekFeedback(`${deltaSec > 0 ? "+" : ""}${deltaSec}s`);
    },
    [revealControls, showSeekFeedback],
  );

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    revealControls();
    const wasEnded = video.ended;
    if (video.paused || wasEnded) {
      if (wasEnded) {
        seekToSecondsRef.current(0);
      }
      if (!playRequestedAtRef.current && typeof performance !== "undefined") {
        playRequestedAtRef.current = performance.now();
      }
      qoeRef.current?.recordPlayIntent(performance.now());
      hasStartedRef.current = true;
      setHasStarted(true);
      setIsEnded(false);
      void video.play().catch((err) => {
        if (isAbortPlayError(err)) return;
        console.warn("Play failed:", err);
        if (err instanceof DOMException && err.name === "NotSupportedError") {
          retryPositionRef.current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          resumeAfterRecoveryRef.current = true;
          setError(translate("player.errStreamInterrupted"));
          setIsPlaying(false);
          setIsBuffering(false);
        }
      });
      showSeekFeedback(wasEnded ? replayLabel : playLabel);
    } else {
      resumeAfterRecoveryRef.current = false;
      video.pause();
      showSeekFeedback(pauseLabel);
    }
  }, [pauseLabel, playLabel, replayLabel, revealControls, showSeekFeedback]);

  useEffect(() => {
    if (
      typeof navigator === "undefined" ||
      !("mediaSession" in navigator) ||
      typeof MediaMetadata === "undefined"
    ) {
      return;
    }
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: title || recordingId,
        artist: artist || "StreamKeeper",
        artwork: posterUrl ? [{ src: posterUrl }] : [],
      });
    } catch {
      /* ignore MediaMetadata errors */
    }
  }, [recordingId, title, artist, posterUrl]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = isPlaying ? "playing" : "paused";
    } catch {
      /* ignore */
    }
  }, [isPlaying]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    const ms = navigator.mediaSession;
    const safeAction = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* action unsupported */
      }
    };
    safeAction("play", () => togglePlay());
    safeAction("pause", () => {
      const video = videoRef.current;
      if (video && !video.paused) {
        resumeAfterRecoveryRef.current = false;
        video.pause();
      }
    });
    safeAction("seekbackward", (details) => {
      const offset = typeof details?.seekOffset === "number" ? details.seekOffset : 10;
      seekBy(-offset);
    });
    safeAction("seekforward", (details) => {
      const offset = typeof details?.seekOffset === "number" ? details.seekOffset : 10;
      seekBy(offset);
    });
    safeAction("seekto", (details) => {
      if (typeof details?.seekTime === "number") {
        seekToSecondsRef.current(details.seekTime);
      }
    });
    return () => {
      safeAction("play", null);
      safeAction("pause", null);
      safeAction("seekbackward", null);
      safeAction("seekforward", null);
      safeAction("seekto", null);
    };
  }, [seekBy, togglePlay]);

  const retryPlayback = useCallback(
    (position?: number, resume = false) => {
      if (retrying) return;
      if (position !== undefined) {
        retryPositionRef.current = position;
      } else if (retryPositionRef.current === null) {
        const video = videoRef.current;
        retryPositionRef.current =
          video && Number.isFinite(video.currentTime) ? video.currentTime : currentTimeRef.current;
      }
      const shouldResume = resume || resumeAfterRecoveryRef.current || isPlaying;
      resumeAfterRecoveryRef.current = shouldResume;
      setRetrying(true);
      setError(null);
      setLoading(true);
      ttffDoneRef.current = false;
      loadStartRef.current = typeof performance !== "undefined" ? performance.now() : 0;
      playRequestedAtRef.current = shouldResume ? loadStartRef.current : null;
      const targetStart = retryPositionRef.current;
      void recordingsRepository
        .playback(
          recordingId,
          targetStart !== null && targetStart > 0 ? { startSeconds: targetStart } : undefined,
        )
        .then((pb) => {
          if (!mountedRef.current || loadedRecordingIdRef.current !== recordingId) return;
          const url = (pb as { url?: string })?.url;
          if (!url) {
            setError(
              isAdminRef.current
                ? "Backend did not return a playback URL."
                : translate("player.errNoSource"),
            );
            return;
          }
          hasLoadedSourceRef.current = true;
          recoveryPositionRef.current = retryPositionRef.current;
          retryPositionRef.current = null;
          failedSegmentEndRef.current = null;
          setCanSkipFailedSegment(false);
          const nextSource = {
            url: apiUrl(url),
            format: (pb as { format?: string }).format ?? "mp4",
          };
          resolvedSourceRef.current = nextSource;
          setSource(nextSource);
        })
        .catch((err) => {
          if (!mountedRef.current) return;
          const described = describeApiError(err);
          setError(`${described.title}: ${described.message}`);
        })
        .finally(() => {
          if (!mountedRef.current) return;
          setLoading(false);
          setRetrying(false);
        });
    },
    [isPlaying, recordingId, retrying],
  );

  const restartFromZero = useCallback(() => {
    clearWatchProgress(recordingId);
    setResumePrompt(null);
    seekToSecondsRef.current(0);
    if (videoRef.current?.paused) togglePlay();
  }, [recordingId, togglePlay]);

  const dismissResumePrompt = useCallback(() => setResumePrompt(null), []);

  const skipFailedSegment = useCallback(() => {
    const skipTo = failedSegmentEndRef.current;
    if (skipTo !== null) retryPlayback(skipTo, true);
  }, [retryPlayback]);

  return {
    videoRef,
    timeDisplayRef,
    currentTimeRef,
    pendingSeekRef,
    isScrubbingRef,
    seekToSecondsRef,
    sendSeekHintRef,
    scheduleHoverSeekHintRef,
    cancelHoverSeekHintRef,
    volumeRef,
    mutedRef,
    playbackRateRef,
    failedSegmentEndRef,
    posterUrl,
    error,
    loading,
    isBuffering,
    isAudioOnly,
    audioOnlyRanges,
    bufferedRanges,
    bufferedPct,
    playedPct,
    ttffMs,
    story,
    retrying,
    canSkipFailedSegment,
    hasStarted,
    isPlaying,
    isEnded,
    isMuted,
    duration,
    playbackRate,
    volume,
    isPip,
    resumePrompt,
    applyVolume,
    applyMuted,
    applyPlaybackRate,
    qualityLevels,
    qualityChoice,
    applyQualityLevel,
    seekBy,
    togglePlay,
    retryPlayback,
    restartFromZero,
    dismissResumePrompt,
    skipFailedSegment,
  };
}

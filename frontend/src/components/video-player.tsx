import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { api, apiUrl, describeApiError } from "@/lib/api-client";
import {
  detectCodecTrackMode,
  detectFragTrackMode,
  extractAudioOnlyRanges,
  fragCoversTime,
  shouldSwitchTrackMode,
  trackModeAtTime,
  type BufferCodecsLike,
  type ElementaryStreamsLike,
  type FragmentMetaLike,
  type MediaTrackMode,
  type TimeRange,
} from "@/lib/hls-track-mode";
import {
  clampTooltipPct,
  clearWatchProgress,
  getResumeSeconds,
  getWatchProgress,
  isTimeInBufferedRanges,
  loadPlayerPrefs,
  PLAYER_PLAYBACK_RATES,
  savePlayerPrefs,
  saveWatchProgress,
  shouldDispatchHoverWarm,
} from "@/lib/player-prefs";
import { recordingsRepository } from "@/lib/repositories";
import {
  formatPlayerTime,
  parseStoryboardVtt,
  storyCueForTime,
  type StoryData,
} from "@/components/video-storyboard";

type PlaybackSource = { url: string; format: string };

// Lazily import hls.js only when an HLS source is actually attached. Doing this
// at module scope downloaded the hls.js chunk even for plain MP4 recordings.
// Memoized so concurrent/repeat calls share a single in-flight import.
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

/**
 * Trinh phat cho trang chi tiet ban ghi.
 *
 * Truoc day trang /recordings/{id} chi ve mot cai thumbnail tinh -- khong he co
 * the <video> nao, nen bam vao ban ghi thi "khong co gi xay ra".
 *
 * Luong dung:
 *  1. GET /api/v1/recordings/{id}/playback (co Bearer) -> {url, format}
 *  2. format === "hls" -> hls.js (hoac HLS native tren Safari/iOS)
 *     format khac      -> gan thang vao <video src>
 *
 * URL tra ve la link /media/... da ky (prefix signature cho HLS) nen the
 * <video> khong can header gi them.
 */
export function RecordingPlayer({
  recordingId,
  poster,
  initialSource,
  storyboardUrl,
  title,
  artist,
  onDurationResolved,
  className,
}: {
  recordingId: string;
  poster?: string | null;
  initialSource?: { url: string; format?: string } | null;
  /** URL WebVTT storyboard (/recordings/{id}/storyboard.vtt). Co thi hover timeline hien preview. */
  storyboardUrl?: string | null;
  title?: string;
  artist?: string;
  onDurationResolved?: (durationSeconds: number) => void;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);
  const loadStartRef = useRef<number>(0);
  const playRequestedAtRef = useRef<number | null>(null);
  // Keep the progress thumb responsive on long recordings without rendering
  // on every timeupdate tick; buffered range changes much less frequently.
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
  // Thanh buffer that (YouTube-style): % da dem (buffered) + % da xem (played).
  const [bufferedPct, setBufferedPct] = useState(0);
  const [playedPct, setPlayedPct] = useState(0);
  // Time-to-First-Frame: tu luc co source (hoac bam Play) den event `playing` dau tien.
  const [ttffMs, setTtffMs] = useState<number | null>(null);
  const ttffDoneRef = useRef(false);
  // Đảm bảo Chrome không khôi phục currentTime cũ (từ lần reload trước) trước
  // khi hls.js kịp buffer: chỉ override ĐÚNG 1 lần cho mỗi source load.
  const initialSeekResetRef = useRef(false);
  // Storyboard VTT cho scrubbing preview (hover timeline).
  const [story, setStory] = useState<StoryData | null>(null);
  const [hoverPreview, setHoverPreview] = useState<{ time: number; xPct: number } | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const retryPositionRef = useRef<number | null>(null);
  const recoveryPositionRef = useRef<number | null>(null);
  const failedSegmentEndRef = useRef<number | null>(null);
  const resumeAfterRecoveryRef = useRef(false);
  // Chặn spam click nút "Thử lại": mỗi click là 1 request playback mới.
  const [retrying, setRetrying] = useState(false);
  const [canSkipFailedSegment, setCanSkipFailedSegment] = useState(false);
  // true ngay sau lần phát ĐẦU TIÊN và giữ nguyên: overlay play giữa màn hình
  // chỉ tồn tại trước lần phát đầu (sau đó thanh điều khiển + Replay khi ended đảm nhiệm).
  const [hasStarted, setHasStarted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isEnded, setIsEnded] = useState(false);
  const [isMuted, setIsMuted] = useState<boolean>(initialPrefs.muted);
  // Clock display is written imperatively to a <span> ref so the once-per-second
  // timeupdate tick no longer re-renders the whole player. currentTimeRef keeps
  // the same value for the only non-display consumer (the retry fallback).
  const currentTimeRef = useRef(0);
  const timeDisplayRef = useRef<HTMLSpanElement | null>(null);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(initialPrefs.playbackRate);
  const [volume, setVolume] = useState<number>(initialPrefs.volume);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubPct, setScrubPct] = useState<number | null>(null);
  const [seekFeedback, setSeekFeedback] = useState<string | null>(null);
  const [resumePrompt, setResumePrompt] = useState<number | null>(null);

  const volumeRef = useRef<number>(initialPrefs.volume);
  const mutedRef = useRef<boolean>(initialPrefs.muted);
  const playbackRateRef = useRef<number>(initialPrefs.playbackRate);
  const isScrubbingRef = useRef(false);
  const initialStartPosRef = useRef(0);
  const audioRangesRef = useRef<TimeRange[]>([]);
  const hasTrackMapRef = useRef(false);
  const seekToSecondsRef = useRef<(targetSec: number) => void>(() => {});
  const lastPointerTypeRef = useRef<string>("mouse");
  const controlsHiddenOnTouchDownRef = useRef(false);
  const lastTouchTapRef = useRef<{ at: number; zone: "left" | "center" | "right" } | null>(null);
  const onDurationResolvedRef = useRef(onDurationResolved);
  const loadedRecordingIdRef = useRef<string | null>(null);
  const hasLoadedSourceRef = useRef(false);
  const sendSeekHintRef = useRef<(timeSec: number, immediate?: boolean) => void>(() => {});
  const scheduleHoverSeekHintRef = useRef<(timeSec: number) => void>(() => {});
  const cancelHoverSeekHintRef = useRef<() => void>(() => {});
  const hideTimerRef = useRef<number | null>(null);
  const clickTimerRef = useRef<number | null>(null);
  const seekTimerRef = useRef<number | null>(null);
  const resumePromptTimerRef = useRef<number | null>(null);
  const canAutoHideRef = useRef(false);

  useEffect(() => {
    setPipSupported(typeof document !== "undefined" && Boolean(document.pictureInPictureEnabled));
  }, []);

  useEffect(() => {
    onDurationResolvedRef.current = onDurationResolved;
  }, [onDurationResolved]);

  const scheduleControlsHide = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (!canAutoHideRef.current) return;
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      if (canAutoHideRef.current) {
        setControlsVisible(false);
      }
    }, 2500);
  }, []);

  const revealControls = useCallback(() => {
    setControlsVisible(true);
    scheduleControlsHide();
  }, [scheduleControlsHide]);

  useEffect(() => {
    const canHide = isPlaying && !isScrubbing && !isBuffering && !error && !isEnded;
    canAutoHideRef.current = canHide;
    setControlsVisible(true);
    if (canHide) {
      scheduleControlsHide();
    } else if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, [isPlaying, isScrubbing, isBuffering, error, isEnded, scheduleControlsHide]);

  useEffect(() => {
    return () => {
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
      if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
      if (resumePromptTimerRef.current !== null) window.clearTimeout(resumePromptTimerRef.current);
    };
  }, []);

  const toggleFullscreen = useCallback(() => {
    revealControls();
    if (!document.fullscreenElement) {
      void playerRef.current?.requestFullscreen?.();
    } else {
      void document.exitFullscreen?.();
    }
  }, [revealControls]);

  const togglePip = useCallback(() => {
    const video = videoRef.current;
    if (!video || typeof document === "undefined" || !document.pictureInPictureEnabled) return;
    revealControls();
    if (document.pictureInPictureElement) {
      void document.exitPictureInPicture().catch(() => {});
    } else {
      void video.requestPictureInPicture().catch(() => {});
    }
  }, [revealControls]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
      revealControls();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, [revealControls]);

  useEffect(() => {
    return () => {
      loadedRecordingIdRef.current = null;
      hasLoadedSourceRef.current = false;
    };
  }, [recordingId]);

  // B1: xin URL phat. Thumbnail xin SONG SONG (khong doi playback) de man
  // hinh co hinh anh ngay, thay vi den thui trong khi cho manifest + segment
  // dau tien ve tu Telegram.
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
    setLoading(true);
    setError(null);
    setSource(null);
    setPosterUrl(poster ? apiUrl(poster) : null);
    setHasStarted(false);
    setIsPlaying(false);
    setIsEnded(false);
    setIsPip(false);
    setIsAudioOnly(false);
    audioRangesRef.current = [];
    hasTrackMapRef.current = false;
    setAudioOnlyRanges([]);
    setControlsVisible(true);
    isScrubbingRef.current = false;
    setIsScrubbing(false);
    setScrubPct(null);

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
    // The clock is written imperatively (no React state); reset the DOM text
    // too, otherwise a new recording briefly shows the previous one's time.
    if (timeDisplayRef.current)
      timeDisplayRef.current.textContent = formatPlayerTime(resumeAt ?? 0);
    retryPositionRef.current = null;
    recoveryPositionRef.current = null;
    failedSegmentEndRef.current = null;
    setCanSkipFailedSegment(false);
    resumeAfterRecoveryRef.current = false;
    setDuration(0);
    setBufferedPct(0);
    setPlayedPct(0);
    playedRef.current = 0;
    bufferedRef.current = 0;
    setTtffMs(null);
    ttffDoneRef.current = false;
    playRequestedAtRef.current = null;
    initialSeekResetRef.current = false;
    loadStartRef.current = typeof performance !== "undefined" ? performance.now() : 0;

    // Storyboard VTT: fetch 1 lan / recording, parse toan bo cue theo thoi gian.
    // Di qua api client de kem Bearer (endpoint can auth); loi thi bo qua,
    // hover chi hien timestamp. Khong chan playback.
    setStory(null);
    void (async () => {
      try {
        if (!storyboardUrl) return;
        const res = await api.get<string>(`/api/v1/recordings/${recordingId}/storyboard.vtt`, {
          parse: "text",
          suppressUnauthorizedRedirect: true,
        });
        const text = typeof res.data === "string" ? res.data : "";
        const parsed = parseStoryboardVtt(text);
        if (!cancelled && parsed) setStory(parsed);
      } catch {
        /* storyboard la tinh nang phu: khong bao gio lam hong player */
      }
    })();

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
        hasLoadedSourceRef.current = true;
        setSource({ url: apiUrl(initialSource.url), format: initialSource.format ?? "mp4" });
        setLoading(false);
        return;
      }

      try {
        const res = await api.get<PlaybackSource>(`/api/v1/recordings/${recordingId}/playback`);
        if (cancelled) return;
        if (!res.data?.url) throw new Error("backend khong tra ve url");
        hasLoadedSourceRef.current = true;
        setSource({ url: apiUrl(res.data.url), format: res.data.format ?? "mp4" });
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
  }, [recordingId, storyboardUrl, poster, initialSource?.url, initialSource?.format]);

  // B2: gan nguon vao <video>, dung hls.js khi can.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;

    let destroyed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hls: any = null;
    let fatalRetryTimer: number | null = null;
    let watchdogTimer: number | null = null;
    let seekHintTimer: number | null = null;
    let throttleTimer: number | null = null;
    let hoverHintTimer: number | null = null;

    const applyMediaPrefs = () => {
      video.volume = volumeRef.current;
      video.muted = mutedRef.current;
      video.playbackRate = playbackRateRef.current;
    };
    applyMediaPrefs();

    const isHls = source.format === "hls" || source.url.includes(".m3u8");
    const startPos = initialStartPosRef.current;
    initialStartPosRef.current = 0;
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
      if (!force && nowMs - lastWatchSaveAt < 5000) return;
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

    let lastHintSentAt = 0;
    let lastHintBucket = -1;
    const hoverHintState = { lastBucket: -1, lastSentAt: 0 };
    const dispatchSeekHint = (timeSec: number, hover = false) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
      if (isTimeInBufferedRanges(readBufferedRanges(), timeSec)) return;
      const nowMs = performance.now();
      if (hover) {
        const gate = shouldDispatchHoverWarm(hoverHintState, timeSec, nowMs);
        if (!gate.shouldSend) return;
        hoverHintState.lastBucket = gate.bucket;
        hoverHintState.lastSentAt = nowMs;
        void api
          .post(
            `/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${timeSec.toFixed(2)}&hover=true`,
          )
          .catch(() => {});
        return;
      }
      const bucket = Math.round(timeSec / 2);
      if (bucket === lastHintBucket && nowMs - lastHintSentAt < 500) return;
      lastHintBucket = bucket;
      lastHintSentAt = nowMs;
      void api
        .post(`/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${timeSec.toFixed(2)}`)
        .catch(() => {});
    };

    cancelHoverSeekHintRef.current = () => {
      if (hoverHintTimer !== null) {
        window.clearTimeout(hoverHintTimer);
        hoverHintTimer = null;
      }
    };

    scheduleHoverSeekHintRef.current = (timeSec: number) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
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
      }, 220);
    };

    sendSeekHintRef.current = (timeSec: number, immediate = false) => {
      if (!isHls || destroyed || !Number.isFinite(timeSec) || timeSec <= 0) return;
      if (immediate) {
        if (seekHintTimer !== null) {
          window.clearTimeout(seekHintTimer);
          seekHintTimer = null;
        }
        if (throttleTimer !== null) {
          window.clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        dispatchSeekHint(timeSec);
        return;
      }
      if (throttleTimer !== null) return;
      const elapsed = performance.now() - lastHintSentAt;
      if (elapsed >= 300) {
        dispatchSeekHint(timeSec);
      } else {
        const target = timeSec;
        throttleTimer = window.setTimeout(() => {
          throttleTimer = null;
          if (!destroyed) dispatchSeekHint(target);
        }, 300 - elapsed);
      }
    };

    seekToSecondsRef.current = (rawTargetSec: number) => {
      if (destroyed) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const clamped = Math.max(0, Math.min(dur, rawTargetSec));
      const floorSec = Math.floor(clamped);
      currentTimeRef.current = floorSec;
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
          sendSeekHintRef.current(clamped, true);
          switchTrackMode(desiredMode, clamped);
          return;
        }
      }
      video.currentTime = clamped;
      sendSeekHintRef.current(clamped, true);
    };

    const onWaiting = () => {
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
      setHasStarted(true);
      setIsEnded(false);
      setIsPlaying(true);
      resumeAfterRecoveryRef.current = true;
    };
    // hls.config KHÔNG được ghi đè tại đây: nó là bản copy chốt lúc new Hls(...)
    // nên mọi mutation sau đó là vô hiệu (dead code đã bị xoá).
    const onPlaying = () => {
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
        console.info("[streamkeeper.playback] first-frame", {
          recordingId,
          format: source.format,
          durationMs: elapsedMs,
        });
      }
    };
    const onEnded = () => {
      persistWatchProgress(true);
      setIsEnded(true);
      setIsPlaying(false);
      setIsBuffering(false);
      resumeAfterRecoveryRef.current = false;
    };
    const onSeeked = () => {
      if (isSwitchingTrackMode) return;
      if (seekStartedAt === null) {
        if (sessionTrackMode === "audio") {
          seekAwaitingFrame = false;
          setIsBuffering(false);
        }
        return;
      }

      const startedAt = seekStartedAt;
      const targetSeconds = seekTargetSeconds;
      const generation = seekGeneration;
      seekStartedAt = null;
      const reportSeek = () => {
        // A later seek can supersede this callback while the browser is still
        // presenting the frame for the earlier one.
        if (generation !== seekGeneration) return;
        seekAwaitingFrame = false;
        setIsBuffering(false);
        console.info("[streamkeeper.playback] seek-frame", {
          recordingId,
          targetSeconds: Number(targetSeconds.toFixed(2)),
          durationMs: Math.round(performance.now() - startedAt),
        });
      };
      // Audio-only segments do not render a new video frame, so requestVideoFrameCallback would hang.
      if (
        sessionTrackMode !== "audio" &&
        video.videoWidth > 0 &&
        typeof video.requestVideoFrameCallback === "function"
      ) {
        video.requestVideoFrameCallback(reportSeek);
      } else {
        window.requestAnimationFrame(reportSeek);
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
        void video.play().catch((err: unknown) => {
          console.warn("Play failed after track mode switch:", err);
        });
      }
    };
    const onPause = () => {
      if (isSwitchingTrackMode || pendingResumeAfterSwitch) return;
      persistWatchProgress(true);
      resumeAfterRecoveryRef.current = false;
      setIsBuffering(false);
      setIsPlaying(false);
    };
    // Thanh buffer that: cap nhat % da dem (buffered) + % da xem (played).
    const updateBufferBar = () => {
      try {
        const dur = video.duration;
        if (!dur || !Number.isFinite(dur) || dur <= 0) return;
        const played = Math.min(100, (video.currentTime / dur) * 100);
        if (Math.abs(played - playedRef.current) >= 0.1 || played === 0 || played === 100) {
          playedRef.current = played;
          setPlayedPct(played);
        }
        const buf = video.buffered;
        if (buf.length > 0) {
          const now = video.currentTime;
          let end = -1;
          let maxEnd = 0;
          for (let i = 0; i < buf.length; i++) {
            try {
              const s = buf.start(i);
              const e = buf.end(i);
              maxEnd = Math.max(maxEnd, e);
              if (s <= now && now < e) end = e;
            } catch {
              /* range bi xoa giua chung khi seek: bo qua */
            }
          }
          // Uu tien range chua vi tri dang xem (dung sau seek co gap);
          // fallback max end khi currentTime nam ngoai moi range.
          const buffered = Math.min(100, ((end >= 0 ? end : maxEnd) / dur) * 100);
          if (Math.abs(buffered - bufferedRef.current) >= 0.5) {
            bufferedRef.current = buffered;
            setBufferedPct(buffered);
          }
        }
      } catch {
        /* video chua co metadata: giu 0% */
      }
    };
    const onProgress = () => updateBufferBar();
    const onTimeUpdate = () => {
      updateBufferBar();
      persistWatchProgress(false);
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
      // Update only the clock text node; no React state update / full re-render.
      if (timeDisplayRef.current) timeDisplayRef.current.textContent = formatPlayerTime(next);
    };
    const onDurationChange = () => {
      if (!Number.isFinite(video.duration)) return;
      setDuration(video.duration);
      onDurationResolvedRef.current?.(video.duration);
      const recoveryPosition = recoveryPositionRef.current;
      if (recoveryPosition === null) {
        // Chrome khôi phục currentTime từ lần xem trước khi reload/fresh source.
        // Nếu giữ lại, hls.js seek tới giây đó TRƯỚC khi có buffer (manifest mới
        // chỉ có [0, ~0.44s]) -> video kẹt ở readyState=1 "waiting" vô hạn.
        // Override đúng 1 lần cho mỗi source load; mọi seek sau đó của user được
        // tôn trọng bình thường (recoveryPosition khác null hoặc đã qua first-frame).
        if (!initialSeekResetRef.current) {
          initialSeekResetRef.current = true;
          if (video.currentTime > 0) video.currentTime = 0;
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
        window.setTimeout(() => {
          if (!destroyed) {
            void video.play().catch((err: unknown) => {
              console.warn("Play failed after stream recovery:", err);
            });
          }
        }, 0);
      }
    };

    // YouTube-style seek-ahead prefetch: khi user tua, gửi hint đến backend
    // để chủ động tải trước segment xung quanh vị trí seek vào cache đĩa.
    const onSeeking = () => {
      if (isSwitchingTrackMode) return;
      setIsEnded(false);
      setIsBuffering(true);
      seekGeneration += 1;
      seekAwaitingFrame = true;
      seekStartedAt = performance.now();
      seekTargetSeconds = video.currentTime;
      if (
        pendingModeBoundary &&
        !fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, video.currentTime)
      ) {
        pendingModeBoundary = null;
      }
      if (isHls && video.currentTime > 0) {
        if (seekHintTimer) window.clearTimeout(seekHintTimer);
        const target = video.currentTime;
        seekHintTimer = window.setTimeout(() => {
          seekHintTimer = null;
          dispatchSeekHint(target);
        }, 120);
      }
    };

    const onEnterPip = () => setIsPip(true);
    const onLeavePip = () => setIsPip(false);
    const onPageHide = () => persistWatchProgress(true);

    video.addEventListener("waiting", onWaiting);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("ended", onEnded);
    video.addEventListener("seeked", onSeeked);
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

    // Luon dung hls.js cho HLS. Native HLS (canPlayType) tren Edge/Chrome
    // Windows tra "maybe" nhung phat .m3u8 VOD bi ket o waiting/spinner;
    // moi fix cua chung ta (watchdog, seek config) deu nam o nhanh hls.js.
    // hls.js chay tot ca tren Safari/iOS nen khong can nhanh native nua.
    if (!isHls) {
      // Phat truc tiep MP4
      video.src = source.url;
    } else {
      void (async () => {
        try {
          const mod = await getHlsModule();
          const Hls = mod.default;
          if (destroyed) return;
          if (!Hls.isSupported()) {
            setError("Trình duyệt này không hỗ trợ phát HLS.");
            return;
          }
          const mountHls = (startPos: number, resumeAfterMount: boolean) => {
            pendingResumeAfterSwitch = resumeAfterMount;
            const instance = new Hls({
              // Retry media requests with bounded exponential backoff. 520/5xx
              // responses are transient often enough that stopping at the first
              // fatal loader error makes a successful seek look like a dead player.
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
                  maxTimeToFirstByteMs: 10_000,
                  maxLoadTimeMs: 60_000,
                  timeoutRetry: { maxNumRetry: 3, retryDelayMs: 300, maxRetryDelayMs: 1_000 },
                  errorRetry: { maxNumRetry: 5, retryDelayMs: 500, maxRetryDelayMs: 4_000 },
                },
              },
              enableWorker: true,
              lowLatencyMode: false,
              // Cho phep demux tung phan ngay khi chunk 64KB dang truyen ve -> co frame phat ngay!
              progressive: true,
              // Giu ~2 phut buffer da xem trong RAM: tua nguoc gan day van phat tuc thi,
              // ma khong ngam 20 phut video da xem trong bo nho may nguoi dung.
              backBufferLength: 120,
              // YouTube-style Adaptive Buffer Pacing (TTFF < 1s):
              // Ban dau chi dem ~12s (1 segment HLS 10s) de tap trung 100% bang
              // thong cho frame phat NGAY, sau do no ra toi da 24s khi on dinh.
              // Khong tai o at 2-5 phut buffer lam nghen bang thong va gay lag
              // khi mo/tua nhu ban cu.
              // Mot segment HLS o day ~20s. Dat buffer target >= 1.5 segment de
              // hls.js luon load it nhat mot fragment va khong bao gio nghi that
              // buffer khi dang seek (maxBufferLength=12 < 20s lam no tin la du).
              maxBufferLength: 30,
              maxMaxBufferLength: 60,
              maxBufferSize: 60 * 1000 * 1000, // 60MB RAM ceiling
              startFragPrefetch: true,
              // Khong tai rendition 1080p khi khung player chi 480px: tiet kiem
              // 50-70% byte cho frame dau tien -> TTFF giam ro tren mang yeu.
              capLevelToPlayerSize: true,
              startLevel: -1, // auto (abr chon theo abrEwmaDefaultEstimate)
              startPosition: startPos > 0 ? startPos : -1,
              // Uoc luong bang thong 5Mbps giup hls.js tai aggressive ngay tu dau
              abrEwmaDefaultEstimate: 5_000_000,
              // Bo qua khoang trong nho <= 0.5s giua cac segment, khong bi dung "Dang dem video..."
              maxBufferHole: 0.5,
              // Dung tolerance mac dinh (0.25). Giam xuong 0.1 khien hls.js KHONG
              // tim thay fragment chua vi tri seek (segment ~20s, EXTINF lech)
              // -> khong gui request nao ma kẹt o NETWORK_LOADING (buffered chi
              // con [0, 12s] trong khi currentTime da o 1419s).
              maxFragLookUpTolerance: 0.25,
            });
            hls = instance;

            // Tu phuc hoi loi mang va media de video khong bi ngat dot ngot
            let netErrors = 0;
            type HlsErrorPayload = {
              fatal?: boolean;
              type?: string;
              details?: string;
              response?: { code?: number };
              frag?: {
                start?: number;
                end?: number;
                duration?: number;
                elementaryStreams?: ElementaryStreamsLike;
              };
            };
            let mediaErrors = 0;
            const failPlayback = (message: string, skipTo?: number) => {
              isSwitchingTrackMode = false;
              pendingResumeAfterSwitch = false;
              retryPositionRef.current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
              failedSegmentEndRef.current = skipTo ?? null;
              setCanSkipFailedSegment(skipTo !== undefined);
              setIsBuffering(false);
              setIsPlaying(false);
              setError(message);
              try {
                instance.destroy();
              } catch (err) {
                void err;
              }
            };

            instance.on(Hls.Events.MANIFEST_PARSED, () => {
              if (instance !== hls) return;
              isSwitchingTrackMode = false;
              applyMediaPrefs();
            });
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
                const ranges = extractAudioOnlyRanges(fragments);
                const hasMap = ranges.length > 0 || rawText.includes("#EXT-X-SK-TRACK-MAP:1");
                audioRangesRef.current = ranges;
                hasTrackMapRef.current = hasMap;
                setAudioOnlyRanges(ranges);
                if (
                  startPos > 0 &&
                  ranges.length > 0 &&
                  trackModeAtTime(ranges, startPos) === "audio"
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

            // Treat transport failures as consecutive failures. A 520 or transient
            // Telegram/CDN hiccup should not poison the whole playback session
            // after an earlier seek recovered successfully.
            instance.on(Hls.Events.FRAG_LOADED, () => {
              netErrors = 0;
              mediaErrors = 0;
            });
            instance.on(Hls.Events.ERROR, (_evt: unknown, data: HlsErrorPayload) => {
              if (instance !== hls) return;
              console.error("[HLS Error]", data);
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
              if (!data?.fatal) return;
              if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                netErrors++;
                const status = data.response?.code;
                // 403/404 usually mean an expired/invalid signed URL or missing
                // segment. 5xx (including Cloudflare 520) can be transient, so
                // let hls.js retry and restart loading before showing a hard error.
                if (status === 403 || status === 404 || netErrors > 3) {
                  resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                  const reason =
                    status !== 403 && status !== 404
                      ? "Máy chủ media đang lỗi tạm thời."
                      : "Link phát hết hạn hoặc segment không còn khả dụng.";
                  failPlayback(
                    `Không tải được video (${status || "Network"}, ${data.details ?? "network error"}). ${reason} Bấm Thử lại để tiếp tục tại vị trí hiện tại.`,
                    data.frag &&
                      Number.isFinite(data.frag.start) &&
                      Number.isFinite(data.frag.duration)
                      ? data.frag.start! + data.frag.duration! + 0.05
                      : undefined,
                  );
                  return;
                }
                // HLS.js has exhausted its bounded per-request retries. Restart
                // at the current playhead after a short backoff; immediate
                // startLoad() can create a tight fatal-error loop on a dead origin.
                if (fatalRetryTimer) window.clearTimeout(fatalRetryTimer);
                const retryAt = video.currentTime;
                fatalRetryTimer = window.setTimeout(
                  () => {
                    fatalRetryTimer = null;
                    if (!destroyed && hls === instance) instance.startLoad(retryAt);
                  },
                  Math.min(3000, 500 * 2 ** (netErrors - 1)),
                );
              } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                // recover 1-2 lần, quá N lần thì destroy có hướng dẫn thay vì kẹt.
                mediaErrors++;
                if (mediaErrors <= 2) {
                  instance.recoverMediaError();
                } else {
                  resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                  failPlayback(
                    `Lỗi giải mã video (${data.details ?? "media error"}): đã thử phục hồi ${mediaErrors} lần. Bấm Thử lại để tiếp tục tại vị trí hiện tại.`,
                  );
                }
              } else {
                resumeAfterRecoveryRef.current = resumeAfterRecoveryRef.current || !video.paused;
                failPlayback(
                  `Lỗi phát HLS: ${data.details ?? "unknown"}. Bấm Thử lại để tiếp tục tại vị trí hiện tại.`,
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
            // Giữ nguyên vị trí tua sau khi reset MSE để onDurationChange không kéo về 0.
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
            if (prev) {
              try {
                prev.destroy();
              } catch (err) {
                void err;
              }
            }
            video.pause();
            video.removeAttribute("src");
            video.load();
            applyMediaPrefs();
            if (!destroyed) {
              mountHls(targetTime, shouldResume);
            }
          };

          mountHls(startPos, false);

          // Watchdog: hls.js doi khi kẹt o NETWORK_LOADING sau mot lan seek ma
          // khong gui request nao (buffered con o dau, currentTime da nhay xa).
          // Nếu readyState < 2 (khong co frame) trong >4s va dang play, force
          // startLoad tai vi tri hien tai de nap lai fragment đúng.
          let stallSince = 0;
          watchdogTimer = window.setInterval(() => {
            if (
              destroyed ||
              isSwitchingTrackMode ||
              video.paused ||
              video.ended ||
              video.readyState >= 2
            ) {
              stallSince = 0;
              return;
            }
            if (
              pendingModeBoundary &&
              fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, video.currentTime)
            ) {
              stallSince = 0;
              switchTrackMode?.(pendingModeBoundary.targetMode, video.currentTime);
              return;
            }
            const now = performance.now();
            if (!stallSince) stallSince = now;
            if (now - stallSince >= 4000) {
              stallSince = 0;
              try {
                hls?.startLoad(video.currentTime);
              } catch {
                /* hls dang destroyed / chua san sang: bo qua */
              }
            }
          }, 1000);
        } catch {
          if (!destroyed) setError("Khong nap duoc hls.js (chay `npm install` sau khi cap nhat).");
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
      if (fatalRetryTimer) window.clearTimeout(fatalRetryTimer);
      if (watchdogTimer !== null) window.clearInterval(watchdogTimer);
      if (seekHintTimer) window.clearTimeout(seekHintTimer);
      if (throttleTimer) window.clearTimeout(throttleTimer);
      if (hoverHintTimer !== null) window.clearTimeout(hoverHintTimer);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("timeupdate", onTimeDisplay);
      video.removeEventListener("loadedmetadata", onDurationChange);
      video.removeEventListener("durationchange", onDurationChange);
      video.removeEventListener("enterpictureinpicture", onEnterPip);
      video.removeEventListener("leavepictureinpicture", onLeavePip);
      window.removeEventListener("pagehide", onPageHide);
      if (hls) {
        hls.destroy();
      }
      video.pause();
      video.removeAttribute("src");
      video.load();
    };
    // recordingId trong closure seek-hint: đổi recording mà source.url trùng
    // (cache playback) thì hint bắn nhầm recording cũ nếu thiếu dep.
  }, [source, recordingId]);

  useEffect(() => {
    if (!loading && timeDisplayRef.current) {
      timeDisplayRef.current.textContent = formatPlayerTime(currentTimeRef.current);
    }
  }, [loading]);

  const showSeekFeedback = useCallback((text: string) => {
    if (seekTimerRef.current !== null) window.clearTimeout(seekTimerRef.current);
    setSeekFeedback(text);
    seekTimerRef.current = window.setTimeout(() => {
      seekTimerRef.current = null;
      setSeekFeedback(null);
    }, 700);
  }, []);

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

  const seekBy = useCallback(
    (deltaSec: number) => {
      const video = videoRef.current;
      if (!video) return;
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
      const next = Math.max(0, Math.min(dur, video.currentTime + deltaSec));
      seekToSecondsRef.current(next);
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
      setIsEnded(false);
      void video.play().catch((err) => {
        console.warn("Play failed:", err);
        if (err instanceof DOMException && err.name === "NotSupportedError") {
          retryPositionRef.current = Number.isFinite(video.currentTime) ? video.currentTime : 0;
          resumeAfterRecoveryRef.current = true;
          setError("Luồng video bị gián đoạn. Bấm Thử lại để phát tiếp tại vị trí hiện tại.");
          setIsPlaying(false);
          setIsBuffering(false);
        }
      });
      showSeekFeedback(wasEnded ? "Phát lại" : "Phát");
    } else {
      resumeAfterRecoveryRef.current = false;
      video.pause();
      showSeekFeedback("Tạm dừng");
    }
  }, [revealControls, showSeekFeedback]);

  // Media Session API: hien tieu de/thumbnail + dieu khien qua phim media / lock screen.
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
        /* action unsupported on this browser */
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

  // Keyboard shortcuts cho trải nghiệm tua & xem video chuẩn YouTube / Netflix
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = document.activeElement;
      const targetEl = e.target as HTMLElement | null;
      const activeTag = activeEl?.tagName;
      const targetTag = targetEl?.tagName;
      const isFormTarget =
        activeTag === "INPUT" ||
        activeTag === "TEXTAREA" ||
        activeTag === "SELECT" ||
        (activeEl as HTMLElement | null)?.isContentEditable ||
        targetTag === "INPUT" ||
        targetTag === "TEXTAREA" ||
        targetTag === "SELECT" ||
        targetEl?.isContentEditable;
      if (isFormTarget) return;

      const isButtonOutsidePlayer =
        (activeEl instanceof HTMLButtonElement && !playerRef.current?.contains(activeEl)) ||
        (targetEl instanceof HTMLButtonElement && !playerRef.current?.contains(targetEl));
      if (e.code === "Space" && isButtonOutsidePlayer) return;

      const video = videoRef.current;
      if (!video) return;

      switch (e.code) {
        case "Space":
        case "KeyK":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
          e.preventDefault();
          seekBy(-5);
          break;
        case "ArrowRight":
          e.preventDefault();
          seekBy(5);
          break;
        case "KeyJ":
          e.preventDefault();
          seekBy(-10);
          break;
        case "KeyL":
          e.preventDefault();
          seekBy(10);
          break;
        case "ArrowUp": {
          e.preventDefault();
          const nextVol = Math.min(1, Number((volumeRef.current + 0.05).toFixed(2)));
          applyVolume(nextVol);
          revealControls();
          showSeekFeedback(`Âm lượng ${Math.round(nextVol * 100)}%`);
          break;
        }
        case "ArrowDown": {
          e.preventDefault();
          const nextVol = Math.max(0, Number((volumeRef.current - 0.05).toFixed(2)));
          applyVolume(nextVol);
          revealControls();
          showSeekFeedback(nextVol === 0 ? "Tắt tiếng" : `Âm lượng ${Math.round(nextVol * 100)}%`);
          break;
        }
        case "KeyF":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "KeyI":
          if (!e.shiftKey) {
            e.preventDefault();
            togglePip();
          }
          break;
        case "KeyM": {
          e.preventDefault();
          const nextMuted = !mutedRef.current;
          applyMuted(nextMuted);
          revealControls();
          showSeekFeedback(nextMuted ? "Tắt tiếng" : "Bật tiếng");
          break;
        }
        case "Comma":
        case "Period": {
          if (!e.shiftKey) break;
          e.preventDefault();
          const idx = PLAYER_PLAYBACK_RATES.indexOf(
            playbackRateRef.current as (typeof PLAYER_PLAYBACK_RATES)[number],
          );
          const curIdx = idx >= 0 ? idx : PLAYER_PLAYBACK_RATES.indexOf(1);
          const nextIdx =
            e.code === "Period"
              ? Math.min(PLAYER_PLAYBACK_RATES.length - 1, curIdx + 1)
              : Math.max(0, curIdx - 1);
          const nextRate = PLAYER_PLAYBACK_RATES[nextIdx];
          applyPlaybackRate(nextRate);
          revealControls();
          showSeekFeedback(`${nextRate}×`);
          break;
        }
        default: {
          if (e.shiftKey) break;
          const m = e.code.match(/^Digit([0-9])$/);
          if (m && Number.isFinite(video.duration) && video.duration > 0) {
            e.preventDefault();
            const digit = Number(m[1]);
            const pct = digit * 10;
            const targetSec = (digit / 10) * video.duration;
            seekToSecondsRef.current(targetSec);
            revealControls();
            showSeekFeedback(`${pct}%`);
          }
          break;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    togglePlay,
    seekBy,
    toggleFullscreen,
    togglePip,
    applyVolume,
    applyMuted,
    applyPlaybackRate,
    revealControls,
    showSeekFeedback,
  ]);

  const retryPlayback = (position?: number, resume = false) => {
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
    void recordingsRepository
      .playback(recordingId)
      .then((pb) => {
        const url = (pb as { url?: string })?.url;
        if (!url) {
          setError("Backend không trả về URL phát.");
          return;
        }
        hasLoadedSourceRef.current = true;
        recoveryPositionRef.current = retryPositionRef.current;
        retryPositionRef.current = null;
        failedSegmentEndRef.current = null;
        setCanSkipFailedSegment(false);
        setSource({
          url: apiUrl(url),
          format: (pb as { format?: string }).format ?? "mp4",
        });
      })
      .catch((err) => {
        const described = describeApiError(err);
        setError(`${described.title}: ${described.message}`);
      })
      .finally(() => {
        setLoading(false);
        setRetrying(false);
      });
  };

  const showControls =
    controlsVisible || !isPlaying || isScrubbing || isBuffering || Boolean(error) || isEnded;
  const effectivePlayedPct = isScrubbing && scrubPct !== null ? scrubPct : playedPct;

  return (
    <div
      ref={playerRef}
      onPointerMove={revealControls}
      onPointerDown={revealControls}
      onMouseLeave={() => {
        if (isPlaying && !isScrubbing && !isEnded && !error) {
          setControlsVisible(false);
        }
      }}
      className={cn(
        "relative flex w-full flex-col overflow-hidden bg-black",
        isFullscreen && "h-screen w-screen",
      )}
    >
      <div
        className={cn(
          "relative flex w-full items-center justify-center overflow-hidden bg-black",
          isFullscreen ? "min-h-0 flex-1" : "aspect-video",
          isPlaying && !showControls && "cursor-none",
          className,
        )}
        style={isFullscreen ? undefined : { aspectRatio: "16 / 9" }}
      >
        <video
          ref={videoRef}
          controls={false}
          playsInline
          preload="metadata"
          poster={posterUrl ?? undefined}
          onPointerDown={(event) => {
            lastPointerTypeRef.current = event.pointerType || "mouse";
            controlsHiddenOnTouchDownRef.current = !showControls;
          }}
          onClick={(event) => {
            if (lastPointerTypeRef.current === "touch") {
              if (controlsHiddenOnTouchDownRef.current) {
                controlsHiddenOnTouchDownRef.current = false;
                revealControls();
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              const relX = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
              const zone: "left" | "center" | "right" =
                relX < 0.33 ? "left" : relX > 0.67 ? "right" : "center";
              const now = Date.now();
              const prevTap = lastTouchTapRef.current;
              if (
                prevTap &&
                now - prevTap.at <= 280 &&
                prevTap.zone === zone &&
                zone !== "center"
              ) {
                lastTouchTapRef.current = null;
                if (clickTimerRef.current !== null) {
                  window.clearTimeout(clickTimerRef.current);
                  clickTimerRef.current = null;
                }
                seekBy(zone === "left" ? -10 : 10);
                return;
              }
              lastTouchTapRef.current = { at: now, zone };
              revealControls();
              if (clickTimerRef.current !== null) window.clearTimeout(clickTimerRef.current);
              clickTimerRef.current = window.setTimeout(() => {
                clickTimerRef.current = null;
                togglePlay();
              }, 220);
              return;
            }
            revealControls();
            if (clickTimerRef.current !== null) {
              window.clearTimeout(clickTimerRef.current);
            }
            clickTimerRef.current = window.setTimeout(() => {
              clickTimerRef.current = null;
              togglePlay();
            }, 180);
          }}
          onDoubleClick={() => {
            if (lastPointerTypeRef.current === "touch") return;
            if (clickTimerRef.current !== null) {
              window.clearTimeout(clickTimerRef.current);
              clickTimerRef.current = null;
            }
            toggleFullscreen();
          }}
          className="m-auto block h-full max-h-full w-full max-w-full bg-black object-contain"
        />

        {isAudioOnly && !loading && !error ? (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-black/60 px-4 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-white">
              <Volume2 className="h-6 w-6" />
            </div>
            <p className="text-xs font-medium text-white/85">
              Đoạn này chỉ có âm thanh (nguồn live tắt hình)
            </p>
          </div>
        ) : null}

        {/* Nút Play to nổi bật ở giữa — CHỈ trước lần phát đầu tiên */}
        {!hasStarted && !loading && !error ? (
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.blur();
              togglePlay();
            }}
            aria-label="Phát video"
            className="group/play absolute inset-0 z-20 flex cursor-pointer items-center justify-center bg-black/20 transition-all hover:bg-black/35"
          >
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xl transition-transform group-hover/play:scale-110 group-active/play:scale-95">
              <Play className="ml-1 h-8 w-8 fill-current" />
            </div>
          </button>
        ) : null}

        {/* Nút Phát lại ở giữa khi phát xong */}
        {isEnded && !loading && !error ? (
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.blur();
              togglePlay();
            }}
            aria-label="Phát lại"
            className="group/replay absolute inset-0 z-20 flex cursor-pointer items-center justify-center bg-black/30 transition-all hover:bg-black/45"
          >
            <div className="flex flex-col items-center gap-2">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xl transition-transform group-hover/replay:scale-110 group-active/replay:scale-95">
                <RotateCcw className="h-7 w-7" />
              </div>
              <span className="rounded-full bg-black/70 px-3 py-0.5 text-xs font-medium text-white">
                Phát lại
              </span>
            </div>
          </button>
        ) : null}

        {loading ? (
          <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center bg-black/60">
            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> đang xin URL phát…
            </div>
          </div>
        ) : null}

        {isBuffering && !loading ? (
          <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center bg-black/40 backdrop-blur-[1px]">
            <Loader2 className="h-8 w-8 animate-spin text-white" />
          </div>
        ) : null}

        {seekFeedback ? (
          <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center">
            <div className="animate-in fade-in zoom-in-95 rounded-full bg-black/75 px-4 py-2 font-mono text-sm font-semibold text-white shadow-xl backdrop-blur-sm duration-150">
              {seekFeedback}
            </div>
          </div>
        ) : null}

        {resumePrompt !== null && !loading && !error ? (
          <div className="absolute bottom-16 left-4 z-30 flex items-center gap-2 rounded-full bg-black/85 px-3 py-1.5 text-xs text-white shadow-xl ring-1 ring-white/15 backdrop-blur-sm">
            <span>Tiếp tục từ {formatPlayerTime(resumePrompt)}</span>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.blur();
                clearWatchProgress(recordingId);
                setResumePrompt(null);
                seekToSecondsRef.current(0);
                if (videoRef.current?.paused) togglePlay();
              }}
              className="rounded-full bg-white/15 px-2 py-0.5 text-[11px] font-medium hover:bg-white/25"
            >
              Xem từ đầu
            </button>
            <button
              type="button"
              onClick={() => setResumePrompt(null)}
              aria-label="Đóng gợi ý"
              className="text-white/60 hover:text-white"
            >
              ×
            </button>
          </div>
        ) : null}

        {!loading && !error ? (
          <div
            className={cn(
              "absolute inset-x-0 bottom-0 z-30 flex flex-col gap-1 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-4 pb-3 pt-10 text-white transition-opacity duration-200",
              showControls ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            {/* Thanh tua YouTube-style tich hop trong overlay (hoat dong ca khi Fullscreen) */}
            <div
              className="group/scrub relative flex h-5 w-full touch-none cursor-pointer items-center"
              role="slider"
              tabIndex={0}
              aria-label="Thanh thời lượng video"
              aria-valuenow={Math.round(effectivePlayedPct)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuetext={`${Math.round(effectivePlayedPct)}% đã xem, ${Math.round(bufferedPct)}% đã đệm`}
              onKeyDown={(e) => {
                const video = videoRef.current;
                if (!video) return;
                const dur = video.duration;
                if (!dur || !Number.isFinite(dur) || dur <= 0) return;
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  e.stopPropagation();
                  seekBy(-5);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  e.stopPropagation();
                  seekBy(5);
                } else if (e.key === "Home") {
                  e.preventDefault();
                  e.stopPropagation();
                  seekToSecondsRef.current(0);
                  revealControls();
                } else if (e.key === "End") {
                  e.preventDefault();
                  e.stopPropagation();
                  seekToSecondsRef.current(dur);
                  revealControls();
                }
              }}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const xPct = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                const dur = videoRef.current?.duration;
                if (dur && Number.isFinite(dur) && dur > 0) {
                  setHoverPreview({ time: xPct * dur, xPct: xPct * 100 });
                }
              }}
              onMouseLeave={() => {
                cancelHoverSeekHintRef.current();
                if (!isScrubbing) setHoverPreview(null);
              }}
              onPointerDown={(e) => {
                const video = videoRef.current;
                if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                const target = ratio * video.duration;
                cancelHoverSeekHintRef.current();
                pendingSeekRef.current = target;
                isScrubbingRef.current = true;
                setIsScrubbing(true);
                setScrubPct(ratio * 100);
                if (timeDisplayRef.current) {
                  timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
                }
                setHoverPreview({ time: target, xPct: ratio * 100 });
                sendSeekHintRef.current(target, true);
                revealControls();
              }}
              onPointerMove={(e) => {
                const video = videoRef.current;
                if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
                const rect = e.currentTarget.getBoundingClientRect();
                const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                const target = ratio * video.duration;
                setHoverPreview({ time: target, xPct: ratio * 100 });
                if (!isScrubbing && e.buttons === 0) {
                  if (e.pointerType === "mouse") {
                    scheduleHoverSeekHintRef.current(target);
                  }
                  return;
                }
                cancelHoverSeekHintRef.current();
                pendingSeekRef.current = target;
                isScrubbingRef.current = true;
                setIsScrubbing(true);
                setScrubPct(ratio * 100);
                if (timeDisplayRef.current) {
                  timeDisplayRef.current.textContent = formatPlayerTime(Math.floor(target));
                }
                sendSeekHintRef.current(target, false);
                revealControls();
              }}
              onPointerUp={(e) => {
                const video = videoRef.current;
                const rect = e.currentTarget.getBoundingClientRect();
                isScrubbingRef.current = false;
                if (video && Number.isFinite(video.duration) && video.duration > 0) {
                  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
                  const target = pendingSeekRef.current ?? ratio * video.duration;
                  seekToSecondsRef.current(target);
                }
                pendingSeekRef.current = null;
                setIsScrubbing(false);
                setScrubPct(null);
                if (e.pointerType !== "mouse") {
                  setHoverPreview(null);
                }
                revealControls();
              }}
              onPointerCancel={(e) => {
                cancelHoverSeekHintRef.current();
                isScrubbingRef.current = false;
                pendingSeekRef.current = null;
                setIsScrubbing(false);
                setScrubPct(null);
                if (timeDisplayRef.current) {
                  timeDisplayRef.current.textContent = formatPlayerTime(currentTimeRef.current);
                }
                if (e.pointerType !== "mouse") {
                  setHoverPreview(null);
                }
              }}
            >
              <div
                className={cn(
                  "relative w-full rounded-full bg-white/25 transition-[height] duration-150",
                  isScrubbing ? "h-1.5" : "h-1 group-hover/scrub:h-1.5",
                )}
              >
                {duration > 0 && audioOnlyRanges.length > 0
                  ? audioOnlyRanges.map((range) => {
                      const leftPct = Math.max(0, Math.min(100, (range.start / duration) * 100));
                      const rightPct = Math.max(
                        leftPct,
                        Math.min(100, (range.end / duration) * 100),
                      );
                      const widthPct = rightPct - leftPct;
                      if (widthPct <= 0) return null;
                      return (
                        <div
                          key={`${range.start}-${range.end}`}
                          title="Đoạn chỉ có âm thanh"
                          className="pointer-events-none absolute inset-y-0 rounded-full bg-amber-400/60"
                          style={{
                            left: `${leftPct.toFixed(2)}%`,
                            width: `${widthPct.toFixed(2)}%`,
                          }}
                        />
                      );
                    })
                  : null}
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-white/35"
                  style={{ width: `${bufferedPct.toFixed(1)}%` }}
                />
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-primary"
                  style={{ width: `${effectivePlayedPct.toFixed(2)}%` }}
                />
                <div
                  className={cn(
                    "pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary shadow ring-2 ring-white/90 transition-transform duration-150",
                    isScrubbing
                      ? "scale-125 opacity-100"
                      : "scale-75 opacity-0 group-hover/scrub:scale-100 group-hover/scrub:opacity-100",
                  )}
                  style={{ left: `${effectivePlayedPct.toFixed(2)}%` }}
                />
              </div>

              {(() => {
                if (!hoverPreview) return null;
                const hoverCue = story ? storyCueForTime(story.cues, hoverPreview.time) : null;
                const hoverImg = hoverCue?.baseUrl || posterUrl || null;
                const spriteCue =
                  hoverCue && hoverCue.x !== null && hoverCue.y !== null ? hoverCue : null;
                const canCrop = spriteCue && story?.sheet && spriteCue.w > 0 && spriteCue.h > 0;
                const scale = canCrop ? 112 / (spriteCue?.w ?? 160) : 1;
                const clampedLeftPct = clampTooltipPct(hoverPreview.xPct);
                const hoverIsAudio =
                  audioOnlyRanges.length > 0 &&
                  trackModeAtTime(audioOnlyRanges, hoverPreview.time) === "audio";
                return (
                  <div
                    className="pointer-events-none absolute bottom-6 z-10 w-28 -translate-x-1/2 overflow-hidden rounded-md border border-border bg-black shadow-xl"
                    style={{ left: `${clampedLeftPct.toFixed(1)}%` }}
                  >
                    {canCrop && spriteCue && story?.sheet ? (
                      <div
                        role="img"
                        aria-label=""
                        style={{
                          width: 112,
                          height: spriteCue.h * scale,
                          backgroundImage: `url("${encodeURI(spriteCue.baseUrl).replace(/"/g, "%22")}")`,
                          backgroundSize: `${story.sheet.width * scale}px ${story.sheet.height * scale}px`,
                          backgroundPosition: `-${(spriteCue.x ?? 0) * scale}px -${(spriteCue.y ?? 0) * scale}px`,
                          backgroundRepeat: "no-repeat",
                        }}
                      />
                    ) : hoverImg ? (
                      <img
                        src={hoverImg}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="aspect-video w-full object-cover"
                      />
                    ) : null}
                    {hoverIsAudio ? (
                      <div className="bg-amber-400/95 px-1.5 py-0.5 text-center text-[9px] font-semibold text-black">
                        Chỉ âm thanh
                      </div>
                    ) : null}
                    <div className="bg-black/85 px-1.5 py-0.5 text-center font-mono text-[10px] text-white tabular-nums">
                      {formatPlayerTime(hoverPreview.time)}
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={(event) => {
                  event.currentTarget.blur();
                  togglePlay();
                }}
                aria-label={isPlaying ? "Tạm dừng" : "Phát video"}
                className="rounded-full p-1.5 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {isPlaying ? (
                  <Pause className="h-5 w-5 fill-current" />
                ) : (
                  <Play className="h-5 w-5 fill-current" />
                )}
              </button>
              <span className="min-w-[5.5rem] font-mono text-xs tabular-nums">
                <span ref={timeDisplayRef}>0:00</span> / {formatPlayerTime(duration)}
              </span>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  onClick={(event) => {
                    event.currentTarget.blur();
                    applyMuted(!mutedRef.current);
                    revealControls();
                  }}
                  aria-label={isMuted ? "Bật âm thanh" : "Tắt tiếng"}
                  className="rounded-full p-1.5 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  {isMuted || volume === 0 ? (
                    <VolumeX className="h-5 w-5" />
                  ) : (
                    <Volume2 className="h-5 w-5" />
                  )}
                </button>
                <input
                  aria-label="Âm lượng"
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={(event) => {
                    applyVolume(Number(event.currentTarget.value));
                    revealControls();
                  }}
                  className="h-1 w-16 cursor-pointer accent-primary"
                />
                <select
                  aria-label="Tốc độ phát"
                  value={playbackRate}
                  onChange={(event) => {
                    applyPlaybackRate(Number(event.currentTarget.value));
                    event.currentTarget.blur();
                    revealControls();
                  }}
                  className="h-8 rounded bg-black/45 px-1.5 text-xs text-white outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-primary"
                >
                  {PLAYER_PLAYBACK_RATES.map((rate) => (
                    <option key={rate} value={rate} className="bg-black text-white">
                      {rate === 1 ? "Tốc độ" : `${rate}×`}
                    </option>
                  ))}
                </select>
                {pipSupported && !isAudioOnly ? (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.currentTarget.blur();
                      togglePip();
                    }}
                    aria-label={isPip ? "Thoát Hình trong hình" : "Hình trong hình (I)"}
                    title={isPip ? "Thoát Hình trong hình" : "Hình trong hình (I)"}
                    className={cn(
                      "rounded-full p-1.5 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary",
                      isPip && "text-primary",
                    )}
                  >
                    <PictureInPicture2 className="h-4 w-4" />
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={(event) => {
                    event.currentTarget.blur();
                    toggleFullscreen();
                  }}
                  aria-label={isFullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"}
                  className="rounded-full p-1.5 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                >
                  {isFullscreen ? (
                    <Minimize className="h-5 w-5" />
                  ) : (
                    <Maximize className="h-5 w-5" />
                  )}
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="absolute inset-0 z-40 grid place-items-center bg-black/80 px-6 text-center">
            <div>
              <AlertTriangle className="mx-auto h-5 w-5 text-destructive" />
              <div className="mt-2 text-xs text-destructive">{error}</div>
              <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                GET /api/v1/recordings/{recordingId}/playback
              </div>
              <button
                type="button"
                disabled={retrying}
                onClick={() => retryPlayback()}
                className="mt-3 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {retrying ? "Đang thử…" : "Thử lại"}
              </button>
              {canSkipFailedSegment && failedSegmentEndRef.current !== null ? (
                <button
                  type="button"
                  disabled={retrying}
                  onClick={() => {
                    const skipTo = failedSegmentEndRef.current;
                    if (skipTo !== null) retryPlayback(skipTo, true);
                  }}
                  className="ml-2 mt-3 rounded-full border border-white/30 px-4 py-1.5 text-xs font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Bỏ qua đoạn lỗi
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {!isFullscreen ? (
        <div className="flex items-center justify-between border-t border-border/40 bg-muted/20 px-3 py-1.5 text-[11px] text-muted-foreground">
          <div className="flex flex-wrap items-center gap-3 font-mono">
            <span>
              <kbd className="rounded border bg-muted px-1">←</kbd>{" "}
              <kbd className="rounded border bg-muted px-1">→</kbd> tua 5s
            </span>
            <span>
              <kbd className="rounded border bg-muted px-1">J</kbd>{" "}
              <kbd className="rounded border bg-muted px-1">L</kbd> tua 10s
            </span>
            <span>
              <kbd className="rounded border bg-muted px-1">0-9</kbd> nhảy %
            </span>
            <span>
              <kbd className="rounded border bg-muted px-1">Space</kbd> dừng/phát
            </span>
            <span>
              <kbd className="rounded border bg-muted px-1">↑</kbd>{" "}
              <kbd className="rounded border bg-muted px-1">↓</kbd> âm lượng
            </span>
            <span>
              <kbd className="rounded border bg-muted px-1">F</kbd> toàn màn hình
            </span>
            {pipSupported ? (
              <span>
                <kbd className="rounded border bg-muted px-1">I</kbd> PiP
              </span>
            ) : null}
            <span>
              <kbd className="rounded border bg-muted px-1">M</kbd> tắt tiếng
            </span>
          </div>
          <div className="flex items-center gap-2 font-mono">
            {bufferedPct > 0 ? (
              <span title="Phan tram video da dem vao buffer">buf {bufferedPct.toFixed(0)}%</span>
            ) : null}
            {ttffMs !== null ? (
              <span
                title="Time-to-First-Frame: tu luc mo player hoac bam Phat den frame dau tien"
                className={ttffMs < 1000 ? "text-success" : "text-warn"}
              >
                TTFF {(ttffMs / 1000).toFixed(2)}s
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { api, apiUrl, describeApiError } from "@/lib/api-client";
import {
  detectCodecTrackMode,
  detectFragTrackMode,
  fragCoversTime,
  shouldSwitchTrackMode,
  type BufferCodecsLike,
  type ElementaryStreamsLike,
  type MediaTrackMode,
} from "@/lib/hls-track-mode";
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
  className,
}: {
  recordingId: string;
  poster?: string | null;
  initialSource?: { url: string; format?: string } | null;
  /** URL WebVTT storyboard (/recordings/{id}/storyboard.vtt). Co thi hover timeline hien preview. */
  storyboardUrl?: string | null;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);
  const loadStartRef = useRef<number>(0);
  // Keep the progress thumb responsive on long recordings without rendering
  // on every timeupdate tick; buffered range changes much less frequently.
  const playedRef = useRef(0);
  const bufferedRef = useRef(0);
  const [source, setSource] = useState<PlaybackSource | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isAudioOnly, setIsAudioOnly] = useState(false);
  // Thanh buffer that (YouTube-style): % da dem (buffered) + % da xem (played).
  const [bufferedPct, setBufferedPct] = useState(0);
  const [playedPct, setPlayedPct] = useState(0);
  // Time-to-First-Frame: tu luc co source den event `playing` dau tien.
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
  // chỉ tồn tại trước lần phát đầu (sau đó native controls đảm nhiệm play/pause),
  // nhờ đó không bao giờ có 2 nút play cùng lúc ở bất kỳ trạng thái nào.
  const [hasStarted, setHasStarted] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  // Clock display is written imperatively to a <span> ref so the once-per-second
  // timeupdate tick no longer re-renders the whole player. currentTimeRef keeps
  // the same value for the only non-display consumer (the retry fallback).
  const currentTimeRef = useRef(0);
  const timeDisplayRef = useRef<HTMLSpanElement | null>(null);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      void playerRef.current?.requestFullscreen?.();
    } else {
      void document.exitFullscreen?.();
    }
  }, []);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  // B1: xin URL phat. Thumbnail xin SONG SONG (khong doi playback) de man
  // hinh co hinh anh ngay, thay vi den thui trong khi cho manifest + segment
  // dau tien ve tu Telegram.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSource(null);
    setPosterUrl(null);
    setHasStarted(false);
    setIsPlaying(false);
    setIsAudioOnly(false);
    currentTimeRef.current = 0;
    // The clock is written imperatively (no React state); reset the DOM text
    // too, otherwise a new recording briefly shows the previous one's time.
    if (timeDisplayRef.current) timeDisplayRef.current.textContent = "0:00";
    retryPositionRef.current = null;
    recoveryPositionRef.current = null;
    failedSegmentEndRef.current = null;
    setCanSkipFailedSegment(false);
    resumeAfterRecoveryRef.current = false;
    setDuration(0);
    setPlaybackRate(1);
    setVolume(1);
    setIsMuted(false);
    setBufferedPct(0);
    setPlayedPct(0);
    playedRef.current = 0;
    bufferedRef.current = 0;
    setTtffMs(null);
    ttffDoneRef.current = false;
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
      void recordingsRepository
        .thumbnailUrl(recordingId)
        .then((thumb) => {
          if (!cancelled && thumb) setPosterUrl(thumb);
        })
        .catch(() => {});

      if (initialSource?.url) {
        setSource({ url: apiUrl(initialSource.url), format: initialSource.format ?? "mp4" });
        setLoading(false);
        return;
      }

      try {
        const res = await api.get<PlaybackSource>(`/api/v1/recordings/${recordingId}/playback`);
        if (cancelled) return;
        if (!res.data?.url) throw new Error("backend khong tra ve url");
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
  }, [recordingId, storyboardUrl, initialSource?.url, initialSource?.format]);

  // B2: gan nguon vao <video>, dung hls.js khi can.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;

    let destroyed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hls: any = null;
    let fatalRetryTimer: number | null = null;
    let watchdogTimer: number | null = null;

    const isHls = source.format === "hls" || source.url.includes(".m3u8");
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
      setIsPlaying(true);
      resumeAfterRecoveryRef.current = true;
    };
    // hls.config KHÔNG được ghi đè tại đây: nó là bản copy chốt lúc new Hls(...)
    // nên mọi mutation sau đó là vô hiệu (dead code đã bị xoá).
    const onPlaying = () => {
      setIsBuffering(false);
      seekAwaitingFrame = false;
      pendingResumeAfterSwitch = false;
      setError(null);
      failedSegmentEndRef.current = null;
      setCanSkipFailedSegment(false);
      if (!ttffDoneRef.current && loadStartRef.current) {
        ttffDoneRef.current = true;
        const elapsedMs = Math.round(performance.now() - loadStartRef.current);
        setTtffMs(elapsedMs);
        console.info("[streamkeeper.playback] first-frame", {
          recordingId,
          format: source.format,
          durationMs: elapsedMs,
        });
      }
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
      if (
        !isSwitchingTrackMode &&
        pendingModeBoundary &&
        fragCoversTime(pendingModeBoundary.start, pendingModeBoundary.end, video.currentTime)
      ) {
        switchTrackMode?.(pendingModeBoundary.targetMode, video.currentTime);
      }
    };
    const onTimeDisplay = () => {
      const next = Math.floor(video.currentTime);
      if (next === currentTimeRef.current) return;
      currentTimeRef.current = next;
      // Update only the clock text node; no React state update / full re-render.
      if (timeDisplayRef.current) timeDisplayRef.current.textContent = formatPlayerTime(next);
    };
    const onDurationChange = () => {
      if (!Number.isFinite(video.duration)) return;
      setDuration(video.duration);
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
      video.currentTime = Math.max(0, Math.min(recoveryPosition, video.duration - 0.05));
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
    let seekHintTimer: number | null = null;
    const onSeeking = () => {
      if (isSwitchingTrackMode) return;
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
        seekHintTimer = window.setTimeout(() => {
          // Gửi GIÂY trên timeline, BE tự tra segment chứa giây đó từ manifest
          // (độ dài segment 10s/20s/30s tuỳ bản ghi — FE không tự đoán nữa).
          void api
            .post(
              `/api/v1/recordings/${recordingId}/seek-hint?time_seconds=${video.currentTime.toFixed(2)}`,
            )
            .catch(() => {});
        }, 150); // Chờ kéo thanh tua ổn định ngắn, gửi hint đủ sớm để warm đích seek
      }
    };

    video.addEventListener("waiting", onWaiting);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("progress", onProgress);
    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("timeupdate", onTimeDisplay);
    video.addEventListener("loadedmetadata", onDurationChange);
    video.addEventListener("durationchange", onDurationChange);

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
            });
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
            if (!destroyed) {
              mountHls(targetTime, shouldResume);
            }
          };

          mountHls(0, false);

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
      if (fatalRetryTimer) window.clearTimeout(fatalRetryTimer);
      if (watchdogTimer !== null) window.clearInterval(watchdogTimer);
      if (seekHintTimer) window.clearTimeout(seekHintTimer);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("progress", onProgress);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("timeupdate", onTimeDisplay);
      video.removeEventListener("loadedmetadata", onDurationChange);
      video.removeEventListener("durationchange", onDurationChange);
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

  const [seekFeedback, setSeekFeedback] = useState<string | null>(null);
  const seekTimerRef = useRef<number | null>(null);

  const showSeekFeedback = (text: string) => {
    if (seekTimerRef.current) window.clearTimeout(seekTimerRef.current);
    setSeekFeedback(text);
    seekTimerRef.current = window.setTimeout(() => setSeekFeedback(null), 700);
  };

  // Keyboard shortcuts cho trải nghiệm tua & xem video chuẩn YouTube / Netflix
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = document.activeElement;
      const targetEl = e.target as HTMLElement | null;
      const isInteractiveTarget =
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement ||
        activeEl instanceof HTMLButtonElement ||
        (activeEl as HTMLElement | null)?.isContentEditable ||
        targetEl?.tagName === "INPUT" ||
        targetEl?.tagName === "TEXTAREA" ||
        targetEl?.tagName === "SELECT" ||
        targetEl?.tagName === "BUTTON" ||
        targetEl?.isContentEditable;
      if (isInteractiveTarget) return;

      const video = videoRef.current;
      if (!video) return;

      switch (e.code) {
        case "Space":
        case "KeyK":
          e.preventDefault();
          if (video.paused) {
            void video.play();
            showSeekFeedback("Phát");
          } else {
            resumeAfterRecoveryRef.current = false;
            video.pause();
            showSeekFeedback("Tạm dừng");
          }
          break;
        case "ArrowLeft":
          e.preventDefault();
          video.currentTime = Math.max(0, video.currentTime - 5);
          showSeekFeedback("-5s");
          break;
        case "ArrowRight":
          e.preventDefault();
          video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 5);
          showSeekFeedback("+5s");
          break;
        case "KeyJ":
          e.preventDefault();
          video.currentTime = Math.max(0, video.currentTime - 10);
          showSeekFeedback("-10s");
          break;
        case "KeyL":
          e.preventDefault();
          video.currentTime = Math.min(video.duration || Infinity, video.currentTime + 10);
          showSeekFeedback("+10s");
          break;
        case "KeyF":
          e.preventDefault();
          toggleFullscreen();
          break;
        case "KeyM":
          e.preventDefault();
          video.muted = !video.muted;
          setIsMuted(video.muted);
          showSeekFeedback(video.muted ? "Tắt tiếng" : "Bật tiếng");
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [toggleFullscreen]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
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
      showSeekFeedback("Phát");
    } else {
      resumeAfterRecoveryRef.current = false;
      video.pause();
      showSeekFeedback("Tạm dừng");
    }
  };

  const retryPlayback = (position?: number, resume = false) => {
    if (retrying) return;
    if (position !== undefined) {
      retryPositionRef.current = position;
    } else if (retryPositionRef.current === null) {
      const video = videoRef.current;
      retryPositionRef.current =
        video && Number.isFinite(video.currentTime) ? video.currentTime : currentTimeRef.current;
    }
    resumeAfterRecoveryRef.current = resume || resumeAfterRecoveryRef.current || isPlaying;
    setRetrying(true);
    setError(null);
    setLoading(true);
    ttffDoneRef.current = false;
    loadStartRef.current = typeof performance !== "undefined" ? performance.now() : 0;
    void recordingsRepository
      .playback(recordingId)
      .then((pb) => {
        const url = (pb as { url?: string })?.url;
        if (!url) {
          setError("Backend không trả về URL phát.");
          return;
        }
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

  return (
    <div ref={playerRef} className="group relative flex w-full flex-col overflow-hidden">
      <div
        className={cn(
          "group relative aspect-video w-full overflow-hidden bg-black flex items-center justify-center",
          className,
        )}
        style={{ aspectRatio: "16 / 9" }}
      >
        <video
          ref={videoRef}
          controls={false}
          playsInline
          preload="metadata"
          poster={poster ?? posterUrl ?? undefined}
          onClick={togglePlay}
          onDoubleClick={toggleFullscreen}
          className="h-full w-full max-h-full max-w-full object-contain bg-black m-auto block"
        />

        {/* Nút Play to nổi bật ở giữa — CHỈ trước lần phát đầu tiên */}
        {!hasStarted && !loading && !error ? (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="Phát video"
            className="absolute inset-0 flex items-center justify-center bg-black/20 transition-all hover:bg-black/35 group cursor-pointer"
          >
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xl transition-transform group-hover:scale-110 group-active:scale-95">
              <Play className="h-8 w-8 fill-current ml-1" />
            </div>
          </button>
        ) : null}

        {!loading && !error ? (
          <div
            className={cn(
              "absolute inset-x-0 bottom-0 z-20 flex items-center gap-3 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-4 pb-3 pt-9 text-white transition-opacity",
              isPlaying
                ? "opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                : "opacity-100",
            )}
          >
            <button
              type="button"
              onClick={togglePlay}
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
                onClick={() => {
                  const video = videoRef.current;
                  if (!video) return;
                  video.muted = !video.muted;
                  setIsMuted(video.muted);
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
                value={volume}
                onChange={(event) => {
                  const next = Number(event.currentTarget.value);
                  const video = videoRef.current;
                  if (!video) return;
                  video.volume = next;
                  video.muted = next === 0;
                  setVolume(next);
                  setIsMuted(video.muted);
                }}
                className="h-1 w-16 cursor-pointer accent-primary"
              />
              <select
                aria-label="Tốc độ phát"
                value={playbackRate}
                onChange={(event) => {
                  const next = Number(event.currentTarget.value);
                  if (videoRef.current) videoRef.current.playbackRate = next;
                  setPlaybackRate(next);
                }}
                className="h-8 rounded bg-black/45 px-1.5 text-xs text-white outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-primary"
              >
                {[0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => (
                  <option key={rate} value={rate} className="bg-black text-white">
                    {rate === 1 ? "Tốc độ" : `${rate}×`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? "Thoát toàn màn hình" : "Toàn màn hình"}
                className="rounded-full p-1.5 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                {isFullscreen ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
              </button>
            </div>
          </div>
        ) : null}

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

        {loading ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/60">
            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> đang xin URL phát…
            </div>
          </div>
        ) : null}

        {isBuffering && !loading ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/40 backdrop-blur-[1px]">
            <Loader2 className="h-8 w-8 animate-spin text-white" />
          </div>
        ) : null}

        {seekFeedback ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center">
            <div className="animate-in fade-in zoom-in-95 duration-150 rounded-full bg-black/75 px-4 py-2 font-mono text-sm font-semibold text-white shadow-xl backdrop-blur-sm">
              {seekFeedback}
            </div>
          </div>
        ) : null}

        {error ? (
          <div className="absolute inset-0 grid place-items-center bg-black/80 px-6 text-center">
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

      {/* Thanh buffer that YouTube-style: xam = da dem (buffered), mau = da xem.
          Bo sung cho native controls (khong thay the): nhin la biet tua co ket
          khong ma khong can mo DevTools. Hover hien scrubbing preview. */}
      <div
        className="relative h-1.5 w-full touch-none cursor-pointer bg-muted/40 transition-[height] hover:h-2.5 focus-visible:h-2.5"
        role="slider"
        tabIndex={0}
        aria-label="Tien do dem"
        aria-valuenow={Math.round(playedPct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${Math.round(playedPct)}% da xem, ${Math.round(bufferedPct)}% da dem`}
        onKeyDown={(e) => {
          const video = videoRef.current;
          if (!video) return;
          const dur = video.duration;
          if (!dur || !Number.isFinite(dur) || dur <= 0) return;
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            video.currentTime = Math.max(0, video.currentTime - 5);
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            video.currentTime = Math.min(dur, video.currentTime + 5);
          } else if (e.key === "Home") {
            e.preventDefault();
            video.currentTime = 0;
          } else if (e.key === "End") {
            e.preventDefault();
            video.currentTime = dur;
          }
        }}
        onMouseMove={(e) => {
          const el = e.currentTarget;
          const rect = el.getBoundingClientRect();
          const xPct = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          const video = videoRef.current;
          const dur = video?.duration;
          if (dur && Number.isFinite(dur) && dur > 0) {
            setHoverPreview({ time: xPct * dur, xPct: xPct * 100 });
          }
        }}
        onMouseLeave={() => setHoverPreview(null)}
        onPointerDown={(e) => {
          const video = videoRef.current;
          if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          pendingSeekRef.current = ratio * video.duration;
          setHoverPreview({ time: pendingSeekRef.current, xPct: ratio * 100 });
        }}
        onPointerMove={(e) => {
          if (e.buttons === 0) return;
          const video = videoRef.current;
          if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          pendingSeekRef.current = ratio * video.duration;
          setHoverPreview({ time: pendingSeekRef.current, xPct: ratio * 100 });
        }}
        onPointerUp={(e) => {
          const video = videoRef.current;
          const rect = e.currentTarget.getBoundingClientRect();
          if (video && Number.isFinite(video.duration) && video.duration > 0) {
            const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
            video.currentTime = pendingSeekRef.current ?? ratio * video.duration;
          }
          pendingSeekRef.current = null;
        }}
        onPointerCancel={() => {
          pendingSeekRef.current = null;
        }}
      >
        <div
          className="absolute inset-y-0 left-0 bg-muted-foreground/30"
          style={{ width: `${bufferedPct.toFixed(1)}%` }}
        />
        <div
          className="absolute inset-y-0 left-0 bg-primary"
          style={{ width: `${playedPct.toFixed(1)}%` }}
        />
        {(() => {
          if (!hoverPreview) return null;
          const hoverCue = story ? storyCueForTime(story.cues, hoverPreview.time) : null;
          const hoverImg = hoverCue?.baseUrl || poster || posterUrl || null;
          const spriteCue =
            hoverCue && hoverCue.x !== null && hoverCue.y !== null ? hoverCue : null;
          const canCrop = spriteCue && story?.sheet && spriteCue.w > 0 && spriteCue.h > 0;
          const scale = canCrop ? 112 / (spriteCue?.w ?? 160) : 1;
          return (
            <div
              className="pointer-events-none absolute bottom-3 z-10 w-28 -translate-x-1/2 overflow-hidden rounded-md border border-border bg-black shadow-xl"
              style={{ left: `${hoverPreview.xPct.toFixed(1)}%` }}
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
              <div className="bg-black/85 px-1.5 py-0.5 text-center font-mono text-[10px] text-white">
                {Math.floor(hoverPreview.time / 60)}:
                {String(Math.floor(hoverPreview.time % 60)).padStart(2, "0")}
              </div>
            </div>
          );
        })()}
      </div>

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
            <kbd className="rounded border bg-muted px-1">Space</kbd> dừng/phát
          </span>
          <span>
            <kbd className="rounded border bg-muted px-1">F</kbd> toàn màn hình
          </span>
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
              title="Time-to-First-Frame: tu luc mo player den frame dau tien"
              className={ttffMs < 1000 ? "text-success" : "text-warn"}
            >
              TTFF {(ttffMs / 1000).toFixed(2)}s
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

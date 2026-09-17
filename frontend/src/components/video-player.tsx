import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2, Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, apiUrl, describeApiError } from "@/lib/api-client";
import { recordingsRepository } from "@/lib/repositories";

type PlaybackSource = { url: string; format: string };

const hlsModulePromise = typeof window !== "undefined" ? import("hls.js") : null;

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
  className,
}: {
  recordingId: string;
  poster?: string | null;
  initialSource?: { url: string; format?: string } | null;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [source, setSource] = useState<PlaybackSource | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isBuffering, setIsBuffering] = useState(false);
  // Chặn spam click nút "Thử lại": mỗi click là 1 request playback mới.
  const [retrying, setRetrying] = useState(false);
  // true ngay sau lần phát ĐẦU TIÊN và giữ nguyên: overlay play giữa màn hình
  // chỉ tồn tại trước lần phát đầu (sau đó native controls đảm nhiệm play/pause),
  // nhờ đó không bao giờ có 2 nút play cùng lúc ở bất kỳ trạng thái nào.
  const [hasStarted, setHasStarted] = useState(false);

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
  }, [recordingId, initialSource?.url, initialSource?.format]);

  // B2: gan nguon vao <video>, dung hls.js khi can.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;

    let destroyed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hls: any = null;

    const isHls = source.format === "hls" || source.url.includes(".m3u8");

    const onWaiting = () => setIsBuffering(true);
    const onPlay = () => setHasStarted(true);
    // hls.config KHÔNG được ghi đè tại đây: nó là bản copy chốt lúc new Hls(...)
    // nên mọi mutation sau đó là vô hiệu (dead code đã bị xoá).
    const onPlaying = () => setIsBuffering(false);
    const onSeeked = () => setIsBuffering(false);
    const onCanPlay = () => setIsBuffering(false);
    const onPause = () => setIsBuffering(false);

    // YouTube-style seek-ahead prefetch: khi user tua, gửi hint đến backend
    // để chủ động tải trước segment xung quanh vị trí seek vào cache đĩa.
    let seekHintTimer: number | null = null;
    const onSeeking = () => {
      setIsBuffering(true);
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
        }, 1000); // Debounce 1s để tránh spam khi user kéo thanh tua liên tục
      }
    };

    video.addEventListener("waiting", onWaiting);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("play", onPlay);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("pause", onPause);

    if (!isHls || video.canPlayType("application/vnd.apple.mpegurl")) {
      // Phat truc tiep MP4 hoac Safari/iOS native HLS
      video.src = source.url;
    } else {
      void (async () => {
        try {
          const mod = await hlsModulePromise!;
          const Hls = mod.default;
          if (destroyed) return;
          if (!Hls.isSupported()) {
            setError("Trình duyệt này không hỗ trợ phát HLS.");
            return;
          }
          hls = new Hls({
            // Segment nam tren Telegram: toi uu timeout de fail-fast va retry ngay
            manifestLoadingTimeOut: 10_000,
            fragLoadingTimeOut: 30_000,
            enableWorker: true,
            lowLatencyMode: false,
            // Cho phep demux tung phan ngay khi chunk 64KB dang truyen ve -> co frame phat ngay!
            progressive: true,
            // Giu ~2 phut buffer da xem trong RAM: tua nguoc gan day van phat tuc thi,
            // ma khong ngam 20 phut video da xem trong bo nho may nguoi dung.
            backBufferLength: 120,
            // YouTube-style Adaptive Buffer Pacing:
            // Khong tai o at 2-5 phut buffer lam nghen bang thong va gay lag khi mo/tua.
            // Ban dau chi dem 15s (1-2 segment) de tap trung 100% toc do tai frame phat NGAY!
            maxBufferLength: 15,
            maxMaxBufferLength: 30,
            maxBufferSize: 60 * 1000 * 1000, // 60MB RAM ceiling
            startFragPrefetch: true,
            // Uoc luong bang thong 5Mbps giup hls.js tai aggressive ngay tu dau
            abrEwmaDefaultEstimate: 5_000_000,
            // Bo qua khoang trong nho <= 0.5s giua cac segment, khong bi dung "Dang dem video..."
            maxBufferHole: 0.5,
            // Giam do tre tim fragment khi tua video (tua nhanh, khong bi do)
            maxFragLookUpTolerance: 0.1,
            fragLoadingMaxRetry: 3,
            fragLoadingRetryDelay: 300,
          });

          // Tu phuc hoi loi mang va media de video khong bi ngat dot ngot
          let netErrors = 0;
          type HlsErrorPayload = {
            fatal?: boolean;
            type?: string;
            details?: string;
            response?: { code?: number };
          };
          let mediaErrors = 0;
          hls.on(Hls.Events.ERROR, (_evt: unknown, data: HlsErrorPayload) => {
            console.error("[HLS Error]", data);
            if (!data?.fatal) return;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              netErrors++;
              const status = data.response?.code;
              if (status === 403 || status === 404 || status === 500 || netErrors > 3) {
                setError(
                  `Lỗi tải dữ liệu video (${status || "Network"}): ${data.details ?? "Không tải được manifest hoặc segment"}. Link ký có thể đã hết hạn — bấm Thử lại để xin URL mới.`,
                );
                try {
                  hls.destroy();
                } catch (err) {
                  void err;
                }
                return;
              }
              // Thu ket noi lai va tiep tuc load segment
              hls.startLoad();
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              // recover 1-2 lần, quá N lần thì destroy có hướng dẫn thay vì kẹt.
              mediaErrors++;
              if (mediaErrors <= 2) {
                hls.recoverMediaError();
              } else {
                setError(
                  `Lỗi giải mã video (${data.details ?? "media error"}): đã thử phục hồi ${mediaErrors} lần. Bấm Thử lại.`,
                );
                try {
                  hls.destroy();
                } catch (err) {
                  void err;
                }
              }
            } else {
              setError(`Lỗi phát HLS: ${data.details ?? "unknown"}`);
              try {
                hls.destroy();
              } catch (err) {
                void err;
              }
            }
          });
          hls.loadSource(source.url);
          hls.attachMedia(video);
        } catch {
          if (!destroyed) setError("Khong nap duoc hls.js (chay `npm install` sau khi cap nhat).");
        }
      })();
    }

    return () => {
      destroyed = true;
      if (seekHintTimer) window.clearTimeout(seekHintTimer);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("seeking", onSeeking);
      video.removeEventListener("play", onPlay);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("canplay", onCanPlay);
      video.removeEventListener("pause", onPause);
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
      const activeEl = document.activeElement;
      const isInput =
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement ||
        (activeEl as HTMLElement)?.isContentEditable;
      if (isInput) return;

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
          if (!document.fullscreenElement) {
            void video.requestFullscreen?.();
          } else {
            void document.exitFullscreen?.();
          }
          break;
        case "KeyM":
          e.preventDefault();
          video.muted = !video.muted;
          showSeekFeedback(video.muted ? "Tắt tiếng" : "Bật tiếng");
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      void video.play().catch((err) => {
        console.warn("Play failed:", err);
      });
      showSeekFeedback("Phát");
    } else {
      video.pause();
      showSeekFeedback("Tạm dừng");
    }
  };

  return (
    <div className="flex flex-col w-full overflow-hidden">
      <div
        className={cn(
          "relative aspect-video w-full overflow-hidden bg-black flex items-center justify-center",
          className,
        )}
        style={{ aspectRatio: "16 / 9" }}
      >
        <video
          ref={videoRef}
          // Trước lần phát đầu: ẩn native controls để chỉ có overlay play duy nhất.
          // Sau khi đã phát: native controls đảm nhiệm play/pause/tua (không overlay).
          controls={hasStarted || undefined}
          playsInline
          preload="auto"
          poster={poster ?? posterUrl ?? undefined}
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

        {loading ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/60">
            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> đang xin URL phát…
            </div>
          </div>
        ) : null}

        {isBuffering && !loading ? (
          <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/40 backdrop-blur-[1px]">
            <div className="flex items-center gap-2 rounded-full bg-background/90 px-3.5 py-1.5 font-mono text-xs text-foreground shadow-md backdrop-blur-md">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
              <span>Đang đệm video…</span>
            </div>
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
                onClick={() => {
                  if (retrying) return;
                  setRetrying(true);
                  setError(null);
                  setLoading(true);
                  // Xin playback mới (link ký mới) rồi phát lại từ đầu.
                  void recordingsRepository
                    .playback(recordingId)
                    .then((pb) => {
                      const url = (pb as { url?: string })?.url;
                      if (url)
                        setSource({
                          url: apiUrl(url),
                          format: (pb as { format?: string }).format ?? "mp4",
                        });
                      else setError("Backend không trả về URL phát.");
                    })
                    .catch((err) => {
                      const described = describeApiError(err);
                      setError(`${described.title}: ${described.message}`);
                    })
                    .finally(() => {
                      setLoading(false);
                      setRetrying(false);
                    });
                }}
                className="mt-3 rounded-full bg-primary px-4 py-1.5 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {retrying ? "Đang thử…" : "Thử lại"}
              </button>
            </div>
          </div>
        ) : null}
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
      </div>
    </div>
  );
}

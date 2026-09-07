import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { api, apiUrl, describeApiError } from "@/lib/api-client";
import { recordingsRepository } from "@/lib/repositories";

type PlaybackSource = { url: string; format: string };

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
  className,
}: {
  recordingId: string;
  poster?: string | null;
  className?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [source, setSource] = useState<PlaybackSource | null>(null);
  const [posterUrl, setPosterUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [isBuffering, setIsBuffering] = useState(false);

  // B1: xin URL phat. Thumbnail xin SONG SONG (khong doi playback) de man
  // hinh co hinh anh ngay, thay vi den thui trong khi cho manifest + segment
  // dau tien ve tu Telegram.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSource(null);
    setPosterUrl(null);

    void (async () => {
      void recordingsRepository
        .thumbnailUrl(recordingId)
        .then((thumb) => {
          if (!cancelled && thumb) setPosterUrl(thumb);
        })
        .catch(() => {});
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
  }, [recordingId]);

  // B2: gan nguon vao <video>, dung hls.js khi can.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;

    let destroyed = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let hls: any = null;

    const onWaiting = () => setIsBuffering(true);
    const onSeeking = () => setIsBuffering(true);
    const onPlaying = () => setIsBuffering(false);
    const onSeeked = () => setIsBuffering(false);
    const onCanPlay = () => setIsBuffering(false);
    const onPause = () => setIsBuffering(false);

    video.addEventListener("waiting", onWaiting);
    video.addEventListener("seeking", onSeeking);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("canplay", onCanPlay);
    video.addEventListener("pause", onPause);

    const isHls = source.format === "hls" || source.url.includes(".m3u8");
    if (!isHls || video.canPlayType("application/vnd.apple.mpegurl")) {
      // Phat truc tiep MP4 hoac Safari/iOS native HLS
      video.src = source.url;
    } else {
      void (async () => {
        try {
          const mod = await import("hls.js");
          const Hls = mod.default;
          if (destroyed) return;
          if (!Hls.isSupported()) {
            setError("Trinh duyet nay khong ho tro phat HLS.");
            return;
          }
          hls = new Hls({
            // Segment nam tren Telegram, doi lau hon mac dinh mot chut.
            manifestLoadingTimeOut: 20_000,
            fragLoadingTimeOut: 60_000,
            enableWorker: true,
            lowLatencyMode: false,
            // Cho phep demux tung phan ngay khi chunk dang ve, khong cho 100% segment
            progressive: true,
            // Giu nguyen 20 phut (1200s) buffer da xem trong RAM: tua nguoc la phat tuc thi 0ms
            backBufferLength: 1200,
            // Dem truoc 2 phut (120s) toi da 5 phut (300s) de tua toi nhanh gon
            maxBufferLength: 120,
            maxMaxBufferLength: 300,
            startFragPrefetch: true,
            abrEwmaDefaultEstimate: 2_000_000,
          });
          hls.on(Hls.Events.ERROR, (_evt: unknown, data: { fatal?: boolean; details?: string }) => {
            if (data?.fatal) setError(`Loi phat HLS: ${data.details ?? "unknown"}`);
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
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("seeking", onSeeking);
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
  }, [source]);

  return (
    <div className={cn("relative aspect-video w-full bg-black", className)}>
      <video
        ref={videoRef}
        controls
        playsInline
        preload="auto"
        poster={poster ?? posterUrl ?? undefined}
        className="h-full w-full bg-black"
      />

      {loading ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/60">
          <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" /> dang xin URL phat…
          </div>
        </div>
      ) : null}

      {isBuffering && !loading ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/40 backdrop-blur-[1px]">
          <div className="flex items-center gap-2 rounded-full bg-background/80 px-3.5 py-1.5 font-mono text-xs text-foreground shadow-md backdrop-blur-md">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
            <span>Đang đệm video…</span>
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
          </div>
        </div>
      ) : null}
    </div>
  );
}

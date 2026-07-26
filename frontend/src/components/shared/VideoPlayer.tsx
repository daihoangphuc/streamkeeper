import { useEffect, useRef, useState } from "react"

/*
 * HTML5 video wrapper. Progressive MP4 plays natively; HLS takes one of three
 * routes, in this order:
 *   1. Native HLS (Safari / iOS) -- iOS Safari has no Media Source Extensions,
 *      so hls.js literally cannot run there, but the tag plays .m3u8 directly.
 *   2. hls.js, dynamically imported so it never enters the initial bundle.
 *   3. An explicit error, rather than a silently black player.
 */
export default function VideoPlayer({
  src,
  poster,
  title,
  mediaKind = "mp4",
}: {
  src: string
  poster?: string
  title?: string
  mediaKind?: "mp4" | "hls"
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video || mediaKind !== "hls") return

    setError(null)

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src
      return
    }

    let hls: { destroy: () => void } | null = null
    let cancelled = false
    let recoveries = 0

    void (async () => {
      try {
        const { default: Hls } = await import("hls.js/dist/hls.light.mjs")
        if (cancelled) return
        if (!Hls.isSupported()) {
          setError("This browser cannot play segmented recordings. Use Download instead.")
          return
        }
        const instance = new Hls({
          // Tuned for a 956 MB VPS serving a handful of viewers: buffer enough
          // to ride out a hiccup, not enough to hold a whole recording in RAM.
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          maxBufferSize: 30 * 1000 * 1000,
          backBufferLength: 30,
          enableWorker: true,
          lowLatencyMode: false,
          // A cold segment coming from the Telegram archive tier has to be
          // fetched by the server before a single byte reaches us, so the
          // default 20s timeout produces spurious fatal errors on first play.
          fragLoadingTimeOut: 60000,
          fragLoadingMaxRetry: 4,
          fragLoadingRetryDelay: 1000,
          manifestLoadingTimeOut: 30000,
        })
        hls = instance
        instance.on(Hls.Events.ERROR, (_evt: unknown, data: { fatal: boolean; type: string }) => {
          if (!data?.fatal) return
          if (recoveries >= 3) {
            setError("Playback failed repeatedly. Try reloading the page.")
            instance.destroy()
            return
          }
          recoveries += 1
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            instance.startLoad()
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            instance.recoverMediaError()
          } else {
            setError("Playback failed. Try reloading the page.")
            instance.destroy()
          }
        })
        instance.loadSource(src)
        instance.attachMedia(video)
      } catch {
        if (!cancelled) setError("Could not load the video player.")
      }
    })()

    return () => {
      cancelled = true
      // Without destroy() the loader keeps fetching segments after unmount --
      // a memory leak that also wastes VPS bandwidth.
      hls?.destroy()
    }
  }, [src, mediaKind])

  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-border bg-black">
      <video
        ref={videoRef}
        className="w-full h-auto max-h-[70vh] rounded-xl"
        controls
        playsInline
        poster={poster}
        title={title}
        src={mediaKind === "mp4" ? src : undefined}
      >
        <track kind="captions" />
        Your browser does not support the video tag.
      </video>
      {error ? (
        <p className="px-3 py-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  )
}

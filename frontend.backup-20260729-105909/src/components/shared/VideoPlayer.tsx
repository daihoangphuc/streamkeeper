import { useEffect, useRef, useState } from "react"

/*
 * HTML5 video wrapper. Progressive MP4 plays natively; HLS takes one of three
 * routes, in this order:
 *   1. Native HLS (Safari / iOS) -- iOS Safari has no Media Source Extensions,
 *      so hls.js literally cannot run there, but the tag plays .m3u8 directly.
 *   2. hls.js, dynamically imported so it never enters the initial bundle.
 *   3. An explicit error, rather than a silently black player.
 *
 * Point 3 was aspirational until a real failure proved otherwise. A recording
 * whose MPEG-TS segments were byte-perfect for ffmpeg and VLC could not be
 * appended by Chrome's MSE demuxer, and the player showed a black frame with a
 * greyed-out play button and NO message at all. Diagnosing it required opening
 * DevTools and reading video.error by hand. Three separate gaps caused that
 * silence, all fixed below:
 *
 *   a) Non-fatal hls.js errors were dropped by an early `return`. Chrome
 *      reports a failed SourceBuffer.appendBuffer as bufferAppendError, which
 *      hls.js often classifies as non-fatal, so the single most diagnostic
 *      event never reached the UI.
 *   b) The <video> element had no `error` listener, so a native MediaError --
 *      the only signal for a broken progressive MP4 -- was invisible too.
 *   c) recoverMediaError() was retried three times. A stream-parsing failure
 *      fails identically every time, and hls.js can end up stalled without
 *      emitting a further fatal error, so the "failed repeatedly" branch was
 *      unreachable and the user waited forever.
 */

// Long enough not to fire while a cold segment is still being fetched from the
// Telegram archive tier (fragLoadingTimeOut below is 60s, and the server has to
// pull the segment before a single byte reaches the browser), short enough that
// nobody stares at a black rectangle indefinitely. Parse failures do not wait
// for this: they are reported the moment the second append fails.
const STALL_TIMEOUT_MS = 45000

const DOWNLOAD_HINT = "Use the Download button to save a playable MP4 instead."

/* Shape is declared structurally rather than imported from hls.js so this file
 * does not depend on which members the light build's typings re-export. */
type HlsErrorData = {
  fatal?: boolean
  type?: string
  details?: string
  err?: { message?: string }
  error?: { message?: string }
}

const MEDIA_ERROR_NAMES: Record<number, string> = {
  1: "MEDIA_ERR_ABORTED",
  2: "MEDIA_ERR_NETWORK",
  3: "MEDIA_ERR_DECODE",
  4: "MEDIA_ERR_SRC_NOT_SUPPORTED",
}

/* Turn the <video> element's MediaError into one readable line. This is exactly
 * what previously had to be dug out of the browser console by hand. */
function describeMediaError(video: HTMLVideoElement): string | null {
  const err = video.error
  if (!err) return null
  const name = MEDIA_ERROR_NAMES[err.code] ?? `code ${err.code}`
  const message = err.message?.trim()
  return message ? `${name}: ${message}` : name
}

/* A stream-parsing failure is deterministic: the same bytes will fail to append
 * again after any amount of recovery. Recognising these lets us stop early and
 * say something useful instead of retrying in silence. */
const UNRECOVERABLE_DETAILS = new Set(["bufferAppendError", "fragParsingError", "bufferAddCodecError"])

function describeHlsError(data: HlsErrorData): string | null {
  const parts = [data?.details, data?.err?.message ?? data?.error?.message]
  const label = parts.filter((part): part is string => Boolean(part)).join(": ")
  return label || null
}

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
  const [details, setDetails] = useState<string | null>(null)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    let cancelled = false
    let reported = false
    let hls: { destroy: () => void } | null = null
    let stallTimer: ReturnType<typeof setTimeout> | null = null
    let recoveries = 0
    let appendFailures = 0
    /* Non-fatal errors are no longer discarded: they are kept so the watchdog
     * has something concrete to show if playback never starts. */
    const softErrors: string[] = []

    setError(null)
    setDetails(null)

    /* First diagnosis wins. The hls.js callback and the <video> error listener
     * can fire in either order, and the earlier one is the more specific. */
    const report = (message: string, detail?: string | null) => {
      if (reported || cancelled) return
      reported = true
      setError(message)
      setDetails(detail ?? null)
    }

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
    }

    /* readyState > 0 means at least one frame's metadata was decoded, so the
     * pipeline works and the watchdog must stand down. */
    const onLoadedData = () => clearStallTimer()

    const onNativeError = () => {
      clearStallTimer()
      report(`This recording could not be played in the browser. ${DOWNLOAD_HINT}`, describeMediaError(video))
    }

    video.addEventListener("loadeddata", onLoadedData)
    video.addEventListener("error", onNativeError)

    stallTimer = setTimeout(() => {
      if (video.readyState > 0 || video.buffered.length > 0) return
      const detail =
        describeMediaError(video) ??
        (softErrors.length > 0
          ? softErrors.slice(-3).join(" / ")
          : "no data reached the media buffer")
      report(`Playback stalled before any video loaded. ${DOWNLOAD_HINT}`, detail)
    }, STALL_TIMEOUT_MS)

    const cleanup = () => {
      cancelled = true
      clearStallTimer()
      video.removeEventListener("loadeddata", onLoadedData)
      video.removeEventListener("error", onNativeError)
      // Without destroy() the loader keeps fetching segments after unmount --
      // a memory leak that also wastes VPS bandwidth.
      hls?.destroy()
    }

    if (mediaKind !== "hls") return cleanup

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src
      return cleanup
    }

    void (async () => {
      try {
        const { default: Hls } = await import("hls.js/dist/hls.light.mjs")
        if (cancelled) return
        if (!Hls.isSupported()) {
          report(`This browser cannot play segmented recordings. ${DOWNLOAD_HINT}`)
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
        instance.on(Hls.Events.ERROR, (_evt: unknown, data: HlsErrorData) => {
          const label = describeHlsError(data)

          if (!data?.fatal) {
            if (label) softErrors.push(label)
            /* Bytes arrived but the demuxer refused them. That is never
             * transient, so surface it on the second occurrence instead of
             * letting it repeat unseen behind a black frame. */
            if (data?.details && UNRECOVERABLE_DETAILS.has(data.details)) {
              appendFailures += 1
              if (appendFailures >= 2) {
                clearStallTimer()
                report(`This recording cannot be played in this browser. ${DOWNLOAD_HINT}`, label)
                instance.destroy()
              }
            }
            return
          }

          clearStallTimer()

          if (recoveries >= 3) {
            report(`Playback failed repeatedly. ${DOWNLOAD_HINT}`, label)
            instance.destroy()
            return
          }
          recoveries += 1

          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            instance.startLoad()
          } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            if (data.details && UNRECOVERABLE_DETAILS.has(data.details)) {
              report(`This recording cannot be played in this browser. ${DOWNLOAD_HINT}`, label)
              instance.destroy()
              return
            }
            instance.recoverMediaError()
          } else {
            report(`Playback failed. ${DOWNLOAD_HINT}`, label)
            instance.destroy()
          }
        })
        instance.loadSource(src)
        instance.attachMedia(video)
      } catch {
        if (!cancelled) report("Could not load the video player.")
      }
    })()

    return cleanup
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
        <div className="px-3 py-2" role="alert">
          <p className="text-sm text-destructive">{error}</p>
          {details ? (
            <p className="mt-1 font-mono text-xs text-muted-foreground">{details}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

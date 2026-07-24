/*
 * Standard HTML5 video player wrapper replacing @vidstack/react for zero bundle bloat.
 * Fully supports play, seek, volume, fullscreen, and browser native download.
 */
export default function VideoPlayer({
  src,
  poster,
  title,
}: {
  src: string
  poster?: string
  title?: string
}) {
  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-border bg-black">
      <video
        className="w-full h-auto max-h-[70vh] rounded-xl"
        controls
        playsInline
        poster={poster}
        title={title}
        src={src}
      >
        <track kind="captions" />
        Your browser does not support the video tag.
      </video>
    </div>
  )
}

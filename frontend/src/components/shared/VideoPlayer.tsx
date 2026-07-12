import "@vidstack/react/player/styles/default/theme.css"
import "@vidstack/react/player/styles/default/layouts/video.css"
import { MediaPlayer, MediaProvider } from "@vidstack/react"
import { defaultLayoutIcons, DefaultVideoLayout } from "@vidstack/react/player/layouts/default"

/*
 * Accessible video wrapper. This module is imported lazily (React.lazy) only on
 * the recording-detail route so the Vidstack bundle never loads elsewhere.
 */
export default function VideoPlayer({ src, poster, title }: { src: string; poster?: string; title?: string }) {
  return (
    <MediaPlayer
      className="w-full overflow-hidden rounded-xl border border-border bg-black"
      title={title}
      src={src}
      crossOrigin
      playsInline
    >
      <MediaProvider>
        {poster ? <img src={poster} alt="" className="absolute inset-0 h-full w-full object-cover" /> : null}
      </MediaProvider>
      <DefaultVideoLayout icons={defaultLayoutIcons} />
    </MediaPlayer>
  )
}

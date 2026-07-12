import { useThumbnailRecording } from "@/features/recordings/hooks"
import { Skeleton } from "@/components/ui/skeleton"
import { Film } from "lucide-react"

/*
 * Thumbnails are auth-protected and served via a presigned redirect. An <img>
 * cannot send a Bearer header, so we ask the API for the presigned URL
 * (redirect=false -> { url }) through the authorized client, then point the
 * <img> at that short-lived URL. Native lazy loading keeps the grid cheap.
 */
const params = { redirect: false }

export function ThumbnailImage({ recordingId, alt }: { recordingId: string; alt: string }) {
  const { data, isLoading, isError } = useThumbnailRecording(recordingId, params)
  const url = (data as { url?: string } | undefined)?.url

  if (isLoading) return <Skeleton className="aspect-video w-full" />
  if (isError || !url) {
    return (
      <div className="flex aspect-video w-full items-center justify-center bg-muted">
        <Film className="size-8 text-muted-foreground" />
      </div>
    )
  }
  return <img src={url} alt={alt} loading="lazy" className="aspect-video w-full object-cover" />
}

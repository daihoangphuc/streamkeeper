import { useThumbnailRecording } from "@/features/recordings/hooks"
import { Skeleton } from "@/components/ui/skeleton"
import { Film } from "lucide-react"

/*
 * Thumbnails are auth-protected and served via a presigned redirect. An <img>
 * cannot send a Bearer header, so we ask the API for the presigned URL
 * (redirect=false -> { url }) through the authorized client, then point the
 * <img> at that short-lived URL. Native lazy loading keeps the grid cheap.
 *
 * Tối ưu cho VPS 1 core: mỗi thẻ recording = 1 request lấy presigned URL, nên
 * một lưới 24 thẻ = 24 request đi qua auth + DB. Cache 5 phút (ngắn hơn TTL
 * của link) + không refetch khi focus lại tab => vào/ra trang Recordings nhiều
 * lần chỉ tốn đúng 1 lợt request đầu tiên.
 */
const params = { redirect: false }

const THUMB_QUERY_OPTIONS = {
  query: {
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    retry: 1,
  },
} as const

export function ThumbnailImage({ recordingId, alt }: { recordingId: string; alt: string }) {
  const { data, isLoading, isError } = useThumbnailRecording(
    recordingId,
    params,
    THUMB_QUERY_OPTIONS,
  )
  const url = (data as { url?: string } | undefined)?.url

  if (isLoading) return <Skeleton className="aspect-video w-full" />
  if (isError || !url) {
    return (
      <div className="flex aspect-video w-full items-center justify-center bg-muted">
        <Film className="size-8 text-muted-foreground" />
      </div>
    )
  }
  return (
    <img
      src={url}
      alt={alt}
      loading="lazy"
      decoding="async"
      width={640}
      height={360}
      className="aspect-video w-full object-cover"
    />
  )
}

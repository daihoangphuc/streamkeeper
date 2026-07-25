import { lazy, Suspense, useState } from "react"
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router"
import { ArrowLeft, Download, Trash2 } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useGetRecording, useDeleteRecording, usePlaybackRecording, downloadRecording, exportUrlRecording } from "@/features/recordings/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { ErrorState } from "@/components/shared/states"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { formatBytes, formatDateTime, formatDuration } from "@/lib/format"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"

// Lazy-load VideoPlayer component
const VideoPlayer = lazy(() => import("@/components/shared/VideoPlayer"))

export const Route = createFileRoute("/_app/recordings/$recordingId")({ component: RecordingDetailPage })

const noRedirect = { redirect: false }

function MetaRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-border py-2 last:border-0">
      <span className="text-sm text-muted-foreground">{label}</span>
      <span className="text-sm font-medium">{value}</span>
    </div>
  )
}

function RecordingDetailPage() {
  const { recordingId } = Route.useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [confirmOpen, setConfirmOpen] = useState(false)

  const recording = useGetRecording(recordingId)
  // /playback returns the signed URL plus the media kind. For HLS that URL is a
  // prefix-signed manifest, which also authorizes its segments.
  const media = usePlaybackRecording(recordingId)
  const mediaUrl = media.data?.url
  const mediaKind = media.data?.format === "hls" ? "hls" : "mp4"

  const remove = useDeleteRecording({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/recordings") })
        toast.success("Recording deleted")
        navigate({ to: "/recordings" })
      },
      onError: (e: unknown) => toast.error((e as Error)?.message ?? "Delete failed"),
    },
  })

  const onDownload = async () => {
    // Segmented recordings have no single file: /export remuxes them into one
    // MP4 while streaming, so it is a plain navigation, not a fetch.
    if (mediaKind === "hls") {
      try {
        const { url } = await exportUrlRecording(recordingId)
        window.location.href = url
      } catch (e) {
        toast.error((e as Error)?.message ?? "Could not start export")
      }
      return
    }
    try {
      const res = await downloadRecording(recordingId, noRedirect)
      const url = (res as { url?: string })?.url
      if (url) window.location.href = url
    } catch (e) {
      toast.error((e as Error)?.message ?? "Could not get download link")
    }
  }

  return (
    <div className="space-y-6">
      <Button asChild variant="ghost" size="sm" className="-ml-2">
        <Link to="/recordings"><ArrowLeft /> Back to recordings</Link>
      </Button>

      {recording.isLoading ? (
        <Skeleton className="aspect-video w-full rounded-xl" />
      ) : recording.isError ? (
        <ErrorState message={(recording.error as Error)?.message} onRetry={() => recording.refetch()} />
      ) : recording.data ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <div className="lg:col-span-2">
            {mediaUrl ? (
              <Suspense fallback={<Skeleton className="aspect-video w-full rounded-xl" />}>
                <VideoPlayer src={mediaUrl} mediaKind={mediaKind} title={`Recording ${recording.data.id}`} />
              </Suspense>
            ) : (
              <Skeleton className="aspect-video w-full rounded-xl" />
            )}
          </div>
          <div className="space-y-4">
            <Card>
              <CardHeader><CardTitle>Details</CardTitle></CardHeader>
              <CardContent>
                <MetaRow label="Created" value={formatDateTime(recording.data.created_at)} />
                <MetaRow label="Duration" value={formatDuration(recording.data.duration_seconds)} />
                <MetaRow label="Resolution" value={recording.data.resolution ?? "\u2014"} />
                <MetaRow label="Video codec" value={recording.data.video_codec ?? "\u2014"} />
                <MetaRow label="Audio codec" value={recording.data.audio_codec ?? "\u2014"} />
                <MetaRow label="File size" value={formatBytes(recording.data.file_size_bytes)} />
                <MetaRow label="Format" value={recording.data.format?.toUpperCase() ?? "\u2014"} />
              </CardContent>
            </Card>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button onClick={onDownload} className="flex-1"><Download /> Download</Button>
              <Button variant="destructive" onClick={() => setConfirmOpen(true)}><Trash2 /> Delete</Button>
            </div>
          </div>
        </div>
      ) : null}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this recording?</AlertDialogTitle>
            <AlertDialogDescription>This permanently removes the recording and its file.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { remove.mutate({ recordingId }); setConfirmOpen(false) }}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

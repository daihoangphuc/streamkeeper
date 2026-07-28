import { lazy, Suspense, useState } from "react"
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router"
import { ArrowLeft, Download, Trash2 } from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useGetRecording, useDeleteRecording, usePlaybackRecording, downloadRecording, createExportJob, getExportJob } from "@/features/recordings/hooks"
import { useDeleteProgressStore } from "@/features/realtime/deleteProgress"
import { useExportProgressStore } from "@/features/realtime/exportProgress"
import { UploadProgressBar } from "@/components/shared/UploadProgressBar"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { ErrorState } from "@/components/shared/states"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { formatBytes, formatDateTime, formatDuration } from "@/lib/format"
import { extractApiErrorMessage } from "@/lib/errors"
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

  const deleteProgressMap = useDeleteProgressStore((s) => s.progressByRecording)
  const activeDeleteProgress = deleteProgressMap[recordingId]

  const exportProgressMap = useExportProgressStore((s) => s.progressByRecording)
  const activeExportProgress = exportProgressMap[recordingId]
  const isExporting = Boolean(activeExportProgress && (activeExportProgress.state === "queued" || activeExportProgress.state === "running"))

  const recording = useGetRecording(recordingId)
  const isDeleting = recording.data?.state === "deleting" || Boolean(activeDeleteProgress)
  const deletePercent = activeDeleteProgress
    ? activeDeleteProgress.percent
    : (recording.data?.delete_progress_total ?? 0) > 0
      ? Math.round(((recording.data?.delete_progress_done ?? 0) / (recording.data?.delete_progress_total ?? 1)) * 100)
      : 0

  // /playback returns the signed URL plus the media kind. For HLS that URL is a
  // prefix-signed manifest, which also authorizes its segments.
  const media = usePlaybackRecording(recordingId)
  const mediaUrl = media.data?.url
  const mediaKind = media.data?.format === "hls" ? "hls" : "mp4"

  const remove = useDeleteRecording({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/recordings") })
        toast.info("Đã tiếp nhận yêu cầu xóa bản ghi")
        navigate({ to: "/recordings" })
      },
      onError: (e: unknown) => {
        useDeleteProgressStore.getState().removeDeleteProgress(recordingId)
        const errMsg = extractApiErrorMessage(e, "Yêu cầu xóa thất bại")
        toast.error(errMsg)
      },
    },
  })

  const doConfirmDelete = () => {
    setConfirmOpen(false)
    useDeleteProgressStore.getState().setDeleteProgress({
      recording_id: recordingId,
      done: 0,
      total: 1,
      percent: 0,
      state: "deleting",
    })
    remove.mutate({ recordingId })
  }

  const onDownload = async () => {
    if (isDeleting) return
    if (mediaKind === "hls") {
      try {
        const res = await createExportJob(recordingId)
        if (res.cached || res.state === "done") {
          const jobDetail = await getExportJob(res.job_id)
          if (jobDetail.download_url) {
            window.location.href = jobDetail.download_url
          }
        } else {
          useExportProgressStore.getState().markOwnedJob(res.job_id)
          useExportProgressStore.getState().setExportProgress({
            jobId: res.job_id,
            recordingId: recordingId,
            state: res.state,
            percent: res.percent,
            queuePosition: res.queue_position,
            error: null,
          })
          if (res.queue_position > 0) {
            toast.info(`Đang chờ export, vị trí #${res.queue_position}`)
          } else {
            toast.info("Đang chuẩn bị file export...")
          }
        }
      } catch (e) {
        toast.error(extractApiErrorMessage(e, "Không thể bắt đầu export"))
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
            {mediaUrl && !isDeleting && !isExporting ? (
              <Suspense fallback={<Skeleton className="aspect-video w-full rounded-xl" />}>
                <VideoPlayer src={mediaUrl} mediaKind={mediaKind} title={`Recording ${recording.data.id}`} />
              </Suspense>
            ) : isDeleting ? (
              <div className="flex aspect-video w-full flex-col items-center justify-center rounded-xl border border-border bg-muted/40 p-6 text-center space-y-4">
                <UploadProgressBar
                  percent={deletePercent}
                  phase="deleting"
                  customLabel="Đang tiến hành xóa toàn bộ tệp bản ghi trên hệ thống..."
                  className="max-w-md"
                />
              </div>
            ) : isExporting ? (
              <div className="flex aspect-video w-full flex-col items-center justify-center rounded-xl border border-border bg-muted/40 p-6 text-center space-y-4">
                <UploadProgressBar
                  percent={activeExportProgress?.percent ?? 0}
                  phase={activeExportProgress?.phase ?? "exporting"}
                  customLabel={
                    (activeExportProgress?.queuePosition ?? 0) > 0
                      ? `Đang chờ export (vị trí #${activeExportProgress?.queuePosition})`
                      : undefined
                  }
                  className="max-w-md"
                />
              </div>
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
            {isDeleting ? (
              <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-xs text-destructive">
                Bản ghi đang được xử lý xóa bất đồng bộ. Các thao tác xem và tải xuống đã bị khóa.
              </div>
            ) : null}
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button onClick={onDownload} disabled={isDeleting} className="flex-1"><Download /> Download</Button>
              <Button variant="destructive" disabled={isDeleting} onClick={() => setConfirmOpen(true)}><Trash2 /> Delete</Button>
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
            <AlertDialogAction onClick={doConfirmDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

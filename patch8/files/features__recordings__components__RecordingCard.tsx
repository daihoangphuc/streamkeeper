import { Link } from "@tanstack/react-router"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { ThumbnailImage } from "./ThumbnailImage"
import { UploadProgressBar } from "@/components/shared/UploadProgressBar"
import { useUploadProgressStore } from "@/features/realtime/uploadProgress"
import { useDeleteProgressStore } from "@/features/realtime/deleteProgress"
import { useExportProgressStore } from "@/features/realtime/exportProgress"
import { formatDateTime, formatDuration, formatBytes } from "@/lib/format"
import { cn } from "@/lib/utils"
import type { RecordingOut } from "@/features/recordings/hooks"

export function RecordingCard({
  recording,
  selected,
  onToggleSelect,
}: {
  recording: RecordingOut
  selected: boolean
  onToggleSelect: (id: string, next: boolean) => void
}) {
  const progressMap = useUploadProgressStore((s) => s.progressBySession)
  const deleteProgressMap = useDeleteProgressStore((s) => s.progressByRecording)
  const exportProgressMap = useExportProgressStore((s) => s.progressByRecording)

  const activeProgress = recording.session_id
    ? progressMap[recording.session_id]
    : undefined
  const activeDeleteProgress = deleteProgressMap[recording.id]
  const activeExportProgress = exportProgressMap[recording.id]
  const isExporting = Boolean(activeExportProgress && (activeExportProgress.state === "queued" || activeExportProgress.state === "running"))
  const isDeleting = recording.state === "deleting" || Boolean(activeDeleteProgress)

  const deletePercent = activeDeleteProgress
    ? activeDeleteProgress.percent
    : (recording.delete_progress_total ?? 0) > 0
      ? Math.round(((recording.delete_progress_done ?? 0) / (recording.delete_progress_total ?? 1)) * 100)
      : 0

  const showProgress =
    !isDeleting &&
    activeProgress &&
    activeProgress.phase !== "done" &&
    activeProgress.phase !== "failed" &&
    ["closing", "uploading", "finalizing"].includes(activeProgress.phase)

  return (
    <Card className={cn("group relative overflow-hidden transition-shadow hover:shadow-md", selected && "ring-2 ring-ring", isDeleting && "opacity-75 bg-muted/30")}>
      <input
        type="checkbox"
        checked={selected}
        disabled={isDeleting}
        onChange={(e) => onToggleSelect(recording.id, e.target.checked)}
        aria-label={`Select recording ${recording.id}`}
        className="absolute left-2 top-2 z-10 size-4 rounded border-border disabled:opacity-50"
      />
      <Link
        to="/recordings/$recordingId"
        params={ { recordingId: recording.id } }
        onClick={(e) => {
          if (isDeleting) e.preventDefault()
        }}
        className={cn("block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", isDeleting && "cursor-not-allowed")}
      >
        <ThumbnailImage recordingId={recording.id} alt={`Recording from ${formatDateTime(recording.created_at)}`} />
        <div className="space-y-1 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">{formatDateTime(recording.created_at)}</span>
            {isDeleting ? (
              <Badge variant="error">Đang xóa</Badge>
            ) : isExporting ? (
              <Badge variant="secondary">Đang export</Badge>
            ) : (
              <Badge variant="secondary">{recording.format?.toUpperCase()}</Badge>
            )}
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{formatDuration(recording.duration_seconds)}</span>
            <span aria-hidden="true">·</span>
            <span>{formatBytes(recording.file_size_bytes)}</span>
            {recording.resolution ? <><span aria-hidden="true">·</span><span>{recording.resolution}</span></> : null}
          </div>
          {isDeleting ? (
            <div className="pt-2">
              <UploadProgressBar
                percent={deletePercent}
                phase="deleting"
                customLabel="Đang xóa bản ghi..."
              />
            </div>
          ) : isExporting ? (
            <div className="pt-2" onClick={(e) => e.stopPropagation()}>
              <UploadProgressBar
                percent={activeExportProgress?.percent ?? 0}
                phase={activeExportProgress?.phase ?? "exporting"}
                customLabel={
                  (activeExportProgress?.queuePosition ?? 0) > 0
                    ? `Đang chờ export (vị trí #${activeExportProgress?.queuePosition})`
                    : undefined
                }
              />
            </div>
          ) : showProgress ? (
            <div className="pt-2">
              <UploadProgressBar
                percent={activeProgress.percent}
                phase={activeProgress.phase}
                etaSeconds={activeProgress.eta_seconds}
              />
            </div>
          ) : null}
        </div>
      </Link>
    </Card>
  )
}

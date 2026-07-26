import { Link } from "@tanstack/react-router"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { formatBytes, formatDateTime, formatDuration } from "@/lib/format"
import { useDeleteProgressStore } from "@/features/realtime/deleteProgress"
import { cn } from "@/lib/utils"
import type { RecordingOut } from "@/features/recordings/hooks"

export function RecordingTable({
  recordings,
  selected,
  onToggleSelect,
  onToggleAll,
}: {
  recordings: RecordingOut[]
  selected: Set<string>
  onToggleSelect: (id: string, next: boolean) => void
  onToggleAll: (next: boolean) => void
}) {
  const deleteProgressMap = useDeleteProgressStore((s) => s.progressByRecording)
  const allSelected = recordings.length > 0 && recordings.every((r) => selected.has(r.id))

  return (
    <div className="rounded-xl border border-border">
      <Table className="min-w-[640px]">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <input
                type="checkbox"
                aria-label="Select all recordings"
                checked={allSelected}
                onChange={(e) => onToggleAll(e.target.checked)}
                className="size-4 rounded border-border"
              />
            </TableHead>
            <TableHead>Created</TableHead>
            <TableHead>Duration</TableHead>
            <TableHead>Resolution</TableHead>
            <TableHead>Size</TableHead>
            <TableHead>Format</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {recordings.map((r) => {
            const activeDeleteProgress = deleteProgressMap[r.id]
            const isDeleting = r.state === "deleting" || Boolean(activeDeleteProgress)
            const deletePercent = activeDeleteProgress
              ? activeDeleteProgress.percent
              : (r.delete_progress_total ?? 0) > 0
                ? Math.round(((r.delete_progress_done ?? 0) / (r.delete_progress_total ?? 1)) * 100)
                : 0

            return (
              <TableRow key={r.id} data-state={selected.has(r.id) ? "selected" : undefined} className={cn(isDeleting && "opacity-70 bg-muted/20")}>
                <TableCell>
                  <input
                    type="checkbox"
                    aria-label={`Select recording ${r.id}`}
                    checked={selected.has(r.id)}
                    disabled={isDeleting}
                    onChange={(e) => onToggleSelect(r.id, e.target.checked)}
                    className="size-4 rounded border-border disabled:opacity-50"
                  />
                </TableCell>
                <TableCell>
                  <Link
                    to="/recordings/$recordingId"
                    params={ { recordingId: r.id } }
                    onClick={(e) => {
                      if (isDeleting) e.preventDefault()
                    }}
                    className={cn("font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded", isDeleting && "cursor-not-allowed text-muted-foreground")}
                  >
                    {formatDateTime(r.created_at)}
                  </Link>
                </TableCell>
                <TableCell>{formatDuration(r.duration_seconds)}</TableCell>
                <TableCell className="text-muted-foreground">{r.resolution ?? "\u2014"}</TableCell>
                <TableCell>{formatBytes(r.file_size_bytes)}</TableCell>
                <TableCell>
                  {isDeleting ? (
                    <Badge variant="error" className="animate-pulse">
                      Đang xóa {deletePercent}%
                    </Badge>
                  ) : (
                    <Badge variant="secondary">{r.format?.toUpperCase()}</Badge>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </div>
  )
}

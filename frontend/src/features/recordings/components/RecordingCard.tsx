import { Link } from "@tanstack/react-router"
import { Card } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { ThumbnailImage } from "./ThumbnailImage"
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
  return (
    <Card className={cn("group relative overflow-hidden transition-shadow hover:shadow-md", selected && "ring-2 ring-ring")}>
      <input
        type="checkbox"
        checked={selected}
        onChange={(e) => onToggleSelect(recording.id, e.target.checked)}
        aria-label={`Select recording ${recording.id}`}
        className="absolute left-2 top-2 z-10 size-4 rounded border-border"
      />
      <Link
        to="/recordings/$recordingId"
        params={ { recordingId: recording.id } }
        className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ThumbnailImage recordingId={recording.id} alt={`Recording from ${formatDateTime(recording.created_at)}`} />
        <div className="space-y-1 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">{formatDateTime(recording.created_at)}</span>
            <Badge variant="secondary">{recording.format?.toUpperCase()}</Badge>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{formatDuration(recording.duration_seconds)}</span>
            <span aria-hidden="true">·</span>
            <span>{formatBytes(recording.file_size_bytes)}</span>
            {recording.resolution ? <><span aria-hidden="true">·</span><span>{recording.resolution}</span></> : null}
          </div>
        </div>
      </Link>
    </Card>
  )
}

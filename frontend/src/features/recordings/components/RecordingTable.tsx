import { Link } from "@tanstack/react-router"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Badge } from "@/components/ui/badge"
import { formatBytes, formatDateTime, formatDuration } from "@/lib/format"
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
          {recordings.map((r) => (
            <TableRow key={r.id} data-state={selected.has(r.id) ? "selected" : undefined}>
              <TableCell>
                <input
                  type="checkbox"
                  aria-label={`Select recording ${r.id}`}
                  checked={selected.has(r.id)}
                  onChange={(e) => onToggleSelect(r.id, e.target.checked)}
                  className="size-4 rounded border-border"
                />
              </TableCell>
              <TableCell>
                <Link to="/recordings/$recordingId" params={ { recordingId: r.id } } className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">
                  {formatDateTime(r.created_at)}
                </Link>
              </TableCell>
              <TableCell>{formatDuration(r.duration_seconds)}</TableCell>
              <TableCell className="text-muted-foreground">{r.resolution ?? "\u2014"}</TableCell>
              <TableCell>{formatBytes(r.file_size_bytes)}</TableCell>
              <TableCell><Badge variant="secondary">{r.format?.toUpperCase()}</Badge></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

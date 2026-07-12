import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { SessionStatusBadge } from "@/components/shared/StatusBadge"
import { EmptyState } from "@/components/shared/states"
import { formatDateTime, formatDuration } from "@/lib/format"
import { Video } from "lucide-react"
import type { SessionOut } from "@/features/targets/hooks"

function durationOf(s: SessionOut): number | null {
  if (!s.started_at || !s.ended_at) return null
  const ms = new Date(s.ended_at).getTime() - new Date(s.started_at).getTime()
  return ms > 0 ? Math.round(ms / 1000) : null
}

export function SessionHistoryTable({ sessions }: { sessions: SessionOut[] }) {
  if (sessions.length === 0) {
    return <EmptyState icon={Video} title="No sessions yet" description="When this target goes live, recording sessions will appear here." />
  }
  return (
    <div className="rounded-xl border border-border">
      <Table className="min-w-[620px]">
        <TableHeader>
          <TableRow>
            <TableHead>Started</TableHead>
            <TableHead>Ended</TableHead>
            <TableHead>Duration</TableHead>
            <TableHead>Quality</TableHead>
            <TableHead>Outcome</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sessions.map((s) => (
            <TableRow key={s.id}>
              <TableCell>{formatDateTime(s.started_at)}</TableCell>
              <TableCell>{formatDateTime(s.ended_at)}</TableCell>
              <TableCell>{formatDuration(durationOf(s))}</TableCell>
              <TableCell className="text-muted-foreground">{s.quality ?? "\u2014"}</TableCell>
              <TableCell><SessionStatusBadge status={s.status} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

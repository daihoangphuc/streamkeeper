import { useMemo, useState } from "react"
import { Link } from "@tanstack/react-router"
import {
  flexRender, getCoreRowModel, getSortedRowModel, useReactTable,
  type ColumnDef, type SortingState,
} from "@tanstack/react-table"
import { ArrowUpDown } from "lucide-react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { TargetStatusBadge } from "@/components/shared/StatusBadge"
import { UploadProgressBar } from "@/components/shared/UploadProgressBar"
import { useUploadProgressStore } from "@/features/realtime/uploadProgress"
import { formatRelative } from "@/lib/format"
import { TargetRowActions } from "./TargetRowActions"
import type { TargetOut } from "@/features/targets/hooks"

function TargetStatusCell({ target }: { target: TargetOut }) {
  const progressMap = useUploadProgressStore((s) => s.progressByTarget)
  const activeProgress = progressMap[target.id]
  const showProgress =
    activeProgress &&
    activeProgress.phase !== "done" &&
    activeProgress.phase !== "failed" &&
    ["closing", "uploading", "finalizing"].includes(activeProgress.phase)

  return (
    <div className="space-y-2 min-w-[200px]">
      <TargetStatusBadge status={target.status} isLive={target.is_live} />
      {showProgress && (
        <UploadProgressBar
          percent={activeProgress.percent}
          phase={activeProgress.phase}
          etaSeconds={activeProgress.eta_seconds}
        />
      )}
    </div>
  )
}

export function TargetsTable({ targets }: { targets: TargetOut[] }) {
  const [sorting, setSorting] = useState<SortingState>([])

  const columns = useMemo<ColumnDef<TargetOut>[]>(
    () => [
      {
        accessorKey: "username",
        header: ({ column }) => (
          <Button variant="ghost" size="sm" className="-ml-3" onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}>
            Username <ArrowUpDown className="size-3" />
          </Button>
        ),
        cell: ({ row }) => (
          <Link to="/targets/$targetId" params={ { targetId: row.original.id } } className="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded">
            @{row.original.username}
          </Link>
        ),
      },
      {
        accessorKey: "platform",
        header: "Platform",
        cell: ({ row }) => <Badge variant="secondary">{row.original.platform}</Badge>,
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => <TargetStatusCell target={row.original} />,
      },
      {
        accessorKey: "last_live_at",
        header: ({ column }) => (
          <Button variant="ghost" size="sm" className="-ml-3" onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}>
            Last live <ArrowUpDown className="size-3" />
          </Button>
        ),
        // last_live_at is "when the poller last saw this target live", which it
        // refreshes on every check while the stream is up -- so for a live target
        // it always reads "0 seconds ago". Say "Live now" instead of showing a
        // countdown that never moves.
        cell: ({ row }) =>
          row.original.is_live ? (
            <span className="font-medium text-rose-500">Live now</span>
          ) : (
            <span className="text-muted-foreground">{formatRelative(row.original.last_live_at)}</span>
          ),
      },
      {
        id: "actions",
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => <div className="text-right"><TargetRowActions target={row.original} /></div>,
      },
    ],
    [],
  )

  const table = useReactTable({
    data: targets,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  return (
    <div className="rounded-xl border border-border">
      <Table className="min-w-[640px]">
        <TableHeader>
          {table.getHeaderGroups().map((hg) => (
            <TableRow key={hg.id}>
              {hg.headers.map((header) => (
                <TableHead key={header.id}>
                  {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                </TableHead>
              ))}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {table.getRowModel().rows.map((row) => (
            <TableRow key={row.id}>
              {row.getVisibleCells().map((cell) => (
                <TableCell key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

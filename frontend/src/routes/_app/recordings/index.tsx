import { useMemo, useState } from "react"
import { createFileRoute, useNavigate } from "@tanstack/react-router"
import type { SearchSchemaInput } from "@tanstack/react-router"
import { Video } from "lucide-react"
import { useListRecordings } from "@/features/recordings/hooks"
import { RecordingGrid } from "@/features/recordings/components/RecordingGrid"
import { RecordingTable } from "@/features/recordings/components/RecordingTable"
import { RecordingFilters } from "@/features/recordings/components/RecordingFilters"
import { BulkActionsBar } from "@/features/recordings/components/BulkActionsBar"
import { EmptyState, ErrorState, CardGridSkeleton } from "@/components/shared/states"

/*
 * PERF (P2): validateSearch dung ham thuan thay cho zod schema.
 *
 * Route options (validateSearch) luon nam trong bundle EAGER cua router, nen
 * `import { z } from "zod"` o day keo chunk `forms` vao initial load cua MOI
 * trang. Kieu du lieu ben duoi giu nguyen 100% so voi z.infer cu nen
 * RecordingFilters khong can sua gi.
 *
 * `& SearchSchemaInput` la BAT BUOC: no noi voi router rang DAU VAO co the
 * thieu key (giong z.optional().default() cu), con DAU RA da duoc ham nay
 * chuan hoa day du. Thieu no thi <Link to="/recordings"> va navigate({ to:
 * "/recordings" }) o $recordingId.tsx se bi TypeScript doi truyen `search`.
 *
 * Hanh vi doi nhe: `?view=xyz` truoc day bi zod nem loi, gio roi ve "grid".
 */
export type RecordingsSearch = {
  view: "grid" | "table"
  target?: string
  from?: string
  to?: string
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined

export const Route = createFileRoute("/_app/recordings/")({
  validateSearch: (search: Record<string, unknown> & SearchSchemaInput): RecordingsSearch => ({
    view: search.view === "table" ? "table" : "grid",
    target: asString(search.target),
    from: asString(search.from),
    to: asString(search.to),
  }),
  component: RecordingsPage,
})

function RecordingsPage() {
  const search = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // target filter is server-side (the only filter the API supports); date range
  // is client-side over created_at.
  const listParams = useMemo(() => ({ limit: 200, ...(search.target ? { target_id: search.target } : {}) }), [search.target])
  const recordings = useListRecordings(listParams)

  const onChange = (next: Partial<RecordingsSearch>) =>
    navigate({ search: (prev: RecordingsSearch) => ({ ...prev, ...next }) })

  const filtered = useMemo(() => {
    const rows = recordings.data ?? []
    const fromTs = search.from ? new Date(search.from).getTime() : null
    const toTs = search.to ? new Date(search.to).getTime() + 24 * 60 * 60 * 1000 : null
    return rows.filter((r) => {
      const ts = new Date(r.created_at).getTime()
      if (fromTs && ts < fromTs) return false
      if (toTs && ts > toTs) return false
      return true
    })
  }, [recordings.data, search.from, search.to])

  const toggleSelect = (id: string, next: boolean) =>
    setSelected((prev) => {
      const copy = new Set(prev)
      if (next) copy.add(id)
      else copy.delete(id)
      return copy
    })
  const toggleAll = (next: boolean) => setSelected(next ? new Set(filtered.map((r) => r.id)) : new Set())
  const clearSelection = () => setSelected(new Set())

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Recordings</h1>
      <RecordingFilters search={search} onChange={onChange} />

      {recordings.isLoading ? (
        <CardGridSkeleton count={8} />
      ) : recordings.isError ? (
        <ErrorState message={(recordings.error as Error)?.message} onRetry={() => recordings.refetch()} />
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={Video}
          title="No recordings found"
          description="Recordings appear here once a watched target goes live and a session finishes. Try clearing filters."
        />
      ) : search.view === "table" ? (
        <RecordingTable recordings={filtered} selected={selected} onToggleSelect={toggleSelect} onToggleAll={toggleAll} />
      ) : (
        <RecordingGrid recordings={filtered} selected={selected} onToggleSelect={toggleSelect} onToggleAll={toggleAll} />
      )}

      <BulkActionsBar selectedIds={[...selected]} onClear={clearSelection} />
    </div>
  )
}

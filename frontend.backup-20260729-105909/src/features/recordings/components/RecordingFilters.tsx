import { LayoutGrid, List } from "lucide-react"
import { useListTargets } from "@/features/targets/hooks"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { RecordingsSearch } from "@/routes/_app/recordings/index"

const ALL = "__all__"

/*
 * All filter state lives in the URL (TanStack Router search params) so a filtered
 * view is shareable and survives refresh. NOTE (live-spec discrepancy): the
 * recordings endpoint only supports a `target_id` filter server-side; RecordingOut
 * exposes no platform/status fields, so \u00a74's platform/status filters are omitted
 * rather than faked. Date range is applied client-side over created_at.
 */
export function RecordingFilters({
  search,
  onChange,
}: {
  search: RecordingsSearch
  onChange: (next: Partial<RecordingsSearch>) => void
}) {
  const targets = useListTargets()
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
      <div className="space-y-1">
        <Label>Target</Label>
        <Select
          value={search.target ?? ALL}
          onValueChange={(v) => onChange({ target: v === ALL ? undefined : v })}
        >
          <SelectTrigger className="w-full sm:w-52"><SelectValue placeholder="All targets" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All targets</SelectItem>
            {(targets.data ?? []).map((t) => (
              <SelectItem key={t.id} value={t.id}>@{t.username}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1">
        <Label htmlFor="from">From</Label>
        <Input id="from" type="date" className="w-full sm:w-40" value={search.from ?? ""} onChange={(e) => onChange({ from: e.target.value || undefined })} />
      </div>
      <div className="space-y-1">
        <Label htmlFor="to">To</Label>
        <Input id="to" type="date" className="w-full sm:w-40" value={search.to ?? ""} onChange={(e) => onChange({ to: e.target.value || undefined })} />
      </div>
      <div className="flex w-full items-center gap-1 rounded-md border border-border p-1 sm:ml-auto sm:w-auto" role="group" aria-label="View mode">
        <Button
          variant={search.view === "table" ? "secondary" : "ghost"}
          size="sm"
          className="flex-1 sm:flex-none"
          onClick={() => onChange({ view: "table" })}
          aria-pressed={search.view === "table"}
        >
          <List /> Table
        </Button>
        <Button
          variant={search.view !== "table" ? "secondary" : "ghost"}
          size="sm"
          className="flex-1 sm:flex-none"
          onClick={() => onChange({ view: "grid" })}
          aria-pressed={search.view !== "table"}
        >
          <LayoutGrid /> Grid
        </Button>
      </div>
    </div>
  )
}

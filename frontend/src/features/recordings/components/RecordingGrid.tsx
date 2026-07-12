import { RecordingCard } from "./RecordingCard"
import type { RecordingOut } from "@/features/recordings/hooks"

export function RecordingGrid({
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
  const allSelected = recordings.length > 0 && recordings.every((recording) => selected.has(recording.id))

  return (
    <div className="space-y-4">
      <label className="flex w-fit cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-sm font-medium hover:bg-accent">
        <input
          type="checkbox"
          aria-label="Select all recordings"
          checked={allSelected}
          onChange={(event) => onToggleAll(event.target.checked)}
          className="size-4 rounded border-border"
        />
        Select all
      </label>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {recordings.map((r) => (
          <RecordingCard key={r.id} recording={r} selected={selected.has(r.id)} onToggleSelect={onToggleSelect} />
        ))}
      </div>
    </div>
  )
}

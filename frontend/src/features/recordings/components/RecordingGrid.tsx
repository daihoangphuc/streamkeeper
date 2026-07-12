import { RecordingCard } from "./RecordingCard"
import type { RecordingOut } from "@/features/recordings/hooks"

export function RecordingGrid({
  recordings,
  selected,
  onToggleSelect,
}: {
  recordings: RecordingOut[]
  selected: Set<string>
  onToggleSelect: (id: string, next: boolean) => void
}) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {recordings.map((r) => (
        <RecordingCard key={r.id} recording={r} selected={selected.has(r.id)} onToggleSelect={onToggleSelect} />
      ))}
    </div>
  )
}

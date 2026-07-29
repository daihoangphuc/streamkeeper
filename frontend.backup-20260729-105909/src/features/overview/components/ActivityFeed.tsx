import { Radio, Circle, CircleCheck, CircleX, Play } from "lucide-react"
import { useActivityStore, type ActivityItem } from "@/features/realtime/activity"
import { EmptyState } from "@/components/shared/states"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { formatRelative } from "@/lib/format"

function iconFor(kind: ActivityItem["kind"]) {
  switch (kind) {
    case "live": return <Radio className="size-4 text-status-live" />
    case "offline": return <Circle className="size-4 text-muted-foreground" />
    case "started": return <Play className="size-4 text-status-live" />
    case "completed": return <CircleCheck className="size-4 text-status-live" />
    case "failed": return <CircleX className="size-4 text-status-error" />
    default: return <Circle className="size-4" />
  }
}

export function ActivityFeed() {
  const items = useActivityStore((s) => s.items)
  return (
    <Card>
      <CardHeader>
        <CardTitle>Live activity</CardTitle>
      </CardHeader>
      <CardContent>
        {/* Screen readers are told about new events without polling the page. */}
        <ul className="space-y-3" aria-live="polite" aria-label="Live activity feed">
          {items.length === 0 ? (
            <li>
              <EmptyState
                icon={Radio}
                title="Waiting for activity"
                description="Live status changes and finished recordings will stream in here in real time."
                className="border-none p-6"
              />
            </li>
          ) : (
            items.map((item) => (
              <li key={item.id} className="flex items-center gap-3 text-sm">
                <span className="flex size-8 items-center justify-center rounded-full bg-muted">{iconFor(item.kind)}</span>
                <span className="flex-1">{item.message}</span>
                <span className="text-xs text-muted-foreground">{formatRelative(new Date(item.at).toISOString())}</span>
              </li>
            ))
          )}
        </ul>
      </CardContent>
    </Card>
  )
}

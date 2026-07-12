import { Card, CardContent } from "@/components/ui/card"
import { cn } from "@/lib/utils"
import { LiveDot } from "@/components/shared/LiveDot"

// The headline number answers "is everything okay?" at a glance -- it is
// dramatically larger than the supporting stats (hierarchy via size, \u00a75).
export function HeadlineStat({ value, live }: { value: number; live: boolean }) {
  return (
    <Card className="relative overflow-hidden">
      <CardContent className="p-6">
        <div className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
          {live ? <LiveDot /> : null}
          Recordings in progress now
        </div>
        <div className={cn("mt-2 text-7xl font-bold tabular-nums tracking-tight", live ? "text-status-live" : "text-foreground")}>
          {value}
        </div>
      </CardContent>
    </Card>
  )
}

export function SecondaryStat({ label, value }: { label: string; value: string | number }) {
  return (
    <Card>
      <CardContent className="p-5">
        <div className="text-sm text-muted-foreground">{label}</div>
        <div className="mt-1 text-3xl font-semibold tabular-nums">{value}</div>
      </CardContent>
    </Card>
  )
}

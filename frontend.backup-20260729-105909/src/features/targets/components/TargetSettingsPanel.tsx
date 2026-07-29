import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { useUpdateTarget, type TargetOut } from "@/features/targets/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

const QUALITIES = ["source", "fhd", "hd", "sd"] as const
type Quality = (typeof QUALITIES)[number]

// Fields match exactly what PATCH /targets/{id} (TargetUpdate) accepts:
// enabled, quality_pref, check_interval_seconds (5-3600).
export function TargetSettingsPanel({ target }: { target: TargetOut }) {
  const queryClient = useQueryClient()
  const [quality, setQuality] = useState<Quality>(target.quality_pref as Quality)
  const [interval, setIntervalValue] = useState(String(target.check_interval_seconds))
  const [enabled, setEnabled] = useState(target.status !== "paused")

  const update = useUpdateTarget({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ predicate: pathPredicate("/targets") })
        toast.success("Settings saved")
      },
      onError: (e: unknown) => toast.error((e as Error)?.message ?? "Save failed"),
    },
  })

  const intervalNum = Number(interval)
  const intervalValid = Number.isFinite(intervalNum) && intervalNum >= 5 && intervalNum <= 3600

  const save = () => {
    if (!intervalValid) {
      toast.error("Check interval must be between 5 and 3600 seconds")
      return
    }
    update.mutate({
      targetId: target.id,
      data: { enabled, quality_pref: quality, check_interval_seconds: intervalNum },
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Settings</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <Label htmlFor="enabled">Watching enabled</Label>
            <p className="text-sm text-muted-foreground">Pause to stop checking this target.</p>
          </div>
          <Switch id="enabled" checked={enabled} onCheckedChange={setEnabled} />
        </div>
        <div className="space-y-2">
          <Label>Quality preference</Label>
          <Select value={quality} onValueChange={(v) => setQuality(v as Quality)}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              {QUALITIES.map((q) => <SelectItem key={q} value={q}>{q.toUpperCase()}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor="interval">Check interval (seconds)</Label>
          <Input
            id="interval"
            type="number"
            min={5}
            max={3600}
            value={interval}
            onChange={(e) => setIntervalValue(e.target.value)}
            aria-invalid={!intervalValid}
          />
          {!intervalValid ? <p className="text-xs text-status-error">Must be between 5 and 3600.</p> : null}
        </div>
        <Button onClick={save} disabled={update.isPending}>
          {update.isPending ? "Saving\u2026" : "Save settings"}
        </Button>
      </CardContent>
    </Card>
  )
}

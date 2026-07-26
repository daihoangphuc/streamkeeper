import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Loader2, MoreHorizontal, Pause, Pencil, Play, Square, Trash2 } from "lucide-react"
import { useDeleteTarget, useUpdateTarget, useStopTarget, type TargetOut } from "@/features/targets/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
​
const QUALITIES = ["source", "fhd", "hd", "sd"] as const
type Quality = (typeof QUALITIES)[number]
​
export function TargetRowActions({ target }: { target: TargetOut }) {
  const queryClient = useQueryClient()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [editOpen, setEditOpen] = useState(false)
  const [isStopping, setIsStopping] = useState(false)
  const invalidate = () => queryClient.invalidateQueries({ predicate: pathPredicate("/targets") })
​
  const update = useUpdateTarget({ mutation: { onSuccess: () => { invalidate(); toast.success("Target updated") }, onError: (e: unknown) => toast.error((e as Error)?.message ?? "Update failed") } })
  const stop = useStopTarget({
    mutation: {
      onMutate: () => {
        setIsStopping(true)
        toast.info("Đang dừng...")
      },
      onSuccess: () => {
        setIsStopping(false)
        invalidate()
        toast.success("Đã gửi yêu cầu dừng")
      },
      onError: (e: unknown) => {
        setIsStopping(false)
        toast.error((e as Error)?.message ?? "Stop failed")
      },
    },
  })
  const remove = useDeleteTarget({ mutation: { onSuccess: () => { invalidate(); toast.success("Target deleted") }, onError: (e: unknown) => toast.error((e as Error)?.message ?? "Delete failed") } })
​
  const paused = target.status === "paused"
​
  const [quality, setQuality] = useState<Quality>(target.quality_pref as Quality)
  const [interval, setIntervalValue] = useState(String(target.check_interval_seconds))
  const [enabled, setEnabled] = useState(target.status !== "paused")
​
  const intervalNum = Number(interval)
  const intervalValid = Number.isFinite(intervalNum) && intervalNum >= 5 && intervalNum <= 3600
​
  const openEdit = () => {
    setQuality(target.quality_pref as Quality)
    setIntervalValue(String(target.check_interval_seconds))
    setEnabled(target.status !== "paused")
    setEditOpen(true)
  }
​
  const saveEdit = () => {
    if (!intervalValid) {
      toast.error("Check interval must be between 5 and 3600 seconds")
      return
    }
    update.mutate(
      { targetId: target.id, data: { enabled, quality_pref: quality, check_interval_seconds: intervalNum } },
      { onSuccess: () => setEditOpen(false) },
    )
  }
​
  const handleStop = () => {
    if (isStopping || stop.isPending) return
    stop.mutate({ targetId: target.id })
  }
​
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Actions for ${target.username}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={openEdit}>
            <Pencil /> Edit
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => update.mutate({ targetId: target.id, data: { enabled: paused } })}>
            {paused ? <><Play /> Resume</> : <><Pause /> Pause</>}
          </DropdownMenuItem>
          {target.is_live ? (
            <DropdownMenuItem disabled={isStopping || stop.isPending} onClick={handleStop}>
              {isStopping || stop.isPending ? (
                <>
                  <Loader2 className="size-4 animate-spin" /> Đang dừng...
                </>
              ) : (
                <>
                  <Square /> Stop recording
                </>
              )}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-status-error" onClick={() => setConfirmOpen(true)}>
            <Trash2 /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
​
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit @{target.username}</DialogTitle>
            <DialogDescription>Update how this target is watched and recorded.</DialogDescription>
          </DialogHeader>
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <Label htmlFor="edit-enabled">Watching enabled</Label>
                <p className="text-sm text-muted-foreground">Pause to stop checking this target.</p>
              </div>
              <Switch id="edit-enabled" checked={enabled} onCheckedChange={setEnabled} />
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
              <Label htmlFor="edit-interval">Check interval (seconds)</Label>
              <Input
                id="edit-interval"
                type="number"
                min={5}
                max={3600}
                value={interval}
                onChange={(e) => setIntervalValue(e.target.value)}
                aria-invalid={!intervalValid}
              />
              {!intervalValid ? <p className="text-xs text-status-error">Must be between 5 and 3600.</p> : null}
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEditOpen(false)}>Cancel</Button>
            <Button onClick={saveEdit} disabled={update.isPending}>
              {update.isPending ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
​
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete @{target.username}?</AlertDialogTitle>
            <AlertDialogDescription>
              This stops watching @{target.username} and deletes its recordings, including the segments stored in Telegram. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { remove.mutate({ targetId: target.id }); setConfirmOpen(false) }}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
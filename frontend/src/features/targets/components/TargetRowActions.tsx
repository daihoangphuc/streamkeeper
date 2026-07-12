import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { MoreHorizontal, Pause, Play, Square, Trash2 } from "lucide-react"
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

export function TargetRowActions({ target }: { target: TargetOut }) {
  const queryClient = useQueryClient()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const invalidate = () => queryClient.invalidateQueries({ predicate: pathPredicate("/targets") })

  const update = useUpdateTarget({ mutation: { onSuccess: () => { invalidate(); toast.success("Target updated") }, onError: (e: unknown) => toast.error((e as Error)?.message ?? "Update failed") } })
  const stop = useStopTarget({ mutation: { onSuccess: () => { invalidate(); toast.success("Stopping recording\u2026") }, onError: (e: unknown) => toast.error((e as Error)?.message ?? "Stop failed") } })
  const remove = useDeleteTarget({ mutation: { onSuccess: () => { invalidate(); toast.success("Target deleted") }, onError: (e: unknown) => toast.error((e as Error)?.message ?? "Delete failed") } })

  const paused = target.status === "paused"

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={`Actions for ${target.username}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => update.mutate({ targetId: target.id, data: { enabled: paused } })}>
            {paused ? <><Play /> Resume</> : <><Pause /> Pause</>}
          </DropdownMenuItem>
          {target.is_live ? (
            <DropdownMenuItem onClick={() => stop.mutate({ targetId: target.id })}>
              <Square /> Stop recording
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem className="text-status-error" onClick={() => setConfirmOpen(true)}>
            <Trash2 /> Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete @{target.username}?</AlertDialogTitle>
            <AlertDialogDescription>
              This stops watching this target. Existing recordings are not deleted.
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

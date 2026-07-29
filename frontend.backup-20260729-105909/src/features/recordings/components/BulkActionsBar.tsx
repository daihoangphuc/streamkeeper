import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Trash2, X } from "lucide-react"
import { useDeleteRecording } from "@/features/recordings/hooks"
import { useDeleteProgressStore } from "@/features/realtime/deleteProgress"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Button } from "@/components/ui/button"
import { extractApiErrorMessage } from "@/lib/errors"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"

export function BulkActionsBar({ selectedIds, onClear }: { selectedIds: string[]; onClear: () => void }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const remove = useDeleteRecording()

  if (selectedIds.length === 0) return null

  const doDelete = async () => {
    setOpen(false)
    const { setDeleteProgress, removeDeleteProgress } = useDeleteProgressStore.getState()

    // Optimistic UI response
    selectedIds.forEach((recordingId) => {
      setDeleteProgress({
        recording_id: recordingId,
        done: 0,
        total: 1,
        percent: 0,
        state: "deleting",
      })
    })

    const results = await Promise.allSettled(
      selectedIds.map((recordingId) => remove.mutateAsync({ recordingId })),
    )

    results.forEach((res, idx) => {
      if (res.status === "rejected") {
        const recordingId = selectedIds[idx]
        removeDeleteProgress(recordingId)
        const errMsg = extractApiErrorMessage(res.reason, String(res.reason))
        toast.error(`Xóa bản ghi thất bại: ${errMsg}`)
      }
    })

    const failed = results.filter((r) => r.status === "rejected").length
    queryClient.invalidateQueries({ predicate: pathPredicate("/recordings") })
    if (failed === 0) toast.info(`Đã tiếp nhận yêu cầu xóa ${selectedIds.length} bản ghi`)
    onClear()
  }

  return (
    <div className="sticky bottom-4 z-10 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-card p-3 shadow-lg">
      <span className="text-sm font-medium">{selectedIds.length} selected</span>
      <div className="ml-auto flex gap-2">
        <Button variant="ghost" size="sm" onClick={onClear}><X /> Clear</Button>
        <Button variant="destructive" size="sm" onClick={() => setOpen(true)}><Trash2 /> Delete</Button>
      </div>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selectedIds.length} recording(s)?</AlertDialogTitle>
            <AlertDialogDescription>This permanently removes the selected recordings and their files.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={doDelete}>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

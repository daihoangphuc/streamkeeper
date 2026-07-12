import { useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { Trash2 } from "lucide-react"
import { useDeleteWebhook, type WebhookOut } from "@/features/webhooks/hooks"
import { pathPredicate } from "@/lib/query"
import { toast } from "@/components/ui/sonner"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog"

export function WebhookList({ webhooks }: { webhooks: WebhookOut[] }) {
  const queryClient = useQueryClient()
  const [pendingId, setPendingId] = useState<string | null>(null)
  const remove = useDeleteWebhook({
    mutation: {
      onSuccess: () => { queryClient.invalidateQueries({ predicate: pathPredicate("/webhooks") }); toast.success("Webhook deleted") },
      onError: (e: unknown) => toast.error((e as Error)?.message ?? "Delete failed"),
    },
  })

  return (
    <div className="space-y-3">
      {webhooks.map((wh) => (
        <Card key={wh.id}>
          <CardContent className="flex items-center gap-3 p-4">
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{wh.url}</div>
              <div className="mt-1 flex flex-wrap gap-1">
                {wh.event_types.map((ev) => <Badge key={ev} variant="secondary">{ev}</Badge>)}
                {!wh.is_enabled ? <Badge variant="warning">disabled</Badge> : null}
              </div>
            </div>
            <Button variant="ghost" size="icon" aria-label={`Delete webhook ${wh.url}`} onClick={() => setPendingId(wh.id)}>
              <Trash2 className="text-status-error" />
            </Button>
          </CardContent>
        </Card>
      ))}
      <AlertDialog open={pendingId !== null} onOpenChange={(o) => !o && setPendingId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete webhook?</AlertDialogTitle>
            <AlertDialogDescription>This endpoint will stop receiving notification deliveries.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (pendingId) remove.mutate({ webhookId: pendingId }); setPendingId(null) }}>
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

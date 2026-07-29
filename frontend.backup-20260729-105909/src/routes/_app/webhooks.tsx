import { createFileRoute } from "@tanstack/react-router"
import { Webhook } from "lucide-react"
import { useListWebhooks } from "@/features/webhooks/hooks"
import { WebhookForm } from "@/features/webhooks/components/WebhookForm"
import { WebhookList } from "@/features/webhooks/components/WebhookList"
import { EmptyState, ErrorState, TableSkeleton } from "@/components/shared/states"

export const Route = createFileRoute("/_app/webhooks")({ component: WebhooksPage })

function WebhooksPage() {
  const webhooks = useListWebhooks()

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Webhooks</h1>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <WebhookForm />
        <div>
          {webhooks.isLoading ? (
            <TableSkeleton rows={3} cols={2} />
          ) : webhooks.isError ? (
            <ErrorState message={(webhooks.error as Error)?.message} onRetry={() => webhooks.refetch()} />
          ) : (webhooks.data ?? []).length === 0 ? (
            <EmptyState icon={Webhook} title="No webhooks" description="Add a webhook to get notified when recordings start, finish, or fail." />
          ) : (
            <WebhookList webhooks={webhooks.data ?? []} />
          )}
        </div>
      </div>
    </div>
  )
}

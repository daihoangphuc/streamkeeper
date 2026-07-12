import { createFileRoute } from "@tanstack/react-router"
import { Users } from "lucide-react"
import { useListTargets } from "@/features/targets/hooks"
import { TargetsTable } from "@/features/targets/components/TargetsTable"
import { AddTargetDialog } from "@/features/targets/components/AddTargetDialog"
import { EmptyState, ErrorState, TableSkeleton } from "@/components/shared/states"

export const Route = createFileRoute("/_app/targets/")({ component: TargetsPage })

function TargetsPage() {
  const targets = useListTargets()

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Targets</h1>
        <AddTargetDialog />
      </div>
      {targets.isLoading ? (
        <TableSkeleton rows={6} cols={5} />
      ) : targets.isError ? (
        <ErrorState message={(targets.error as Error)?.message} onRetry={() => targets.refetch()} />
      ) : (targets.data ?? []).length === 0 ? (
        <EmptyState
          icon={Users}
          title="No targets yet"
          description="Add a creator to start watching their live status and recording streams automatically."
          action={<AddTargetDialog />}
        />
      ) : (
        <TargetsTable targets={targets.data ?? []} />
      )}
    </div>
  )
}

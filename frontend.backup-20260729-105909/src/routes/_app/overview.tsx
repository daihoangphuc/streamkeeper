import { createFileRoute, Link } from "@tanstack/react-router"
import { Plus } from "lucide-react"
import { useListTargets } from "@/features/targets/hooks"
import { useListRecordings } from "@/features/recordings/hooks"
import { HeadlineStat, SecondaryStat } from "@/features/overview/components/StatCards"
import { ActivityFeed } from "@/features/overview/components/ActivityFeed"
import { AddTargetDialog } from "@/features/targets/components/AddTargetDialog"
import { EmptyState, ErrorState, TableSkeleton } from "@/components/shared/states"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import { formatBytes } from "@/lib/format"
import { Radio } from "lucide-react"

export const Route = createFileRoute("/_app/overview")({ component: OverviewPage })

const recordingsParams = { limit: 200 }

function OverviewPage() {
  const targets = useListTargets()
  const recordings = useListRecordings(recordingsParams)

  if (targets.isLoading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-40 w-full max-w-md rounded-xl" />
        <TableSkeleton rows={3} cols={3} />
      </div>
    )
  }
  if (targets.isError) {
    return <ErrorState message={(targets.error as Error)?.message} onRetry={() => targets.refetch()} />
  }

  const targetList = targets.data ?? []
  if (targetList.length === 0) {
    return (
      <EmptyState
        icon={Radio}
        title="Welcome to StreamKeeper"
        description="Add your first target to start watching a creator's live status and automatically record their streams."
        action={<AddTargetDialog />}
      />
    )
  }

  const liveCount = targetList.filter((t) => t.is_live).length
  const recs = recordings.data ?? []
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  const thisWeek = recs.filter((r) => new Date(r.created_at).getTime() >= weekAgo).length
  const storage = recs.reduce((sum, r) => sum + (r.file_size_bytes ?? 0), 0)

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">Overview</h1>
        <AddTargetDialog />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="lg:col-span-1">
          <HeadlineStat value={liveCount} live={liveCount > 0} />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 lg:col-span-2">
          <SecondaryStat label="Targets watched" value={targetList.length} />
          <SecondaryStat label="Recordings this week" value={recordings.isLoading ? "\u2026" : thisWeek} />
          <SecondaryStat label="Storage used" value={recordings.isLoading ? "\u2026" : formatBytes(storage)} />
        </div>
      </div>
      <ActivityFeed />
      <div>
        <Button asChild variant="outline">
          <Link to="/targets"><Plus /> Manage targets</Link>
        </Button>
      </div>
    </div>
  )
}

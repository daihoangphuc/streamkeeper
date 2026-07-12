import { createFileRoute, Link } from "@tanstack/react-router"
import { ArrowLeft } from "lucide-react"
import { useGetTarget, useListTargetSessions } from "@/features/targets/hooks"
import { TargetStatusBadge } from "@/components/shared/StatusBadge"
import { SessionHistoryTable } from "@/features/targets/components/SessionHistoryTable"
import { TargetSettingsPanel } from "@/features/targets/components/TargetSettingsPanel"
import { ErrorState, TableSkeleton } from "@/components/shared/states"
import { Card, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { formatRelative } from "@/lib/format"

export const Route = createFileRoute("/_app/targets/$targetId")({ component: TargetDetailPage })

function TargetDetailPage() {
  const { targetId } = Route.useParams()
  const target = useGetTarget(targetId)
  const sessions = useListTargetSessions(targetId)

  return (
    <div className="space-y-6">
      <Button asChild variant="ghost" size="sm" className="-ml-2">
        <Link to="/targets"><ArrowLeft /> Back to targets</Link>
      </Button>

      {target.isLoading ? (
        <Skeleton className="h-28 w-full rounded-xl" />
      ) : target.isError ? (
        <ErrorState message={(target.error as Error)?.message} onRetry={() => target.refetch()} />
      ) : target.data ? (
        <>
          <Card>
            <CardHeader className="gap-4 space-y-0 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1">
                <CardTitle className="text-xl">@{target.data.username}</CardTitle>
                <div className="flex items-center gap-2">
                  <Badge variant="secondary">{target.data.platform}</Badge>
                  <span className="text-sm text-muted-foreground">Last live {formatRelative(target.data.last_live_at)}</span>
                </div>
              </div>
              <TargetStatusBadge status={target.data.status} isLive={target.data.is_live} />
            </CardHeader>
          </Card>

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            <div className="space-y-3 lg:col-span-2">
              <h2 className="text-lg font-semibold">Session history</h2>
              {sessions.isLoading ? (
                <TableSkeleton rows={4} cols={5} />
              ) : sessions.isError ? (
                <ErrorState message={(sessions.error as Error)?.message} onRetry={() => sessions.refetch()} />
              ) : (
                <SessionHistoryTable sessions={sessions.data ?? []} />
              )}
            </div>
            <div className="lg:col-span-1">
              <TargetSettingsPanel target={target.data} />
            </div>
          </div>
        </>
      ) : null}
    </div>
  )
}

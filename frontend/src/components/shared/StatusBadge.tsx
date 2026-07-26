import { Badge } from "@/components/ui/badge"
import { LiveDot } from "@/components/shared/LiveDot"
import { CircleDot, CirclePause, TriangleAlert, CircleHelp, Loader2 } from "lucide-react"

/*
 * Single source of truth for status presentation. Color is never the only
 * signal -- each badge carries text and an icon (or the pulsing live dot), so
 * it is legible to color-blind users and screen readers (WCAG 1.4.1).
 */
type Variant = "live" | "idle" | "warning" | "error"

const TARGET_STATUS: Record<string, { label: string; variant: Variant }> = {
  active: { label: "Watching", variant: "idle" },
  paused: { label: "Paused", variant: "idle" },
  error: { label: "Error", variant: "error" },
  not_found: { label: "Not found", variant: "warning" },
}

const SESSION_STATUS: Record<string, { label: string; variant: Variant }> = {
  pending: { label: "Pending", variant: "warning" },
  claimed: { label: "Claimed", variant: "warning" },
  recording: { label: "Recording", variant: "live" },
  finalizing: { label: "Đang xử lý...", variant: "warning" },
  closing: { label: "Đang xử lý...", variant: "warning" },
  uploading: { label: "Đang xử lý...", variant: "warning" },
  completed: { label: "Completed", variant: "idle" },
  failed: { label: "Failed", variant: "error" },
  orphaned: { label: "Orphaned", variant: "error" },
}

function Icon({ variant }: { variant: Variant }) {
  if (variant === "live") return <LiveDot />
  if (variant === "warning") return <TriangleAlert className="size-3" />
  if (variant === "error") return <TriangleAlert className="size-3" />
  return <CirclePause className="size-3" />
}

export function TargetStatusBadge({ status, isLive }: { status: string; isLive?: boolean }) {
  if (isLive) {
    return (
      <Badge variant="live">
        <LiveDot />
        Live
      </Badge>
    )
  }
  const meta = TARGET_STATUS[status] ?? { label: status, variant: "idle" as Variant }
  return (
    <Badge variant={meta.variant}>
      <Icon variant={meta.variant} />
      {meta.label}
    </Badge>
  )
}

export function SessionStatusBadge({ status }: { status: string }) {
  const isProcessing = status === "finalizing" || status === "closing" || status === "uploading"
  const meta = SESSION_STATUS[status] ?? { label: status, variant: "idle" as Variant }
  return (
    <Badge variant={meta.variant}>
      {isProcessing ? (
        <Loader2 className="size-3 animate-spin" />
      ) : meta.variant === "live" ? (
        <LiveDot />
      ) : (
        <CircleDot className="size-3" />
      )}
      {meta.label}
    </Badge>
  )
}

export function GenericBadge({ label }: { label: string }) {
  return (
    <Badge variant="idle">
      <CircleHelp className="size-3" />
      {label}
    </Badge>
  )
}

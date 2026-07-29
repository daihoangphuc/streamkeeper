import { useConnectionStore, type ConnectionStatus as Status } from "@/features/realtime/connection"
import { cn } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

const META: Record<Status, { label: string; dot: string; text: string }> = {
  open: { label: "Live updates connected", dot: "bg-status-live", text: "Live" },
  connecting: { label: "Connecting to live updates\u2026", dot: "bg-status-warning", text: "Connecting" },
  reconnecting: { label: "Reconnecting to live updates\u2026", dot: "bg-status-warning", text: "Reconnecting" },
  closed: { label: "Live updates disconnected", dot: "bg-status-error", text: "Offline" },
}

export function ConnectionStatus() {
  const status = useConnectionStore((s) => s.status)
  const meta = META[status]
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <div
            className="flex items-center gap-2 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            <span className={cn("size-2 rounded-full", meta.dot, status === "open" && "sk-live-dot")} aria-hidden="true" />
            <span className="hidden sm:inline">{meta.text}</span>
            <span className="sr-only">{meta.label}</span>
          </div>
        </TooltipTrigger>
        <TooltipContent>{meta.label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

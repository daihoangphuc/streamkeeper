import { cn } from "@/lib/utils"

// A pulsing dot for "happening right now". Motion is disabled under
// prefers-reduced-motion (see globals.css) so it degrades to a static dot.
export function LiveDot({ className }: { className?: string }) {
  return (
    <span className={cn("relative inline-flex size-2", className)} aria-hidden="true">
      <span className="sk-live-dot absolute inline-flex size-2 rounded-full bg-status-live" />
      <span className="relative inline-flex size-2 rounded-full bg-status-live" />
    </span>
  )
}

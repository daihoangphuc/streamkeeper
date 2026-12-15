import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const ACCENT_CLASS = {
  live: "border-status-live-border bg-status-live-soft text-status-live-text",
  record: "border-coral-border bg-coral-soft text-coral-text",
  signal: "border-cobalt-border bg-cobalt-soft text-cobalt-text",
  success: "border-success/28 bg-success/12 text-success",
  warn: "border-warn/30 bg-warn/12 text-warn",
  primary: "border-coral-border bg-coral-soft text-coral-text",
  muted: "border-border-subtle bg-surface-2 text-muted-foreground",
} as const;

export interface KpiCardProps {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
  note?: ReactNode;
  accent?: "live" | "record" | "signal" | "success" | "warn" | "primary" | "muted";
  featured?: boolean;
  className?: string;
}

export function KpiCard({
  icon,
  label,
  value,
  note,
  accent = "signal",
  featured = false,
  className,
}: KpiCardProps) {
  return (
    <div
      className={cn(
        "relative min-w-0 overflow-hidden p-4 transition-colors",
        featured ? "card-featured rounded-2xl" : "panel",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="metric-label truncate">{label}</span>
        {icon != null && icon !== false ? (
          <span
            aria-hidden="true"
            className={cn(
              "grid h-8 w-8 shrink-0 place-items-center rounded-xl border text-sm",
              ACCENT_CLASS[accent],
            )}
          >
            {icon}
          </span>
        ) : null}
      </div>
      <div className="mt-2.5 flex items-baseline gap-1">
        <span className="metric-value truncate">{value}</span>
      </div>
      {note != null && note !== false ? (
        <div className="metric-note mt-1.5 truncate">{note}</div>
      ) : null}
    </div>
  );
}

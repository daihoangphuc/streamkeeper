import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const ACCENT_CLASS = {
  live: "text-live bg-live/10",
  record: "text-record bg-record/10",
  signal: "text-signal bg-signal/10",
  success: "text-success bg-success/10",
  warn: "text-warn bg-warn/10",
  primary: "text-primary bg-primary/10",
  muted: "text-muted-foreground bg-surface-2",
} as const;

export interface KpiCardProps {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
  note?: ReactNode;
  accent?: "live" | "record" | "signal" | "success" | "warn" | "primary" | "muted";
  className?: string;
}

export function KpiCard({ icon, label, value, note, accent = "signal", className }: KpiCardProps) {
  return (
    <div className={cn("panel relative min-w-0 overflow-hidden p-4", className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="metric-label truncate">{label}</span>
        {icon != null && icon !== false ? (
          <span
            aria-hidden="true"
            className={cn(
              "grid h-7 w-7 shrink-0 place-items-center rounded-md text-sm",
              ACCENT_CLASS[accent],
            )}
          >
            {icon}
          </span>
        ) : null}
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="metric-value truncate">{value}</span>
      </div>
      {note != null && note !== false ? (
        <div className="metric-note mt-1 truncate">{note}</div>
      ) : null}
    </div>
  );
}

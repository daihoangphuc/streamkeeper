import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface KpiCardProps {
  icon?: ReactNode;
  label: string;
  value: ReactNode;
  note?: ReactNode;
  accent?: "live" | "record" | "signal" | "success" | "warn" | "primary" | "muted";
  className?: string;
}

export function KpiCard({
  icon,
  label,
  value,
  note,
  accent = "signal",
  className,
}: KpiCardProps) {
  const accentMap = {
    live: "text-live bg-live/10",
    record: "text-record bg-record/10",
    signal: "text-signal bg-signal/10",
    success: "text-success bg-success/10",
    warn: "text-warn bg-warn/10",
    primary: "text-primary bg-primary/10",
    muted: "text-muted-foreground bg-surface-2",
  } as const;

  return (
    <div className={cn("panel relative overflow-hidden p-4", className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="font-sans text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">
          {label}
        </span>
        {icon && (
          <span
            className={cn(
              "grid h-7 w-7 shrink-0 place-items-center rounded-md text-sm",
              accentMap[accent],
            )}
          >
            {icon}
          </span>
        )}
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="text-2xl sm:text-3xl font-bold tabular-nums tracking-tight text-foreground truncate">
          {value}
        </span>
      </div>
      {note && <div className="mt-1 text-[11px] text-muted-foreground truncate">{note}</div>}
    </div>
  );
}


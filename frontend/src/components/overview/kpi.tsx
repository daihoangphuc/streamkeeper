/* eslint-disable react-refresh/only-export-components */

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

const ACCENT_CHIP = {
  live: "border-status-live-border bg-status-live-soft text-status-live-text",
  record: "border-coral-border bg-coral-soft text-coral-text",
  signal: "border-cobalt-border bg-cobalt-soft text-cobalt-text",
  success: "border-success/28 bg-success/12 text-success",
} as const;

/* Subtle channel-strip top accent edge. */
const ACCENT_EDGE = {
  live: "border-t-status-live",
  record: "border-t-primary-fill",
  signal: "border-t-chart-2",
  success: "border-t-success",
} as const;

export function Kpi({
  icon,
  label,
  value,
  note,
  accent,
  hint,
  featured = false,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  note: string;
  accent: "live" | "record" | "signal" | "success";
  /** Optional native tooltip explaining how the figure is computed. */
  hint?: string;
  /** Highlight primary KPI with dual-tone coral/cobalt ambient card surface. */
  featured?: boolean;
}) {
  return (
    <div
      className={cn(
        "relative min-w-0 overflow-hidden p-4 transition-colors",
        featured ? "card-featured rounded-2xl" : cn("panel border-t-2", ACCENT_EDGE[accent]),
      )}
      title={hint}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="metric-label truncate">{label}</span>
        <span
          aria-hidden="true"
          className={cn(
            "grid h-8 w-8 shrink-0 place-items-center rounded-xl border",
            ACCENT_CHIP[accent],
          )}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2.5 flex items-baseline gap-1">
        <span className="metric-value truncate">{value}</span>
      </div>
      <div className="metric-note mt-1.5 truncate">{note}</div>
    </div>
  );
}

export function TrendStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="panel-raised flex min-h-[82px] min-w-0 flex-col justify-between p-3.5">
      <div className="min-w-0">
        <div className="metric-label truncate">{label}</div>
        <div className="mt-1 truncate font-display text-lg font-semibold tabular-nums tracking-tight text-foreground">
          {value}
        </div>
      </div>
      <div className="metric-note mt-1 min-h-[15px] truncate leading-tight">{note || "\u00A0"}</div>
    </div>
  );
}

export function PanelHeader({
  eyebrow,
  title,
  action,
}: {
  eyebrow: string;
  title: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-3.5 sm:gap-3 sm:px-5">
      <div className="min-w-0">
        <div className="section-eyebrow truncate">{eyebrow}</div>
        <h2 className="section-heading truncate">{title}</h2>
      </div>
      {action}
    </div>
  );
}

export type OverviewEventColor = "failed" | "completed" | "started" | "webhook";

export function eventColor(type: string) {
  if (type.includes("failed")) return "bg-destructive";
  if (type.includes("completed")) return "bg-success";
  if (type.includes("started") || type.includes("live")) return "bg-live";
  if (type.includes("webhook")) return "bg-signal";
  return "bg-muted-foreground";
}

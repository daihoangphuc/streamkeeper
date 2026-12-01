/* eslint-disable react-refresh/only-export-components */

import type { ReactNode } from "react";

import { cn } from "@/lib/utils";

const ACCENT_CLASS = {
  live: "text-live",
  record: "text-record",
  signal: "text-signal",
  success: "text-success",
} as const;

/* Channel-strip edge: the only place colour is used structurally. */
const ACCENT_EDGE = {
  live: "border-t-live",
  record: "border-t-record",
  signal: "border-t-signal",
  success: "border-t-success",
} as const;

export function Kpi({
  icon,
  label,
  value,
  note,
  accent,
  hint,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  note: string;
  accent: "live" | "record" | "signal" | "success";
  /** Optional native tooltip explaining how the figure is computed. */
  hint?: string;
}) {
  return (
    <div
      className={cn("panel relative min-w-0 overflow-hidden border-t-2 p-4", ACCENT_EDGE[accent])}
      title={hint}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="metric-label truncate">{label}</span>
        <span
          aria-hidden="true"
          className={`grid h-7 w-7 shrink-0 place-items-center rounded-md bg-surface-2 ${ACCENT_CLASS[accent]}`}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="metric-value truncate">{value}</span>
      </div>
      <div className="metric-note mt-1 truncate">{note}</div>
    </div>
  );
}

export function TrendStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="panel-raised flex min-h-[82px] min-w-0 flex-col justify-between p-3">
      <div className="min-w-0">
        <div className="metric-label truncate">{label}</div>
        <div className="mt-1 truncate text-lg font-semibold tabular-nums tracking-tight">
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
    <div className="flex min-w-0 items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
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

/* eslint-disable react-refresh/only-export-components */

import type { ReactNode } from "react";

export function Kpi({
  icon,
  label,
  value,
  note,
  accent,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  note: string;
  accent: "live" | "record" | "signal" | "success";
}) {
  const accentMap = {
    live: "text-live",
    record: "text-record",
    signal: "text-signal",
    success: "text-success",
  } as const;
  return (
    <div className="panel relative overflow-hidden p-4">
      <div className="flex items-center justify-between">
        <span className="font-sans text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {label}
        </span>
        <span
          className={`grid h-7 w-7 place-items-center rounded-md bg-surface-2 ${accentMap[accent]}`}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2 flex items-baseline gap-1">
        <span className="text-3xl font-bold tabular-nums tracking-tight">{value}</span>
      </div>
      <div className="mt-1 text-[11px] text-muted-foreground">{note}</div>
    </div>
  );
}

export function TrendStat({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="panel-raised p-3 flex flex-col justify-between min-h-[82px]">
      <div>
        <div className="font-sans text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">
          {label}
        </div>
        <div className="mt-1 text-lg font-semibold tabular-nums tracking-tight truncate">
          {value}
        </div>
      </div>
      <div className="mt-1 text-[10px] text-muted-foreground min-h-[15px] truncate leading-tight">
        {note || "\u00A0"}
      </div>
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
    <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
      <div className="min-w-0">
        <div className="font-sans text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {eyebrow}
        </div>
        <div className="truncate text-sm font-semibold">{title}</div>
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

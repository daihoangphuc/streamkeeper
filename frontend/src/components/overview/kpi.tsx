/* eslint-disable react-refresh/only-export-components */

import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";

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

export type OverviewLinkTarget =
  | { to: "/targets"; search?: { q?: string; status?: string } }
  | { to: "/recordings"; search?: { q?: string; target?: string; from?: string; to?: string } }
  | { to: "/revenue" }
  | { to: "/users"; search?: { q?: string; role?: string; plan?: string } }
  | { hash: string };

function renderOverviewLink(
  link: OverviewLinkTarget,
  className: string,
  title: string | undefined,
  ariaLabel: string,
  children: ReactNode,
) {
  if ("hash" in link) {
    return (
      <a href={`#${link.hash}`} className={className} title={title} aria-label={ariaLabel}>
        {children}
      </a>
    );
  }
  if (link.to === "/targets") {
    return (
      <Link
        to="/targets"
        search={link.search}
        className={className}
        title={title}
        aria-label={ariaLabel}
      >
        {children}
      </Link>
    );
  }
  if (link.to === "/recordings") {
    return (
      <Link
        to="/recordings"
        search={link.search}
        className={className}
        title={title}
        aria-label={ariaLabel}
      >
        {children}
      </Link>
    );
  }
  if (link.to === "/users") {
    return (
      <Link
        to="/users"
        search={link.search}
        className={className}
        title={title}
        aria-label={ariaLabel}
      >
        {children}
      </Link>
    );
  }
  return (
    <Link to="/revenue" className={className} title={title} aria-label={ariaLabel}>
      {children}
    </Link>
  );
}

export function Kpi({
  icon,
  label,
  value,
  note,
  accent,
  hint,
  featured = false,
  link,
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
  /** Optional drill-down destination making the whole KPI card clickable. */
  link?: OverviewLinkTarget;
}) {
  const baseClass = cn(
    "relative min-w-0 overflow-hidden p-4 transition-[border-color,background-color,box-shadow,transform] duration-150",
    featured ? "card-featured rounded-2xl" : cn("panel border-t-2", ACCENT_EDGE[accent]),
    link &&
      "group block text-left hover:border-border-accent-coral hover:bg-surface-2/60 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
  );

  const content = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="metric-label truncate">{label}</span>
        <span
          aria-hidden="true"
          className={cn(
            "grid h-8 w-8 shrink-0 place-items-center rounded-xl border transition-transform duration-150",
            ACCENT_CHIP[accent],
            link && "group-hover:scale-105",
          )}
        >
          {icon}
        </span>
      </div>
      <div className="mt-2.5 flex items-baseline gap-1">
        <span className="metric-value truncate">{value}</span>
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <div className="metric-note min-w-0 flex-1 truncate">{note}</div>
        {link ? (
          <ArrowUpRight
            className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-[color,transform,opacity] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary"
            aria-hidden="true"
          />
        ) : null}
      </div>
    </>
  );

  if (link) {
    return renderOverviewLink(link, baseClass, hint, `${label}: ${value} (${note})`, content);
  }

  return (
    <div className={baseClass} title={hint}>
      {content}
    </div>
  );
}

export function TrendStat({
  label,
  value,
  note,
  onClick,
  ariaLabel,
}: {
  label: string;
  value: string;
  note?: string;
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const inner = (
    <>
      <div className="min-w-0">
        <div className="flex items-center justify-between gap-1.5">
          <div className="metric-label truncate">{label}</div>
          {onClick ? (
            <ArrowUpRight
              className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60 transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary"
              aria-hidden="true"
            />
          ) : null}
        </div>
        <div className="mt-1 truncate font-display text-lg font-semibold tabular-nums tracking-tight text-foreground">
          {value}
        </div>
      </div>
      <div className="metric-note mt-1 min-h-[15px] truncate leading-tight">{note || "\u00A0"}</div>
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel ?? `${label}: ${value}`}
        className="group panel-raised flex min-h-[82px] w-full min-w-0 cursor-pointer flex-col justify-between p-3.5 text-left transition-[border-color,background-color,transform] duration-150 hover:border-border-accent-coral hover:bg-surface-2/80 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {inner}
      </button>
    );
  }

  return (
    <div className="panel-raised flex min-h-[82px] min-w-0 flex-col justify-between p-3.5">
      {inner}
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
    <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border-subtle px-4 py-3.5 sm:gap-3 sm:px-5">
      <div className="min-w-0 flex-1">
        <div className="section-eyebrow truncate">{eyebrow}</div>
        <h2 className="section-heading truncate">{title}</h2>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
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

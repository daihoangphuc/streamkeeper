/**
 * Centralized Chart Design Tokens & Utility Classes
 *
 * Palette alignment:
 * - Primary Series   : Vibrant Coral (#FC734D dark / #F05E36 light) -> `--chart-1`
 * - Secondary Series : Electric Blue / Royal Cobalt (#3B82F6 / #09318D) -> `--chart-2` / `--chart-3`
 * - Positive / Live  : Emerald (#10B981 / #059669) -> `--chart-4`
 * - Warning / Queued : Amber (#F59E0B / #D97706) -> `--chart-5`
 */

export const CHART_TOKENS = {
  primary: "var(--chart-1)",
  secondary: "var(--chart-2)",
  cobalt: "var(--chart-3)",
  positive: "var(--chart-4)",
  warning: "var(--chart-5)",
  grid: "var(--chart-grid)",
} as const;

export const CHART_CLASSES = {
  gridLine: "border-t border-dashed border-chart-grid",
  primaryBar: "bg-gradient-to-t from-chart-1/35 via-chart-1/75 to-chart-1",
  primaryBarActive: "bg-chart-1 opacity-100 ring-2 ring-chart-1/60",
  secondaryStroke: "text-chart-2",
  secondaryDot: "border-surface-1 bg-chart-2",
  tooltipSurface:
    "rounded-xl border border-border-hover bg-popover px-3 py-2.5 text-xs text-popover-foreground shadow-(--shadow-popover) backdrop-blur-xl",
} as const;

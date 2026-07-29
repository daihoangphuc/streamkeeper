/**
 * Real backend health surfaces, replacing the previously hardcoded
 * "124.6 GB of 200 GB · healthy" widget and the fake "api · 24ms" chip.
 *
 * Data comes exclusively from the three public Health routes (doc §5) through
 * `@/lib/api-client`. The documentation marks their response shapes as
 * "⚠️ CẦN XÁC NHẬN", so nothing here interprets body fields — we only show what
 * the transport proves: reachability, HTTP status, latency, metric volume.
 */

import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";
import { useHealth, type HealthState } from "@/hooks/use-health";

function fmtKb(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function statusColor(state: HealthState) {
  if (state.status === "ok") return "text-success";
  if (state.status === "degraded") return "text-primary";
  if (state.status === "loading") return "text-muted-foreground";
  return "text-destructive";
}

function statusLabel(state: HealthState) {
  switch (state.status) {
    case "ok":
      return "healthy";
    case "degraded":
      return "degraded";
    case "loading":
      return "checking…";
    default:
      return "unreachable";
  }
}

/** Sidebar card: live backend status instead of invented storage numbers. */
export function HealthSidebarCard() {
  const health = useHealth();
  const loading = health.status === "loading";

  return (
    <div className="rounded-md border border-sidebar-border bg-sidebar-accent/40 p-3">
      <div className="mb-1 flex items-center justify-between">
        <span className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
          backend
        </span>
        <span
          className={`flex items-center gap-1 font-mono text-[10px] ${statusColor(health)}`}
          aria-live="polite"
        >
          {loading && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
          {statusLabel(health)}
        </span>
      </div>

      {loading && !health.healthz ? (
        <div className="space-y-1.5">
          <div className="h-1.5 animate-pulse rounded-full bg-background" />
          <div className="h-3 w-2/3 animate-pulse rounded bg-background" />
        </div>
      ) : health.status === "error" ? (
        <div className="space-y-1.5">
          <div className="flex items-start gap-1.5 text-[11px] text-destructive">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            <span className="leading-snug">{health.error?.title ?? "Không gọi được backend"}</span>
          </div>
          <button
            type="button"
            onClick={() => void health.refresh()}
            className="flex items-center gap-1 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
          >
            <RefreshCw className="h-3 w-3" /> Thử lại
          </button>
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">/healthz</span>
            <span className="font-mono tabular-nums">
              {health.healthz ? `${health.healthz.status} · ${health.healthz.latencyMs}ms` : "—"}
            </span>
          </div>
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">/readyz</span>
            <span className="font-mono tabular-nums">
              {health.readyz ? `${health.readyz.status} · ${health.readyz.latencyMs}ms` : "fail"}
            </span>
          </div>
          <div className="flex justify-between text-[11px] text-muted-foreground">
            <span className="font-mono">/metrics</span>
            <span className="font-mono tabular-nums">
              {health.metrics
                ? `${health.metrics.sampleCount} series · ${fmtKb(health.metrics.byteSize)}`
                : "fail"}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

/** Topbar chip: real round-trip latency of GET /healthz. */
export function ApiHealthChip() {
  const health = useHealth();

  if (health.status === "loading" && !health.healthz) {
    return (
      <div className="hidden items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground md:flex">
        <Loader2 className="h-3 w-3 animate-spin" />
        api · checking…
      </div>
    );
  }

  if (health.status === "error") {
    return (
      <button
        type="button"
        onClick={() => void health.refresh()}
        title={`${health.error?.title ?? ""} — ${health.error?.message ?? ""}`}
        className="hidden items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 font-mono text-[11px] text-destructive md:flex"
      >
        <AlertTriangle className="h-3 w-3" />
        api · offline
      </button>
    );
  }

  const latency = health.healthz?.latencyMs;
  return (
    <div className="hidden items-center gap-2 rounded-md border border-border bg-surface px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground md:flex">
      <span
        className={`pulse-live h-1.5 w-1.5 rounded-full ${health.status === "degraded" ? "bg-primary" : "bg-success"}`}
      />
      api · {latency !== undefined ? `${latency}ms` : "—"}
    </div>
  );
}

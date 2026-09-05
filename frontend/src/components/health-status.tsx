/**
 * Real backend health surfaces, replacing the previously hardcoded
 * "124.6 GB of 200 GB · healthy" widget and the fake "api · 24ms" chip.
 *
 * Data comes exclusively from the three public Health routes (doc §5) through
 * `@/lib/api-client`. The documentation marks their response shapes as
 * "⚠️ CẦN XÁC NHẬN", so nothing here interprets body fields — we only show what
 * the transport proves: reachability, HTTP status, latency, metric volume.
 */

import { AlertTriangle, Loader2 } from "lucide-react";
import { useHealth } from "@/hooks/use-health";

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

/**
 * Real backend health surfaces, replacing the previously hardcoded
 * "124.6 GB of 200 GB · healthy" widget and the fake "api · 24ms" chip.
 *
 * Data comes exclusively from the public /healthz route (doc §5) through
 * `@/lib/api-client`. The documentation marks its response shape as
 * "⚠️ CẦN XÁC NHẬN", so nothing here interprets body fields — we only show what
 * the transport proves: reachability, HTTP status and round-trip latency.
 */

import { AlertTriangle, Loader2 } from "lucide-react";
import { useHealth } from "@/hooks/use-health";

/** Topbar chip: real round-trip latency of GET /healthz. */
export function ApiHealthChip() {
  const health = useHealth();

  if (health.status === "loading" && !health.healthz) {
    return (
      <div className="hidden items-center gap-2 rounded-full border border-border-subtle bg-surface/80 px-3 py-1.5 font-mono text-[11px] text-muted-foreground md:flex">
        <span className="sk-spinner inline-flex" aria-hidden="true">
          <Loader2 className="h-3 w-3" aria-hidden="true" />
        </span>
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
        aria-label="API offline — retry health check"
        className="hidden cursor-pointer items-center gap-2 rounded-full border border-destructive/40 bg-destructive/12 px-3 py-1.5 font-mono text-[11px] text-destructive transition-colors hover:bg-destructive/18 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex"
      >
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        api · offline
      </button>
    );
  }

  const latency = health.healthz?.latencyMs;
  return (
    <div className="hidden items-center gap-2 rounded-full border border-border-subtle bg-surface/80 px-3 py-1.5 font-mono text-[11px] text-muted-foreground md:flex">
      <span
        aria-hidden="true"
        className={`pulse-live h-1.5 w-1.5 rounded-full ${health.status === "degraded" ? "bg-warn text-warn" : "bg-status-live text-status-live"}`}
      />
      api · {latency !== undefined ? `${latency}ms` : "—"}
    </div>
  );
}

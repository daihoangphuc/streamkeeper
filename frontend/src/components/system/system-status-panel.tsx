import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  HardDrive,
  MemoryStick,
  RefreshCw,
  Server,
  XCircle,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { describeApiError } from "@/lib/api-client";
import { qk } from "@/lib/queries";
import { fetchSystemStatus } from "@/lib/system-api";
import { cn } from "@/lib/utils";

function formatMb(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value >= 1024 ? `${(value / 1024).toFixed(1)} GB` : `${Math.round(value)} MB`;
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

function errorText(error: unknown): string {
  const described = describeApiError(error);
  return described.hint ? `${described.message} · ${described.hint}` : described.message;
}

function StatCard({
  icon,
  label,
  value,
  hint,
  tone = "default",
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  hint?: string;
  tone?: "default" | "warning" | "danger" | "good";
}) {
  const toneClass =
    tone === "danger"
      ? "border-destructive/30 bg-destructive/12 text-destructive"
      : tone === "warning"
        ? "border-warn/30 bg-warn/12 text-warn"
        : tone === "good"
          ? "border-status-live-border bg-status-live-soft text-status-live-text"
          : "border-coral-border bg-coral-soft text-coral-text";
  return (
    <div className="panel-raised p-4">
      <div className="flex items-center gap-2">
        <span
          aria-hidden="true"
          className={cn("grid h-8 w-8 place-items-center rounded-xl border", toneClass)}
        >
          {icon}
        </span>
        <span className="data-label">{label}</span>
      </div>
      <div className="mt-3 truncate font-display text-xl font-bold tabular-nums sm:text-2xl">
        {value}
      </div>
      {hint ? <div className="mt-1 truncate text-xs text-muted-foreground">{hint}</div> : null}
    </div>
  );
}

export function SystemStatusPanel() {
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const { data, error, refetch } = useQuery({
    queryKey: qk.systemStatus(),
    queryFn: ({ signal }) => fetchSystemStatus(signal),
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
    staleTime: 5_000,
    retry: 1,
  });

  function handleManualRefresh() {
    setManualRefreshing(true);
    void refetch().finally(() => setManualRefreshing(false));
  }

  const memoryTone =
    data && data.memory.percent >= 85
      ? "danger"
      : data && data.memory.percent >= 70
        ? "warning"
        : "good";
  const cpuTone =
    data && data.cpu.percent >= 85 ? "danger" : data && data.cpu.percent >= 70 ? "warning" : "good";
  const disk = data?.disks[0];
  const diskTone =
    disk && disk.percent >= 90 ? "danger" : disk && disk.percent >= 75 ? "warning" : "good";

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 border-b border-border-subtle px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-3">
          <span className="grid h-8 w-8 place-items-center rounded-xl border border-coral-border bg-coral-soft text-coral-text">
            <Activity className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <div className="data-label" title="Server cache 5s · FE auto-refreshes every 10s">
              Realtime · cache 5s · poll 10s
            </div>
            <h2 className="font-display text-sm font-semibold">System Status</h2>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={handleManualRefresh}
          disabled={manualRefreshing}
        >
          <RefreshCw
            className={cn("h-4 w-4", manualRefreshing && "animate-spin")}
            aria-hidden="true"
          />
          <span className="sr-only">Refresh</span>
        </Button>
      </div>

      <div className="p-4 sm:p-5">
        {error ? (
          <div
            role="alert"
            className="mb-4 flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {errorText(error)}
          </div>
        ) : null}
        {!data && !error ? (
          <div role="status" aria-busy="true" aria-label="Loading server status">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="panel p-4">
                  <div className="flex items-center gap-2">
                    <div className="sk-shimmer h-7 w-7 rounded-md bg-surface-2" />
                    <div className="sk-shimmer h-3 w-12 rounded bg-surface-2" />
                  </div>
                  <div className="sk-shimmer mt-3 h-7 w-20 rounded bg-surface-2 sm:h-8" />
                  <div className="sk-shimmer mt-1.5 h-3.5 w-28 rounded bg-surface-2" />
                </div>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="rounded-md border border-border bg-surface-2/40 p-3">
                  <div className="sk-shimmer h-3 w-24 rounded bg-surface-2" />
                  <div className="sk-shimmer mt-2.5 h-5 w-32 rounded bg-surface-2" />
                  <div className="sk-shimmer mt-2 h-3.5 w-36 rounded bg-surface-2" />
                </div>
              ))}
            </div>
            <div className="mt-4 space-y-2">
              {Array.from({ length: 3 }).map((_, i) => (
                <div
                  key={i}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:flex-nowrap"
                >
                  <div className="sk-shimmer h-4 w-32 rounded bg-surface-2 sm:w-40" />
                  <div className="sk-shimmer order-last h-1.5 w-full rounded-full bg-surface-2 sm:order-none sm:flex-1" />
                  <div className="sk-shimmer ml-auto h-4 w-24 rounded bg-surface-2 sm:ml-0 sm:w-28" />
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {data ? (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatCard
                icon={<Cpu className="h-4 w-4" aria-hidden="true" />}
                label="CPU"
                value={`${data.cpu.percent}%`}
                hint={`${data.cpu.logical_cores} cores · load ${data.cpu.load_avg_1m ?? "—"} · quota ${data.cgroup.cpu_cores_quota ?? "∞"}`}
                tone={cpuTone}
              />
              <StatCard
                icon={<MemoryStick className="h-4 w-4" aria-hidden="true" />}
                label="RAM"
                value={`${data.memory.percent}%`}
                hint={`${formatMb(data.memory.used_mb)} / ${formatMb(data.memory.total_mb)}${data.cgroup.memory_limit_mb ? ` · cap ${formatMb(data.cgroup.memory_limit_mb)}` : ""}`}
                tone={memoryTone}
              />
              <StatCard
                icon={<HardDrive className="h-4 w-4" aria-hidden="true" />}
                label="Disk"
                value={disk ? `${disk.percent}%` : "—"}
                hint={
                  disk
                    ? `${formatMb(disk.free_mb)} free · ${disk.path.split(":")[0]}`
                    : "no disk path"
                }
                tone={diskTone}
              />
              <StatCard
                icon={<Server className="h-4 w-4" aria-hidden="true" />}
                label="Uptime"
                value={formatUptime(data.host.uptime_seconds)}
                hint={`API ${formatUptime(data.process.uptime_seconds)} · pid ${data.process.pid}`}
              />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="panel-raised p-3.5">
                <div className="data-label flex items-center gap-1.5">
                  <Database className="h-3 w-3" aria-hidden="true" /> Database
                </div>
                <div className="mt-2 flex items-center gap-2 text-sm">
                  {data.database.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                  )}
                  <span className="font-semibold">{data.database.backend}</span>
                  <span className="tabular-nums text-muted-foreground">
                    {data.database.latency_ms} ms
                  </span>
                </div>
                {data.database.error ? (
                  <p role="alert" className="mt-1 text-xs text-destructive">
                    {data.database.error}
                  </p>
                ) : null}
              </div>
              <div className="panel-raised p-3.5">
                <div className="data-label">Workers / Edge nodes</div>
                <div className="mt-2 text-sm tabular-nums">
                  <span className="font-semibold">{data.workers.online}</span>
                  <span className="text-muted-foreground"> / {data.workers.registered} online</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {data.workers.last_heartbeat_at
                    ? `heartbeat ${new Date(data.workers.last_heartbeat_at).toLocaleTimeString()}`
                    : "no heartbeat yet"}
                </div>
              </div>
              <div className="panel-raised p-3.5">
                <div className="data-label">Counters</div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                  <span>{data.counts.live_targets} live</span>
                  <span>{data.counts.active_sessions} recording</span>
                  <span>{data.counts.targets} targets</span>
                  <span>{data.counts.recordings} files</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  env {data.env} · cgroup {data.cgroup.version ?? "n/a"} · log events{" "}
                  <span title="Total emitted log events (ring buffer retains up to 1000 lines)">
                    {data.log_buffer}
                  </span>
                </div>
              </div>
            </div>

            {data.disks.length > 0 ? (
              <div className="mt-4 space-y-2">
                {data.disks.map((d) => {
                  const ratio = Math.min(1, Math.max(0, d.percent / 100));
                  return (
                    <div
                      key={d.path}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:flex-nowrap"
                    >
                      <span
                        className="min-w-0 flex-1 truncate font-mono text-muted-foreground sm:w-40 sm:flex-none"
                        title={d.path}
                      >
                        {d.path}
                      </span>
                      <div
                        role="progressbar"
                        aria-label={d.path}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(d.percent)}
                        className="order-last h-1.5 w-full overflow-hidden rounded-full bg-surface-2 sm:order-none sm:flex-1"
                      >
                        <div
                          className="h-full origin-left rounded-full bg-gradient-to-r from-cobalt via-primary-fill/80 to-primary-fill transition-transform duration-300"
                          style={{ transform: `scaleX(${ratio})` }}
                        />
                      </div>
                      <span className="shrink-0 text-right tabular-nums sm:w-28">
                        {formatMb(d.used_mb)} / {formatMb(d.total_mb)}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </section>
  );
}

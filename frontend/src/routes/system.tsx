import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  HardDrive,
  MemoryStick,
  Pause,
  Play,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describeApiError } from "@/lib/api-client";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  buildLogStreamUrl,
  fetchLogTicket,
  fetchSystemConfig,
  fetchSystemStatus,
  type SystemLogEvent,
} from "@/lib/system-api";

export const Route = createFileRoute("/system")({
  head: () => ({
    meta: [
      { title: "System — StreamKeeper" },
      {
        name: "description",
        content: "Server status, redacted configuration and real-time application logs.",
      },
    ],
  }),
  component: () => (
    <AdminGuard>
      <SystemPage />
    </AdminGuard>
  ),
});

function SystemPage() {
  const tr = useT();
  return (
    <>
      <Topbar title={tr("page.system.title")} subtitle={tr("page.system.subtitle")} />
      <div className="page-container mx-auto w-full max-w-6xl space-y-5">
        <StatusPanel />
        <ConfigPanel />
        <LogPanel />
      </div>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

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

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function errorText(error: unknown): string {
  const described = describeApiError(error);
  return described.hint ? `${described.message} · ${described.hint}` : described.message;
}

/* -------------------------------------------------------------------------- */
/* Status                                                                      */
/* -------------------------------------------------------------------------- */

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
      ? "text-red-500"
      : tone === "warning"
        ? "text-amber-500"
        : tone === "good"
          ? "text-emerald-500"
          : "text-primary";
  return (
    <div className="panel p-4">
      <div className="flex items-center gap-2">
        <span className={cn("grid h-7 w-7 place-items-center rounded-md bg-surface-2", toneClass)}>
          {icon}
        </span>
        <span className="data-label">{label}</span>
      </div>
      <div className="mt-3 text-2xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-1 truncate text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function StatusPanel() {
  const { data, isFetching, error, refetch } = useQuery({
    queryKey: ["system", "status"],
    queryFn: ({ signal }) => fetchSystemStatus(signal),
    refetchInterval: 10_000,
    staleTime: 5_000,
    retry: 1,
  });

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
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="flex items-center gap-3">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-surface-2 text-primary">
            <Activity className="h-4 w-4" />
          </span>
          <div>
            <div className="data-label" title="Server cache 5s · FE tự refresh mỗi 10s">
              Realtime · cache 5s · poll 10s
            </div>
            <div className="text-sm font-semibold">Trạng thái Server / System status</div>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void refetch()} disabled={isFetching}>
          <RefreshCw className={cn("h-4 w-4", isFetching && "animate-spin")} />
          <span className="sr-only">Refresh</span>
        </Button>
      </div>

      <div className="p-5">
        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">
            <AlertTriangle className="h-4 w-4" />
            {errorText(error)}
          </div>
        )}
        {!data && !error && (
          <div className="py-8 text-center text-sm text-muted-foreground">Đang tải…</div>
        )}

        {data && (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatCard
                icon={<Cpu className="h-4 w-4" />}
                label="CPU"
                value={`${data.cpu.percent}%`}
                hint={`${data.cpu.logical_cores} cores · load ${data.cpu.load_avg_1m ?? "—"} · quota ${data.cgroup.cpu_cores_quota ?? "∞"}`}
                tone={cpuTone}
              />
              <StatCard
                icon={<MemoryStick className="h-4 w-4" />}
                label="RAM"
                value={`${data.memory.percent}%`}
                hint={`${formatMb(data.memory.used_mb)} / ${formatMb(data.memory.total_mb)}${data.cgroup.memory_limit_mb ? ` · cap ${formatMb(data.cgroup.memory_limit_mb)}` : ""}`}
                tone={memoryTone}
              />
              <StatCard
                icon={<HardDrive className="h-4 w-4" />}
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
                icon={<Server className="h-4 w-4" />}
                label="Uptime"
                value={formatUptime(data.host.uptime_seconds)}
                hint={`API ${formatUptime(data.process.uptime_seconds)} · pid ${data.process.pid}`}
              />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-3">
              <div className="rounded-md border border-border bg-surface-2/40 p-3">
                <div className="data-label flex items-center gap-1.5">
                  <Database className="h-3 w-3" /> Database
                </div>
                <div className="mt-2 flex items-center gap-2 text-sm">
                  {data.database.ok ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                  ) : (
                    <XCircle className="h-4 w-4 text-red-500" />
                  )}
                  <span className="font-semibold">{data.database.backend}</span>
                  <span className="text-muted-foreground">{data.database.latency_ms} ms</span>
                </div>
                {data.database.error && (
                  <p className="mt-1 text-xs text-red-500">{data.database.error}</p>
                )}
              </div>
              <div className="rounded-md border border-border bg-surface-2/40 p-3">
                <div className="data-label">Workers / Edge nodes</div>
                <div className="mt-2 text-sm">
                  <span className="font-semibold">{data.workers.online}</span>
                  <span className="text-muted-foreground"> / {data.workers.registered} online</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {data.workers.last_heartbeat_at
                    ? `heartbeat ${new Date(data.workers.last_heartbeat_at).toLocaleTimeString()}`
                    : "chưa có heartbeat"}
                </div>
              </div>
              <div className="rounded-md border border-border bg-surface-2/40 p-3">
                <div className="data-label">Counters</div>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                  <span>{data.counts.live_targets} live</span>
                  <span>{data.counts.active_sessions} recording</span>
                  <span>{data.counts.targets} targets</span>
                  <span>{data.counts.recordings} files</span>
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  env {data.env} · cgroup {data.cgroup.version ?? "n/a"} · log events{" "}
                  <span title="Tổng số sự kiện log đã phát (bộ đệm giữ tối đa 1000 dòng)">
                    {data.log_buffer}
                  </span>
                </div>
              </div>
            </div>

            {data.disks.length > 0 && (
              <div className="mt-4 space-y-1.5">
                {data.disks.map((d) => (
                  <div key={d.path} className="flex items-center gap-3 text-xs">
                    <span
                      className="w-40 shrink-0 truncate font-mono text-muted-foreground"
                      title={d.path}
                    >
                      {d.path}
                    </span>
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
                      <div
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${d.percent}%` }}
                      />
                    </div>
                    <span className="w-24 shrink-0 text-right tabular-nums">
                      {formatMb(d.used_mb)} / {formatMb(d.total_mb)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Config                                                                      */
/* -------------------------------------------------------------------------- */

function ConfigPanel() {
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: ["system", "config"],
    queryFn: ({ signal }) => fetchSystemConfig(signal),
    staleTime: 60_000,
    retry: 1,
  });
  const [active, setActive] = useState(0);
  const group = data?.groups[Math.min(active, (data?.groups.length ?? 1) - 1)];

  return (
    <section className="panel">
      <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="flex items-center gap-3">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-surface-2 text-primary">
            <Database className="h-4 w-4" />
          </span>
          <div>
            <div className="data-label">Allowlist · secrets masked</div>
            <div className="text-sm font-semibold">Cấu hình Backend / Server config</div>
          </div>
        </div>
        <Button variant="ghost" size="sm" onClick={() => void refetch()} disabled={isFetching}>
          <RefreshCw className={cn("h-4 w-4", isFetching && "animate-spin")} />
          <span className="sr-only">Refresh</span>
        </Button>
      </div>

      <div className="p-5">
        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-500">
            <AlertTriangle className="h-4 w-4" />
            {errorText(error)}
          </div>
        )}
        {!data && !error && (
          <div className="py-8 text-center text-sm text-muted-foreground">Đang tải…</div>
        )}
        {data && (
          <>
            <div className="mb-4 flex flex-wrap gap-2">
              {data.groups.map((g, i) => (
                <Button
                  key={g.name}
                  variant={i === active ? "default" : "outline"}
                  size="sm"
                  onClick={() => setActive(i)}
                >
                  {g.label}
                </Button>
              ))}
            </div>
            {group && (
              <div className="grid grid-cols-1 gap-x-8 md:grid-cols-2">
                {group.items.map((item) => (
                  <div
                    key={item.key}
                    className="flex items-center justify-between gap-4 border-b border-border/60 py-2"
                  >
                    <span className="text-xs text-muted-foreground" title={item.key}>
                      {item.label}
                    </span>
                    <span
                      className={cn(
                        "max-w-[55%] truncate font-mono text-xs",
                        item.sensitive && "text-amber-500",
                      )}
                      title={formatValue(item.value)}
                    >
                      {formatValue(item.value)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-4 text-xs text-muted-foreground">
              {data.total} fields · chỉ đọc. Giá trị nhạy cảm hiển thị <code>******</code>; muốn đổi
              phải cập nhật biến môi trường backend.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Realtime log viewer                                                         */
/* -------------------------------------------------------------------------- */

const LEVELS = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] as const;

const LEVEL_ORDER: Record<string, number> = {
  DEBUG: 10,
  INFO: 20,
  WARNING: 30,
  ERROR: 40,
  CRITICAL: 50,
};

/**
 * Defense-in-depth: server lọc dòng MỚI theo level, nhưng dòng cũ đã nhận vẫn
 * nằm trong buffer cho tới khi effect clear chạy. Lọc lại ở client giúp đổi
 * level là ẩn ngay các dòng không khớp, không phụ thuộc timing của SSE.
 */
function filterLogEvents(events: SystemLogEvent[], level: string, query: string): SystemLogEvent[] {
  const min = LEVEL_ORDER[level.toUpperCase()] ?? 20;
  const needle = query.trim().toLowerCase();
  return events.filter((ev) => {
    const evLevel = LEVEL_ORDER[String(ev.level ?? "INFO").toUpperCase()] ?? 20;
    if (evLevel < min) return false;
    if (!needle) return true;
    return `${ev.event ?? ""} ${JSON.stringify(ev.fields ?? {})}`.toLowerCase().includes(needle);
  });
}

function levelColor(level: string): string {
  switch (level.toUpperCase()) {
    case "ERROR":
    case "CRITICAL":
      return "text-red-500";
    case "WARNING":
      return "text-amber-500";
    case "DEBUG":
      return "text-muted-foreground";
    default:
      return "text-emerald-500";
  }
}

function LogPanel() {
  const [events, setEvents] = useState<SystemLogEvent[]>([]);
  const [paused, setPaused] = useState(false);
  const [level, setLevel] = useState<string>("INFO");
  const [queryInput, setQuery] = useState("");
  const [query, setQueryDebounced] = useState("");
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const id = window.setTimeout(() => setQueryDebounced(queryInput.trim()), 400);
    return () => window.clearTimeout(id);
  }, [queryInput]);

  // Server chỉ gửi các dòng MỚI khớp filter — nó không thể thu hồi dòng INFO đã
  // nhận ở level trước. Phải xóa buffer khi đổi level/search thì danh sách mới
  // phản ánh đúng lựa chọn (nếu không, chọn WARNING+ vẫn thấy toàn INFO cũ).
  useEffect(() => {
    setEvents([]);
    setError(null);
  }, [level, query]);

  useEffect(() => {
    if (paused) return;
    let source: EventSource | null = null;
    let retry: number | undefined;
    let cancelled = false;

    const connect = async () => {
      try {
        const ticket = await fetchLogTicket();
        if (cancelled) return;
        source = new EventSource(buildLogStreamUrl(ticket, { level, q: query }));
        source.onopen = () => {
          setConnected(true);
          setError(null);
        };
        source.onmessage = (message) => {
          try {
            const payload = JSON.parse(message.data) as SystemLogEvent & { type?: string };
            if (payload.type === "hello") return;
            setEvents((prev) => [...prev.slice(-499), payload]);
          } catch {
            /* ignore malformed frame */
          }
        };
        source.onerror = () => {
          source?.close();
          source = null;
          setConnected(false);
          if (!cancelled) {
            setError("Kết nối log bị ngắt, đang thử lại…");
            retry = window.setTimeout(() => void connect(), 3000);
          }
        };
      } catch (err) {
        if (!cancelled) {
          setConnected(false);
          setError(errorText(err));
          retry = window.setTimeout(() => void connect(), 3000);
        }
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (retry) window.clearTimeout(retry);
      source?.close();
      setConnected(false);
    };
  }, [paused, level, query]);

  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [events, autoScroll]);

  const clear = useCallback(() => setEvents([]), []);
  // Lọc cả ở client: server đã lọc dòng mới, nhưng dòng cũ cần ẩn ngay khi đổi level.
  const visible = useMemo(() => filterLogEvents(events, level, query), [events, level, query]);

  return (
    <section className="panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
        <div className="flex items-center gap-3">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-surface-2 text-primary">
            <Terminal className="h-4 w-4" />
          </span>
          <div>
            <div className="data-label">SSE · API process</div>
            <div className="text-sm font-semibold">Log realtime / Live application logs</div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={connected ? "default" : "destructive"} className="gap-1">
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                connected ? "bg-emerald-400" : "bg-red-400",
              )}
            />
            {connected ? "connected" : paused ? "paused" : "connecting"}
          </Badge>
          <select
            aria-label="Log level"
            title="DEBUG chỉ xuất hiện nếu server chạy với LOG_LEVEL=DEBUG (mặc định INFO)"
            value={level}
            onChange={(e) => setLevel(e.target.value)}
            className="h-9 rounded-md border border-border bg-background px-2 text-xs"
          >
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {l}+
              </option>
            ))}
          </select>
          <Input
            value={queryInput}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Tìm trong log…"
            className="h-9 w-44 text-xs"
          />
          <Button variant="outline" size="sm" onClick={() => setPaused((p) => !p)}>
            {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button variant="ghost" size="sm" onClick={clear}>
            <Trash2 className="h-4 w-4" />
            Clear
          </Button>
        </div>
      </div>

      <div className="p-5">
        <label className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
            className="accent-primary"
          />
          Tự cuộn xuống cuối / Auto-scroll
          <span className="ml-auto font-mono">{visible.length} dòng</span>
        </label>

        {error && (
          <div className="mb-3 flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-500">
            <AlertTriangle className="h-4 w-4" />
            {error}
          </div>
        )}

        <div
          ref={scrollRef}
          className="h-[420px] overflow-auto rounded-md border border-border bg-[#0b0f14] p-3 font-mono text-[11px] leading-5"
        >
          {visible.length === 0 && (
            <div className="py-10 text-center text-muted-foreground">
              Chưa có log. Chọn level thấp hơn hoặc đợi sự kiện…
            </div>
          )}
          {visible.map((ev) => {
            const detail = Object.keys(ev.fields).length ? JSON.stringify(ev.fields) : "";
            const time = ev.ts ? new Date(ev.ts).toLocaleTimeString() : "";
            return (
              <div
                key={ev.seq}
                className="flex gap-2 border-b border-white/5 py-0.5"
                style={{ contentVisibility: "auto", containIntrinsicSize: "0 20px" }}
              >
                <span className="shrink-0 text-slate-500">{time}</span>
                <span className={cn("w-16 shrink-0 font-semibold", levelColor(ev.level))}>
                  {ev.level}
                </span>
                <span className="min-w-0 break-all text-slate-200">
                  {ev.event}
                  {detail && <span className="text-slate-500"> {detail}</span>}
                </span>
              </div>
            );
          })}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          Log của tiến trình API (structlog, đã ẩn token). Log của worker xem bằng{" "}
          <code>docker logs worker</code>.
        </p>
      </div>
    </section>
  );
}

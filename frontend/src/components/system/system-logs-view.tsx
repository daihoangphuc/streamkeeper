import { AlertTriangle, Pause, Play, Terminal, Trash2 } from "lucide-react";
import { memo, type RefObject } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import type { SystemLogEvent } from "@/lib/system-api";
import { cn } from "@/lib/utils";

const LOG_TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatLogTime(ts: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return LOG_TIME_FMT.format(d);
  } catch {
    return "";
  }
}

const SystemLogRow = memo(function SystemLogRow({
  ev,
  color,
}: {
  ev: SystemLogEvent;
  color: string;
}) {
  const detail = Object.keys(ev.fields).length ? JSON.stringify(ev.fields) : "";
  const time = formatLogTime(ev.ts);
  return (
    <div
      className="flex gap-2 border-b border-border/50 py-0.5"
      style={{ contentVisibility: "auto", containIntrinsicSize: "auto 20px" }}
    >
      <span className="shrink-0 tabular-nums text-muted-foreground">{time}</span>
      <span className={cn("w-16 shrink-0 font-semibold", color)}>{ev.level}</span>
      <span className="min-w-0 break-all text-foreground">
        {ev.event}
        {detail ? <span className="text-muted-foreground"> {detail}</span> : null}
      </span>
    </div>
  );
});

export function SystemLogsView({
  levels,
  level,
  onLevelChange,
  queryInput,
  onQueryInputChange,
  paused,
  onTogglePaused,
  connected,
  autoScroll,
  onAutoScrollChange,
  error,
  visible,
  scrollRef,
  onClear,
  levelColor,
}: {
  levels: readonly string[];
  level: string;
  onLevelChange: (next: string) => void;
  queryInput: string;
  onQueryInputChange: (next: string) => void;
  paused: boolean;
  onTogglePaused: () => void;
  connected: boolean;
  autoScroll: boolean;
  onAutoScrollChange: (next: boolean) => void;
  error: string | null;
  visible: SystemLogEvent[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onClear: () => void;
  levelColor: (level: string) => string;
}) {
  return (
    <section className="panel">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-3">
          <span className="grid h-8 w-8 place-items-center rounded-xl border border-coral-border bg-coral-soft text-coral-text">
            <Terminal className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <div className="data-label">SSE · API process</div>
            <h2 className="font-display text-sm font-semibold">Live Application Logs</h2>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <Badge
            variant="outline"
            className={cn(
              "gap-1.5 rounded-full px-2.5 py-0.5 text-[11px]",
              connected
                ? "border-status-live-border bg-status-live-soft text-status-live-text"
                : "border-destructive/30 bg-destructive/12 text-destructive",
            )}
          >
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                connected ? "bg-status-live" : "bg-destructive",
              )}
              aria-hidden="true"
            />
            {connected ? "connected" : paused ? "paused" : "connecting"}
          </Badge>
          <select
            aria-label="Log level"
            title="DEBUG entries appear only when the server runs with LOG_LEVEL=DEBUG (default INFO)"
            value={level}
            onChange={(e) => onLevelChange(e.target.value)}
            className="h-11 rounded-[10px] border border-input bg-input-bg px-2.5 text-xs text-foreground shadow-(--shadow-control) transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-9"
          >
            {levels.map((l) => (
              <option key={l} value={l} className="bg-surface-2 text-foreground">
                {l}+
              </option>
            ))}
          </select>
          <Input
            type="search"
            name="q"
            autoComplete="off"
            spellCheck={false}
            value={queryInput}
            onChange={(e) => onQueryInputChange(e.target.value)}
            placeholder="Search logs…"
            aria-label="Search logs"
            className="min-w-[140px] flex-1 text-xs sm:w-44 sm:flex-none"
          />
          <Button type="button" variant="outline" size="sm" onClick={onTogglePaused}>
            {paused ? (
              <Play className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Pause className="h-4 w-4" aria-hidden="true" />
            )}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onClear}>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            Clear
          </Button>
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <div className="mb-3 flex items-center gap-2.5 text-xs text-muted-foreground">
          <Switch
            id="system-logs-autoscroll"
            checked={autoScroll}
            onCheckedChange={onAutoScrollChange}
            aria-label="Auto-scroll"
          />
          <label
            htmlFor="system-logs-autoscroll"
            className="cursor-pointer select-none font-medium text-foreground"
          >
            Auto-scroll
          </label>
          <span className="ml-auto font-mono tabular-nums">{visible.length} lines</span>
        </div>

        {error ? (
          <div
            role="alert"
            className="mb-3 flex items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </div>
        ) : null}

        <div
          ref={scrollRef}
          className="terminal h-[380px] overflow-auto p-3 text-[11px] leading-5 sm:h-[420px]"
        >
          {visible.length === 0 ? (
            <div className="py-10 text-center text-muted-foreground">
              No logs yet. Select a lower level or wait for events…
            </div>
          ) : null}
          {visible.map((ev) => (
            <SystemLogRow key={ev.seq} ev={ev} color={levelColor(ev.level)} />
          ))}
        </div>
        <p className="mt-3 text-xs text-muted-foreground">
          API process logs (structlog, tokens redacted). Inspect worker logs via{" "}
          <code>docker logs worker</code>.
        </p>
      </div>
    </section>
  );
}

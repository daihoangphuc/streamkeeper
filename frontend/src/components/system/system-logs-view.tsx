import { AlertTriangle, Pause, Play, Terminal, Trash2 } from "lucide-react";
import type { RefObject } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SystemLogEvent } from "@/lib/system-api";
import { cn } from "@/lib/utils";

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
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div className="flex items-center gap-3">
          <span className="grid h-7 w-7 place-items-center rounded-md bg-surface-2 text-primary">
            <Terminal className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <div className="data-label">SSE · API process</div>
            <div className="text-sm font-semibold">Log realtime / Live application logs</div>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <Badge variant={connected ? "default" : "destructive"} className="gap-1">
            <span
              className={cn("h-1.5 w-1.5 rounded-full", connected ? "bg-success" : "bg-live")}
              aria-hidden="true"
            />
            {connected ? "connected" : paused ? "paused" : "connecting"}
          </Badge>
          <select
            aria-label="Log level"
            title="DEBUG chỉ xuất hiện nếu server chạy với LOG_LEVEL=DEBUG (mặc định INFO)"
            value={level}
            onChange={(e) => onLevelChange(e.target.value)}
            className="h-10 rounded-md border border-border bg-background px-2 text-xs text-foreground sm:h-9"
          >
            {levels.map((l) => (
              <option key={l} value={l}>
                {l}+
              </option>
            ))}
          </select>
          <Input
            value={queryInput}
            onChange={(e) => onQueryInputChange(e.target.value)}
            placeholder="Tìm trong log…"
            aria-label="Tìm trong log"
            className="h-10 min-w-0 flex-1 text-xs sm:h-9 sm:w-44 sm:flex-none"
          />
          <Button variant="outline" size="sm" onClick={onTogglePaused}>
            {paused ? (
              <Play className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Pause className="h-4 w-4" aria-hidden="true" />
            )}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button variant="ghost" size="sm" onClick={onClear}>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
            Clear
          </Button>
        </div>
      </div>

      <div className="p-4 sm:p-5">
        <label className="mb-3 flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => onAutoScrollChange(e.target.checked)}
            className="accent-primary"
          />
          Tự cuộn xuống cuối / Auto-scroll
          <span className="ml-auto font-mono tabular-nums">{visible.length} dòng</span>
        </label>

        {error ? (
          <div className="mb-3 flex items-center gap-2 rounded-md border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn">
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
              Chưa có log. Chọn level thấp hơn hoặc đợi sự kiện…
            </div>
          ) : null}
          {visible.map((ev) => {
            const detail = Object.keys(ev.fields).length ? JSON.stringify(ev.fields) : "";
            const time = ev.ts ? new Date(ev.ts).toLocaleTimeString() : "";
            return (
              <div
                key={ev.seq}
                className="flex gap-2 border-b border-border/50 py-0.5"
                style={{ contentVisibility: "auto", containIntrinsicSize: "0 20px" }}
              >
                <span className="shrink-0 text-muted-foreground">{time}</span>
                <span className={cn("w-16 shrink-0 font-semibold", levelColor(ev.level))}>
                  {ev.level}
                </span>
                <span className="min-w-0 break-all text-foreground">
                  {ev.event}
                  {detail ? <span className="text-muted-foreground"> {detail}</span> : null}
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

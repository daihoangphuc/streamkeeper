import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { SystemConfigPanel } from "@/components/system/system-config-panel";
import { SystemLogsView } from "@/components/system/system-logs-view";
import { SystemStatusPanel } from "@/components/system/system-status-panel";
import { ApiError, describeApiError } from "@/lib/api-client";
import { useT } from "@/lib/i18n";
import { buildLogStreamUrl, fetchLogTicket, type SystemLogEvent } from "@/lib/system-api";

function SystemGuard() {
  return (
    <AdminGuard>
      <SystemPage />
    </AdminGuard>
  );
}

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
  component: SystemGuard,
});

function SystemPage() {
  const tr = useT();
  return (
    <>
      <Topbar title={tr("page.system.title")} subtitle={tr("page.system.subtitle")} />
      <div className="page-container mx-auto w-full max-w-6xl space-y-5">
        <SystemStatusPanel />
        <SystemConfigPanel />
        <div className="cv-section">
          <LogPanel />
        </div>
      </div>
    </>
  );
}

function errorText(error: unknown): string {
  const described = describeApiError(error);
  return described.hint ? `${described.message} · ${described.hint}` : described.message;
}

/* -------------------------------------------------------------------------- */
/* Realtime log viewer (contract tested in tests/overview-and-logs.test.mjs)  */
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
      return "text-destructive";
    case "WARNING":
      return "text-warn";
    case "DEBUG":
      return "text-muted-foreground";
    default:
      return "text-success";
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
  const pendingEventsRef = useRef<SystemLogEvent[]>([]);
  const rafIdRef = useRef<number | null>(null);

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
    let retryDelayMs = 3000;
    let authFailures = 0;
    const MAX_RETRY_DELAY_MS = 30_000;
    const MAX_AUTH_FAILURES = 3;

    const flush = () => {
      rafIdRef.current = null;
      const batch = pendingEventsRef.current;
      if (batch.length === 0) return;
      pendingEventsRef.current = [];
      setEvents((prev) => {
        const next = prev.length + batch.length;
        return next <= 500
          ? [...prev, ...batch]
          : [...prev.slice(-(500 - batch.length)), ...batch].slice(-500);
      });
    };

    const scheduleReconnect = () => {
      if (cancelled || authFailures >= MAX_AUTH_FAILURES) return;
      if (document.visibilityState === "hidden") return;
      if (retry !== undefined) window.clearTimeout(retry);
      const delay = retryDelayMs;
      retryDelayMs = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2);
      retry = window.setTimeout(() => {
        retry = undefined;
        void connect();
      }, delay);
    };

    const connect = async () => {
      if (cancelled || document.visibilityState === "hidden") return;
      try {
        const ticket = await fetchLogTicket();
        if (cancelled) return;
        authFailures = 0;
        source = new EventSource(buildLogStreamUrl(ticket, { level, q: query }));
        source.onopen = () => {
          retryDelayMs = 3000;
          authFailures = 0;
          setConnected(true);
          setError(null);
        };
        source.onmessage = (message) => {
          try {
            const payload = JSON.parse(message.data) as SystemLogEvent & { type?: string };
            if (payload.type === "hello") return;
            pendingEventsRef.current.push(payload);
            if (rafIdRef.current === null) {
              rafIdRef.current = window.requestAnimationFrame(flush);
            }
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
            scheduleReconnect();
          }
        };
      } catch (err) {
        if (!cancelled) {
          setConnected(false);
          setError(errorText(err));
          if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
            authFailures += 1;
            if (authFailures >= MAX_AUTH_FAILURES) {
              return;
            }
          }
          scheduleReconnect();
        }
      }
    };

    const onVisibilityChange = () => {
      if (cancelled || authFailures >= MAX_AUTH_FAILURES) return;
      if (document.visibilityState === "visible" && !source && retry === undefined) {
        retryDelayMs = 3000;
        void connect();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    void connect();
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (retry !== undefined) window.clearTimeout(retry);
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      pendingEventsRef.current = [];
      source?.close();
      setConnected(false);
    };
  }, [paused, level, query]);

  useEffect(() => {
    if (!autoScroll || events.length === 0) return;
    const rafId = window.requestAnimationFrame(() => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [events, autoScroll]);

  const clear = useCallback(() => setEvents([]), []);
  const togglePaused = useCallback(() => setPaused((p) => !p), []);
  const visible = useMemo(() => filterLogEvents(events, level, query), [events, level, query]);

  return (
    <SystemLogsView
      levels={LEVELS}
      level={level}
      onLevelChange={setLevel}
      queryInput={queryInput}
      onQueryInputChange={setQuery}
      paused={paused}
      onTogglePaused={togglePaused}
      connected={connected}
      autoScroll={autoScroll}
      onAutoScrollChange={setAutoScroll}
      error={error}
      visible={visible}
      scrollRef={scrollRef}
      onClear={clear}
      levelColor={levelColor}
    />
  );
}

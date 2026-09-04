/**
 * Client-side polling for the three public Health endpoints.
 * All requests go through `@/lib/api-client` — no direct fetch anywhere.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { describeApiError, isApiBaseUrlConfigured } from "@/lib/api-client";
import {
  fetchHealthz,
  fetchMetrics,
  fetchReadyz,
  type MetricsResult,
  type ProbeResult,
} from "@/lib/health-api";

export type HealthErrorInfo = {
  title: string;
  message: string;
  hint?: string;
};

export type HealthState = {
  status: "idle" | "loading" | "ok" | "degraded" | "error";
  healthz?: ProbeResult;
  readyz?: ProbeResult;
  metrics?: MetricsResult;
  error?: HealthErrorInfo;
  /** Which probe produced the error, when only one failed. */
  failedProbe?: "healthz" | "readyz" | "metrics";
  checkedAt?: number;
  configured: boolean;
};

const DEFAULT_POLL_MS = 30_000;
const MAX_FAILURES = 3;

/**
 * @param pollMs polling interval; pass 0 to fetch once on mount only.
 */
export function useHealth(pollMs: number = DEFAULT_POLL_MS) {
  const configured = isApiBaseUrlConfigured();
  const [state, setState] = useState<HealthState>({
    status: configured ? "loading" : "error",
    configured,
    error: configured
      ? undefined
      : {
          title: "Chưa cấu hình backend",
          message: "Thiếu VITE_API_BASE_URL nên console không biết gọi API ở đâu.",
          hint: "Tạo file .env từ .env.example rồi khởi động lại dev server.",
        },
  });
  const inflight = useRef<AbortController | null>(null);
  // Consecutive transport failures. After a few we stop the timer so an offline
  // backend does not spam the console with ERR_CONNECTION_REFUSED every 30s.
  const failures = useRef(0);
  const [suspended, setSuspended] = useState(false);

  const refresh = useCallback(async () => {
    if (!isApiBaseUrlConfigured()) return;
    setSuspended(false);
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;

    setState((prev) => ({ ...prev, status: "loading" }));

    const [healthz, readyz, metrics] = await Promise.allSettled([
      fetchHealthz(controller.signal),
      fetchReadyz(controller.signal),
      fetchMetrics(controller.signal),
    ]);

    if (controller.signal.aborted) return;

    const firstRejection = [healthz, readyz, metrics].find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    const failedName =
      healthz.status === "rejected"
        ? ("healthz" as const)
        : readyz.status === "rejected"
          ? ("readyz" as const)
          : metrics.status === "rejected"
            ? ("metrics" as const)
            : undefined;

    setState({
      configured: true,
      checkedAt: Date.now(),
      healthz: healthz.status === "fulfilled" ? healthz.value : undefined,
      readyz: readyz.status === "fulfilled" ? readyz.value : undefined,
      metrics: metrics.status === "fulfilled" ? metrics.value : undefined,
      failedProbe: failedName,
      error: firstRejection ? describeApiError(firstRejection.reason) : undefined,
      status: healthz.status === "rejected" ? "error" : firstRejection ? "degraded" : "ok",
    });

    if (healthz.status === "rejected") {
      failures.current += 1;
      if (failures.current >= MAX_FAILURES) setSuspended(true);
    } else {
      failures.current = 0;
    }
  }, []);

  useEffect(() => {
    if (suspended) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    // Delay lần gọi đầu tiên 2.5 giây để nhường toàn bộ băng thông mạng cho dữ liệu chính của trang.
    const initialTimer = setTimeout(() => {
      void refresh();
      if (pollMs) {
        intervalId = setInterval(() => void refresh(), pollMs);
      }
    }, 2500);

    return () => {
      clearTimeout(initialTimer);
      if (intervalId !== null) clearInterval(intervalId);
      inflight.current?.abort();
    };
  }, [refresh, pollMs, suspended]);

  /** Manual retry also resumes automatic polling. */
  const retry = useCallback(() => {
    failures.current = 0;
    setSuspended(false);
    void refresh();
  }, [refresh]);

  return { ...state, suspended, refresh: retry };
}

/**
 * Client-side polling for the public /healthz endpoint used by the API chip.
 * All requests go through `@/lib/api-client` — no direct fetch anywhere.
 *
 * Previously this polled /healthz, /readyz and /metrics every 30s, but the
 * health chip only ever displayed `healthz.latencyMs`. Generating /metrics
 * (Prometheus text) cost server CPU and the result was discarded, so the
 * readyz/metrics probes were removed from this path.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { describeApiError, isApiBaseUrlConfigured } from "@/lib/api-client";
import { fetchHealthz, type ProbeResult } from "@/lib/health-api";

export type HealthErrorInfo = {
  title: string;
  message: string;
  hint?: string;
};

export type HealthState = {
  status: "idle" | "loading" | "ok" | "degraded" | "error";
  healthz?: ProbeResult;
  error?: HealthErrorInfo;
  failedProbe?: "healthz";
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
          title: "Backend not configured",
          message: "VITE_API_BASE_URL is missing, so the console cannot reach the API.",
          hint: "Create .env from .env.example and restart the dev server.",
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

    setState((prev) => (prev.healthz ? prev : { ...prev, status: "loading" }));

    const [healthz] = await Promise.allSettled([fetchHealthz(controller.signal)]);

    if (controller.signal.aborted) return;

    const rejected = healthz.status === "rejected" ? healthz : undefined;

    setState({
      configured: true,
      checkedAt: Date.now(),
      healthz: healthz.status === "fulfilled" ? healthz.value : undefined,
      failedProbe: rejected ? "healthz" : undefined,
      error: rejected ? describeApiError(rejected.reason) : undefined,
      status: rejected ? "error" : "ok",
    });

    if (rejected) {
      failures.current += 1;
      if (failures.current >= MAX_FAILURES) setSuspended(true);
    } else {
      failures.current = 0;
    }
  }, []);

  useEffect(() => {
    if (suspended) return;
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const pollIfVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refresh();
    };
    // Delay lần gọi đầu tiên 2.5 giây để nhường toàn bộ băng thông mạng cho dữ liệu chính của trang.
    const initialTimer = setTimeout(() => {
      pollIfVisible();
      if (pollMs) {
        intervalId = setInterval(pollIfVisible, pollMs);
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

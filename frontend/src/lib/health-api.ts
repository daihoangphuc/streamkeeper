/**
 * Health & Metrics module — the only endpoints wired in this step.
 *
 * Backend doc §5 "Health & Metrics":
 *   GET /healthz  — public, 200, response_model KHÔNG khai báo (⚠️ shape dict runtime)
 *   GET /readyz   — public, 200, response_model KHÔNG khai báo
 *   GET /metrics  — public, 200, response_model KHÔNG khai báo (Prometheus text)
 *
 * Because the documentation explicitly marks these shapes as "⚠️ CẦN XÁC NHẬN",
 * we deliberately do NOT assume any field names. We report what the transport
 * layer can prove on its own: HTTP status, round-trip latency, and the raw body
 * (rendered as-is). No fabricated storage/latency numbers.
 */

import { apiRequest, type ApiResponse } from "@/lib/api-client";

export type ProbeName = "healthz" | "readyz" | "metrics";

export type ProbeResult = {
  name: ProbeName;
  status: number;
  latencyMs: number;
  correlationId?: string;
  /** Raw body, unparsed — rendered verbatim, never interpreted. */
  raw: string;
  /** Parsed JSON body when the backend sent JSON, otherwise undefined. */
  json?: Record<string, unknown>;
};

function toProbeResult(name: ProbeName, res: ApiResponse<unknown>): ProbeResult {
  const data = res.data;
  const isJsonObject = !!data && typeof data === "object";
  return {
    name,
    status: res.status,
    latencyMs: res.latencyMs,
    correlationId: res.correlationId,
    raw: isJsonObject ? JSON.stringify(data, null, 2) : typeof data === "string" ? data : "",
    json: isJsonObject ? (data as Record<string, unknown>) : undefined,
  };
}

/** GET /healthz — liveness. Public route, but we still send the key (doc §2). */
export async function fetchHealthz(signal?: AbortSignal): Promise<ProbeResult> {
  const res = await apiRequest<unknown>("/healthz", {
    parse: "auto",
    timeoutMs: 8000,
    signal,
    suppressUnauthorizedRedirect: true,
  });
  return toProbeResult("healthz", res);
}

/** GET /readyz — readiness (dependencies reachable). */
export async function fetchReadyz(signal?: AbortSignal): Promise<ProbeResult> {
  const res = await apiRequest<unknown>("/readyz", {
    parse: "auto",
    timeoutMs: 8000,
    signal,
    suppressUnauthorizedRedirect: true,
  });
  return toProbeResult("readyz", res);
}

export type MetricsResult = ProbeResult & {
  /** Number of Prometheus sample lines (comments/blank lines excluded). */
  sampleCount: number;
  byteSize: number;
};

/** GET /metrics — Prometheus exposition text. */
export async function fetchMetrics(signal?: AbortSignal): Promise<MetricsResult> {
  const res = await apiRequest<string>("/metrics", {
    parse: "text",
    timeoutMs: 8000,
    signal,
    suppressUnauthorizedRedirect: true,
  });
  const base = toProbeResult("metrics", res);
  const text = typeof res.data === "string" ? res.data : "";
  const sampleCount = text
    .split("\n")
    .filter((line) => line.trim() && !line.trimStart().startsWith("#")).length;
  return {
    ...base,
    raw: text,
    sampleCount,
    byteSize: new TextEncoder().encode(text).length,
  };
}

/**
 * Look up a single Prometheus sample by exact metric name.
 * Returns undefined when the metric is absent — we never guess metric names,
 * the caller must pass one confirmed against the live /metrics output.
 */
export function readMetricSample(metricsText: string, metricName: string): number | undefined {
  for (const line of metricsText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const spaceIdx = trimmed.lastIndexOf(" ");
    if (spaceIdx < 0) continue;
    const name = trimmed.slice(0, spaceIdx).split("{")[0];
    if (name !== metricName) continue;
    const value = Number(trimmed.slice(spaceIdx + 1));
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

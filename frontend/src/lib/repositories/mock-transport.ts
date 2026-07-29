import { ApiError } from "@/lib/api-client";
import { getMockConfig } from "@/lib/mock/mock-config";

/**
 * Shared plumbing for the mock repositories: latency, forced/random failures,
 * and errors shaped exactly like the ones `api-client` throws for real HTTP
 * responses, so UI error handling is identical in both modes.
 */

export function clone<T>(value: T): T {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : (JSON.parse(JSON.stringify(value)) as T);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const RANDOM_FAILURES: Array<{ status: number; detail: string }> = [
  { status: 500, detail: "internal server error" },
  { status: 404, detail: "not found" },
  { status: 429, detail: "too many requests" },
  { status: 403, detail: "forbidden" },
];

export function httpError(
  status: number,
  detail: string,
  method: string,
  path: string,
  issues?: Array<{ loc: Array<string | number>; msg: string; type: string }>,
): ApiError {
  return new ApiError({
    kind: "http",
    status,
    detail,
    issues,
    method,
    url: path,
    message: detail,
  });
}

export function mockNotFound(detail: string, method: string, path: string): ApiError {
  return httpError(404, detail, method, path);
}

export function mockValidationError(
  detail: string,
  method: string,
  path: string,
  field?: string,
): ApiError {
  return httpError(422, detail, method, path, [
    { loc: ["body", field ?? "__root__"], msg: detail, type: "value_error" },
  ]);
}

/**
 * Runs a mock call with configured latency and failure injection.
 * `produce` is only executed when the call is allowed to succeed.
 */
export async function mockCall<T>(method: string, path: string, produce: () => T): Promise<T> {
  const config = getMockConfig();
  const span = Math.max(0, config.maxLatencyMs - config.minLatencyMs);
  await sleep(config.minLatencyMs + Math.random() * span);

  if (config.forceNetworkError) {
    throw new ApiError({
      kind: "network",
      method,
      url: path,
      message: "Không gọi được backend (mock: giả lập mất mạng).",
      hint: "Tắt “Giả lập mất mạng” trong Settings → Mock API.",
    });
  }

  if (config.forceStatus) {
    throw httpError(config.forceStatus, `mock forced HTTP ${config.forceStatus}`, method, path);
  }

  if (config.errorRate > 0 && Math.random() < config.errorRate) {
    const failure = RANDOM_FAILURES[Math.floor(Math.random() * RANDOM_FAILURES.length)];
    throw httpError(failure.status, `mock random failure: ${failure.detail}`, method, path);
  }

  return produce();
}

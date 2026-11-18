/**
 * Client cho trang chẩn đoán hệ thống (/system).
 * Dùng chung apiRequest nên có đầy đủ Bearer token, correlation-id và xử lý 401.
 */
import { apiRequest, getApiBaseUrl } from "@/lib/api-client";
import type { LogTicketOut, SystemConfigOut, SystemStatusOut } from "@/lib/api-types";

/** LogEventOut không nằm trong OpenAPI vì /logs/stream trả StreamingResponse. */
export type SystemLogEvent = {
  seq: number;
  ts: string;
  level: string;
  event: string;
  fields: Record<string, unknown>;
};

export async function fetchSystemStatus(signal?: AbortSignal): Promise<SystemStatusOut> {
  return (await apiRequest<SystemStatusOut>("/api/v1/system/status", { signal })).data;
}

export async function fetchSystemConfig(signal?: AbortSignal): Promise<SystemConfigOut> {
  return (await apiRequest<SystemConfigOut>("/api/v1/system/config", { signal })).data;
}

export async function fetchLogTicket(signal?: AbortSignal): Promise<LogTicketOut> {
  return (await apiRequest<LogTicketOut>("/api/v1/system/logs/ticket", { signal })).data;
}

/** URL cho EventSource: ticket HMAC ngắn hạn thay vì API key trong URL. */
export function buildLogStreamUrl(
  ticket: LogTicketOut,
  opts: { level?: string; q?: string } = {},
): string {
  // ticket.url đã có sẵn ?uid=...&exp=...&sig=..., nên phải nối vào query có sẵn
  // thay vì dùng apiUrl() (hàm đó luôn thêm '?' mới).
  const [path, existingQuery] = ticket.url.split("?", 2);
  const params = new URLSearchParams(existingQuery ?? "");
  if (opts.level) params.set("level", opts.level);
  if (opts.q) params.set("q", opts.q);
  const qs = params.toString();
  return `${getApiBaseUrl()}${path}${qs ? `?${qs}` : ""}`;
}

/**
 * API error types and display formatters (Layer 0 foundation — zero internal deps).
 */

export type ApiErrorKind =
  /** VITE_API_BASE_URL missing/invalid — nothing was sent. */
  | "config"
  /** Request never reached the backend: DNS, refused, TLS, CORS preflight, offline. */
  | "network"
  /** Request was aborted by our own timeout. */
  | "timeout"
  /** Backend answered with a non-2xx status. */
  | "http"
  /** Backend answered 2xx but the body could not be parsed as expected. */
  | "parse";

export type ValidationIssue = {
  loc: Array<string | number>;
  msg: string;
  type: string;
};

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly detail?: string;
  readonly issues?: ValidationIssue[];
  readonly method: string;
  readonly url: string;
  readonly correlationId?: string;
  readonly hint?: string;

  constructor(args: {
    kind: ApiErrorKind;
    message: string;
    method: string;
    url: string;
    status?: number;
    detail?: string;
    issues?: ValidationIssue[];
    correlationId?: string;
    hint?: string;
    cause?: unknown;
  }) {
    super(args.message);
    this.name = "ApiError";
    this.kind = args.kind;
    this.status = args.status;
    this.detail = args.detail;
    this.issues = args.issues;
    this.method = args.method;
    this.url = args.url;
    this.correlationId = args.correlationId;
    this.hint = args.hint;
    if (args.cause !== undefined) this.cause = args.cause;
  }

  /** True when the backend was never reached (network/CORS/config/timeout). */
  get isTransport(): boolean {
    return this.kind === "network" || this.kind === "config" || this.kind === "timeout";
  }
}

export const STATUS_FALLBACK: Record<number, string> = {
  400: "Yêu cầu chưa hợp lệ, vui lòng kiểm tra lại thông tin.",
  401: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
  403: "Bạn không có quyền truy cập nội dung này hoặc liên kết đã hết hạn.",
  404: "Không tìm thấy nội dung được yêu cầu.",
  409: "Thao tác đang xung đột với trạng thái hiện tại, vui lòng thử lại sau.",
  422: "Thông tin nhập vào chưa đúng định dạng.",
  429: "Hệ thống đang bận, vui lòng thử lại sau giây lát.",
  500: "Hệ thống đang gặp sự cố tạm thời, vui lòng thử lại sau.",
  501: "Tính năng này chưa được hỗ trợ.",
  507: "Hệ thống tạm thời hết dung lượng lưu trữ.",
};

export function formatIssues(issues: ValidationIssue[]): string {
  return issues
    .map((i) => {
      const field = i.loc.filter((p) => p !== "body" && p !== "query" && p !== "path").join(".");
      return field ? `${field}: ${i.msg}` : i.msg;
    })
    .join(" · ");
}

const HTML_DOCUMENT_RE = /^\s*(?:<!doctype\s+html\b|<html[\s>]|<head[\s>]|<body[\s>])/i;
const CLOUDFLARE_HTML_RE = /\bcloudflare\b|cf-error-details|cf-wrapper|attention required!/i;
const CLOUDFLARE_RAY_LABEL_RE = /Cloudflare\s+Ray\s+ID:/i;
const RAY_ID_HEX_RE = /^[0-9a-f]{8,32}/i;
const MAX_HTML_SCAN_LEN = 65_536;
const MAX_PLAIN_DETAIL_LEN = 300;

/** Linear-time Cloudflare Ray ID extractor avoiding nested-quantifier ReDoS on large HTML. */
function extractCloudflareRayId(html: string): string | undefined {
  const sample = html.length > MAX_HTML_SCAN_LEN ? html.slice(0, MAX_HTML_SCAN_LEN) : html;
  const labelMatch = CLOUDFLARE_RAY_LABEL_RE.exec(sample);
  if (!labelMatch) return undefined;
  let pos = labelMatch.index + labelMatch[0].length;
  const limit = Math.min(sample.length, pos + 256);
  while (pos < limit) {
    const ch = sample[pos];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos += 1;
      continue;
    }
    if (ch === "<") {
      const close = sample.indexOf(">", pos + 1);
      if (close === -1 || close >= limit) return undefined;
      pos = close + 1;
      continue;
    }
    break;
  }
  return RAY_ID_HEX_RE.exec(sample.slice(pos, pos + 32))?.[0];
}

export function extractDetail(
  payload: unknown,
  options?: { contentType?: string; status?: number },
): { detail?: string; issues?: ValidationIssue[]; rayId?: string } {
  if (!payload || typeof payload !== "object") {
    if (typeof payload !== "string") return {};
    const trimmed = payload.trim();
    if (!trimmed) return {};
    const isHtml =
      Boolean(options?.contentType?.toLowerCase().includes("text/html")) ||
      HTML_DOCUMENT_RE.test(trimmed);
    if (isHtml) {
      if (CLOUDFLARE_HTML_RE.test(trimmed)) {
        const rayId = extractCloudflareRayId(trimmed);
        const status = options?.status;
        const detail =
          status === 403
            ? "Yêu cầu bị tường lửa bảo mật tạm chặn."
            : status === 429
              ? "Hệ thống đang tạm giới hạn tần suất yêu cầu, vui lòng thử lại sau."
              : status && status >= 500
                ? "Hệ thống tạm thời gián đoạn kết nối, vui lòng thử lại sau."
                : "Yêu cầu bị lớp bảo vệ bảo mật từ chối.";
        return rayId ? { detail, rayId } : { detail };
      }
      return {};
    }
    const bounded =
      trimmed.length > MAX_PLAIN_DETAIL_LEN
        ? `${trimmed.slice(0, MAX_PLAIN_DETAIL_LEN).trimEnd()}…`
        : trimmed;
    return { detail: bounded };
  }
  const detail = (payload as { detail?: unknown }).detail;
  if (typeof detail === "string") return { detail };
  if (Array.isArray(detail)) {
    const issues = detail.filter(
      (i): i is ValidationIssue =>
        !!i && typeof i === "object" && "msg" in i && Array.isArray((i as ValidationIssue).loc),
    );
    return issues.length ? { issues } : {};
  }
  return {};
}

/** Single place the UI can call to turn any thrown error into display copy. */
export function describeApiError(error: unknown): {
  title: string;
  message: string;
  hint?: string;
} {
  if (error instanceof ApiError) {
    switch (error.kind) {
      case "config":
        return { title: "Chưa kết nối được dịch vụ", message: error.message, hint: error.hint };
      case "network":
        return { title: "Không thể kết nối tới máy chủ", message: error.message, hint: error.hint };
      case "timeout":
        return { title: "Phản hồi quá lâu", message: error.message, hint: error.hint };
      case "parse":
        return { title: "Dữ liệu phản hồi chưa hợp lệ", message: error.message, hint: error.hint };
      default: {
        const techHint = [
          error.status ? `HTTP ${error.status}` : null,
          error.correlationId ? `x-correlation-id: ${error.correlationId}` : null,
          error.hint ?? null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          title: "Không thể xử lý yêu cầu",
          message: error.message,
          hint: techHint || undefined,
        };
      }
    }
  }
  return {
    title: "Lỗi không xác định",
    message: error instanceof Error ? error.message : String(error),
  };
}

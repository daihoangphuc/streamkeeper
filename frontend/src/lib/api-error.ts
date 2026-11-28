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
  400: "Yêu cầu không hợp lệ (400).",
  401: "API key không hợp lệ hoặc đã bị thu hồi (401).",
  403: "Không có quyền truy cập tài nguyên này hoặc link đã hết hạn (403).",
  404: "Không tìm thấy tài nguyên (404).",
  409: "Xung đột trạng thái, thao tác này không áp dụng được (409).",
  422: "Dữ liệu gửi lên không đạt validation (422).",
  429: "Hệ thống đang bận, thử lại sau (429).",
  500: "Lỗi nội bộ của backend (500).",
  501: "Tính năng này không được storage backend hiện tại hỗ trợ (501).",
  507: "Backend không đủ dung lượng đĩa để xử lý yêu cầu (507).",
};

export function formatIssues(issues: ValidationIssue[]): string {
  return issues
    .map((i) => {
      const field = i.loc.filter((p) => p !== "body" && p !== "query" && p !== "path").join(".");
      return field ? `${field}: ${i.msg}` : i.msg;
    })
    .join(" · ");
}

export function extractDetail(payload: unknown): { detail?: string; issues?: ValidationIssue[] } {
  if (!payload || typeof payload !== "object") {
    return typeof payload === "string" && payload.trim() ? { detail: payload.trim() } : {};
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
        return { title: "Chưa cấu hình backend", message: error.message, hint: error.hint };
      case "network":
        return { title: "Không kết nối được backend", message: error.message, hint: error.hint };
      case "timeout":
        return { title: "Backend không phản hồi", message: error.message, hint: error.hint };
      case "parse":
        return { title: "Phản hồi không đọc được", message: error.message, hint: error.hint };
      default:
        return {
          title: `Backend trả lỗi ${error.status ?? ""}`.trim(),
          message: error.message,
          hint: error.correlationId ? `x-correlation-id: ${error.correlationId}` : error.hint,
        };
    }
  }
  return {
    title: "Lỗi không xác định",
    message: error instanceof Error ? error.message : String(error),
  };
}

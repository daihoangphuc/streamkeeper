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

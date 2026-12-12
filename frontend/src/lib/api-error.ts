/**
 * API error types and display formatters (Layer 0 foundation — zero internal runtime deps).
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

export type ApiErrorTranslationKey =
  | "apiError.http400"
  | "apiError.http401"
  | "apiError.http403"
  | "apiError.http404"
  | "apiError.http409"
  | "apiError.http422"
  | "apiError.http429"
  | "apiError.http500"
  | "apiError.http501"
  | "apiError.http507"
  | "apiError.httpGeneric"
  | "apiError.waf403"
  | "apiError.waf429"
  | "apiError.waf5xx"
  | "apiError.wafGeneric"
  | "apiError.titleConfig"
  | "apiError.titleNetwork"
  | "apiError.titleTimeout"
  | "apiError.titleParse"
  | "apiError.titleHttp"
  | "apiError.titleUnknown"
  | "apiError.msgConfig"
  | "apiError.msgCancelled"
  | "apiError.msgTimeout"
  | "apiError.msgNetwork"
  | "apiError.msgParse"
  | "apiError.hint401";

const DEFAULT_API_ERROR_TEXT: Record<ApiErrorTranslationKey, string> = {
  "apiError.http400": "Invalid request. Please check your input.",
  "apiError.http401": "Your session has expired. Please sign in again.",
  "apiError.http403": "You do not have permission to access this content or the link expired.",
  "apiError.http404": "The requested content was not found.",
  "apiError.http409": "This action conflicts with the current state. Please try again shortly.",
  "apiError.http422": "Some entered fields are not formatted correctly.",
  "apiError.http429": "The service is busy. Please try again in a moment.",
  "apiError.http500": "A temporary server issue occurred. Please try again later.",
  "apiError.http501": "This feature is not supported yet.",
  "apiError.http507": "Storage capacity is temporarily full.",
  "apiError.httpGeneric": "Server returned HTTP {status}.",
  "apiError.waf403": "Request was temporarily blocked by the security firewall.",
  "apiError.waf429": "Request rate limit temporarily reached. Please try again later.",
  "apiError.waf5xx": "Connection was temporarily interrupted. Please try again later.",
  "apiError.wafGeneric": "Request was rejected by the security protection layer.",
  "apiError.titleConfig": "Service not connected",
  "apiError.titleNetwork": "Cannot reach server",
  "apiError.titleTimeout": "Request timed out",
  "apiError.titleParse": "Invalid server response",
  "apiError.titleHttp": "Unable to process request",
  "apiError.titleUnknown": "Unknown error",
  "apiError.msgConfig": "API endpoint is not configured.",
  "apiError.msgCancelled": "The request was cancelled.",
  "apiError.msgTimeout": "Server did not respond within {seconds}s.",
  "apiError.msgNetwork": "Unable to reach the server. Please check your internet connection.",
  "apiError.msgParse": "Received an unexpected response format from the server.",
  "apiError.hint401": "Your session has expired or is unauthorized. Please sign in again.",
};

type ApiErrorTranslator = (
  key: ApiErrorTranslationKey,
  params?: Record<string, string | number>,
) => string;

let registeredTranslator: ApiErrorTranslator | null = null;

/** Called once by i18n.ts so Layer-0 error helpers localize into all 12 languages without circular imports. */
export function registerApiErrorTranslator(fn: ApiErrorTranslator | null): void {
  registeredTranslator = fn;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

export function apiErrorText(
  key: ApiErrorTranslationKey,
  params?: Record<string, string | number>,
): string {
  if (registeredTranslator) {
    return registeredTranslator(key, params);
  }
  return interpolate(DEFAULT_API_ERROR_TEXT[key], params);
}

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status?: number;
  readonly detail?: string;
  readonly issues?: ValidationIssue[];
  readonly method: string;
  readonly url: string;
  readonly correlationId?: string;
  readonly hint?: string;
  readonly retryAfterSeconds?: number;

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
    retryAfterSeconds?: number;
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
    this.retryAfterSeconds = args.retryAfterSeconds;
    if (args.cause !== undefined) this.cause = args.cause;
  }

  /** True when the backend was never reached (network/CORS/config/timeout). */
  get isTransport(): boolean {
    return this.kind === "network" || this.kind === "config" || this.kind === "timeout";
  }
}

const STATUS_FALLBACK_KEYS: Record<number, ApiErrorTranslationKey> = {
  400: "apiError.http400",
  401: "apiError.http401",
  403: "apiError.http403",
  404: "apiError.http404",
  409: "apiError.http409",
  422: "apiError.http422",
  429: "apiError.http429",
  500: "apiError.http500",
  501: "apiError.http501",
  507: "apiError.http507",
};

export const STATUS_FALLBACK: Record<number, string> = Object.fromEntries(
  Object.entries(STATUS_FALLBACK_KEYS).map(([code, key]) => [
    Number(code),
    DEFAULT_API_ERROR_TEXT[key],
  ]),
);

export function getStatusFallback(status: number): string | undefined {
  const key = STATUS_FALLBACK_KEYS[status];
  return key ? apiErrorText(key) : undefined;
}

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
            ? apiErrorText("apiError.waf403")
            : status === 429
              ? apiErrorText("apiError.waf429")
              : status && status >= 500
                ? apiErrorText("apiError.waf5xx")
                : apiErrorText("apiError.wafGeneric");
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
        return {
          title: apiErrorText("apiError.titleConfig"),
          message: error.message,
          hint: error.hint,
        };
      case "network":
        return {
          title: apiErrorText("apiError.titleNetwork"),
          message: error.message,
          hint: error.hint,
        };
      case "timeout":
        return {
          title: apiErrorText("apiError.titleTimeout"),
          message: error.message,
          hint: error.hint,
        };
      case "parse":
        return {
          title: apiErrorText("apiError.titleParse"),
          message: error.message,
          hint: error.hint,
        };
      default: {
        const techHint = [
          error.status ? `HTTP ${error.status}` : null,
          error.correlationId ? `x-correlation-id: ${error.correlationId}` : null,
          error.hint ?? null,
        ]
          .filter(Boolean)
          .join(" · ");
        return {
          title: apiErrorText("apiError.titleHttp"),
          message: error.message,
          hint: techHint || undefined,
        };
      }
    }
  }
  return {
    title: apiErrorText("apiError.titleUnknown"),
    message: error instanceof Error ? error.message : String(error),
  };
}

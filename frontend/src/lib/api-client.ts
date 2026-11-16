/**
 * Central API client for every backend request from this console.
 *
 * Source of truth: BACKEND_API_DOCUMENTATION.md
 *  - §2  auth: `Authorization: Bearer <raw-api-key>`, no refresh token, no expiry
 *  - §3  middleware: adds `x-correlation-id`, `content-language`; language via
 *        `?lang` > `Accept-Language` > DEFAULT_LANGUAGE
 *  - §5  per-route error `detail` strings
 *  - 422 body is FastAPI's array form: {"detail":[{"loc":[..],"msg":..,"type":..}]}
 *
 * Nothing else in the app should call `fetch` against the backend directly.
 */

import {
  getEffectiveAuthIdToken,
  getEffectiveAuthToken,
  getEffectiveAuthUserEmail,
  setExplicitAuth0Token,
} from "@/lib/auth-token";
import { isAuth0Configured } from "@/lib/auth0";
import { purgeGlobalQueryCache } from "@/lib/queries";

/* -------------------------------------------------------------------------- */
/* Base URL                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Read from the Vite env var. Never hardcode a base URL in source.
 * Set VITE_API_BASE_URL in `.env` / `.env.production` (see `.env.example`).
 */
export function getApiBaseUrl(): string {
  const raw = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();
  // Production runs behind Caddy: the SPA and the API share one origin, so the
  // correct base is the empty string (relative URLs like /api/v1/targets).
  // "/" and "same-origin" are the two ways to ask for that explicitly - they
  // must NOT be treated as "not configured".
  if (trimmed === "/" || trimmed.toLowerCase() === "same-origin") return "";
  return trimmed.replace(/\/+$/, "");
}

export function isApiBaseUrlConfigured(): boolean {
  const raw = import.meta.env.VITE_API_BASE_URL as string | undefined;
  // Trong production (chạy sau Caddy reverse proxy cùng origin), URL tương đối là mặc định hợp lệ.
  if (import.meta.env.PROD) return true;
  return raw !== undefined && raw.trim() !== "";
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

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
  /** Raw `detail` value returned by the backend, when present. */
  readonly detail?: string;
  /** Parsed FastAPI 422 issues, when present. */
  readonly issues?: ValidationIssue[];
  readonly method: string;
  readonly url: string;
  /** `x-correlation-id` response header — quote this when reporting a bug. */
  readonly correlationId?: string;
  /** Extra operator-facing debugging hint (CORS, base URL typo, ...). */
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

/* -------------------------------------------------------------------------- */
/* Status → message                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Fallback copy per status code, used only when the backend gives no `detail`.
 * Statuses listed here are the ones the documentation actually raises.
 */
const STATUS_FALLBACK: Record<number, string> = {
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

function formatIssues(issues: ValidationIssue[]): string {
  return issues
    .map((i) => {
      const field = i.loc.filter((p) => p !== "body" && p !== "query" && p !== "path").join(".");
      return field ? `${field}: ${i.msg}` : i.msg;
    })
    .join(" · ");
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

/* -------------------------------------------------------------------------- */
/* 401 handling                                                                */
/* -------------------------------------------------------------------------- */

type UnauthorizedHandler = () => void;

function defaultUnauthorizedHandler() {
  if (typeof window === "undefined") return;
  // If user is using Auth0 SSO, avoid instant hard-redirect loop or cache wipe on transient 401s
  if (isAuth0Configured()) {
    return;
  }
  setExplicitAuth0Token(null);
  purgeGlobalQueryCache();
  if (window.location.pathname !== "/login") {
    const redirect = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.assign(`/login?reason=unauthorized&redirect=${redirect}`);
  }
}

const unauthorizedHandler: UnauthorizedHandler = defaultUnauthorizedHandler;

/* -------------------------------------------------------------------------- */
/* Request                                                                     */
/* -------------------------------------------------------------------------- */

export type ApiRequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  /** Query params; undefined/null entries are dropped. */
  query?: Record<string, string | number | boolean | null | undefined>;
  /** JSON body; serialized with `Content-Type: application/json`. */
  body?: unknown;
  /** How to read the response. `auto` follows the Content-Type header. */
  parse?: "auto" | "json" | "text" | "none";
  /** Skip the Authorization header (public routes such as /healthz). */
  skipAuth?: boolean;
  /** Do not clear the key / redirect on 401 (used by the connection tester). */
  suppressUnauthorizedRedirect?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ApiResponse<T> = {
  data: T;
  status: number;
  /** Round-trip time measured on the client, in ms. */
  latencyMs: number;
  correlationId?: string;
  contentLanguage?: string;
  /** Raw response headers (de FE doc duoc X-Has-More, X-Total-Count...). */
  headers: Headers;
};

const DEFAULT_TIMEOUT_MS = 15_000;

function buildUrl(path: string, query?: ApiRequestOptions["query"]): string {
  const base = getApiBaseUrl();
  const url = `${base}${path.startsWith("/") ? path : `/${path}`}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    params.append(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

/**
 * Absolute URL for a backend path, used for media links that the browser loads
 * directly (`<video src>`, download anchors) instead of going through fetch.
 */
export function apiUrl(path: string, query?: ApiRequestOptions["query"]): string {
  return buildUrl(path, query);
}

function extractDetail(payload: unknown): { detail?: string; issues?: ValidationIssue[] } {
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

let _sharedAuthTokenPromise: Promise<string | null> | null = null;

async function waitForAuth0Token(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (!_sharedAuthTokenPromise) {
    _sharedAuthTokenPromise = (async () => {
      let token = await getEffectiveAuthToken();
      if (token || !isAuth0Configured()) return token;
      for (let i = 0; i < 8; i++) {
        if (signal?.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
        token = await getEffectiveAuthToken();
        if (token) break;
      }
      return token;
    })().finally(() => {
      _sharedAuthTokenPromise = null;
    });
  }
  return _sharedAuthTokenPromise;
}

/**
 * Perform a request against the backend.
 * Always throws `ApiError` on failure — never returns a non-2xx result.
 */
export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResponse<T>> {
  const method = options.method ?? "GET";

  if (!isApiBaseUrlConfigured()) {
    throw new ApiError({
      kind: "config",
      method,
      url: path,
      message: "Chưa khai báo VITE_API_BASE_URL nên không biết gọi backend ở đâu.",
      hint: "Thêm VITE_API_BASE_URL vào file .env (xem .env.example) rồi khởi động lại dev server.",
    });
  }

  const url = buildUrl(path, options.query);
  const headers = new Headers({ Accept: "application/json" });

  if (!options.skipAuth) {
    let token = await getEffectiveAuthToken();
    if (!token && isAuth0Configured() && !options.signal?.aborted) {
      token = await waitForAuth0Token(options.signal);
    }
    if (token) headers.set("Authorization", `Bearer ${token}`);
    const idToken = getEffectiveAuthIdToken();
    if (idToken) headers.set("X-Auth0-Id-Token", idToken);
    const userEmail = getEffectiveAuthUserEmail();
    if (userEmail) headers.set("X-Auth0-User-Email", userEmail);
  }

  let payload: BodyInit | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    payload = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", externalAbort);

  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
      // No cookies are used; the key travels in the Authorization header.
      credentials: "omit",
      mode: "cors",
    });
  } catch (cause) {
    const aborted = controller.signal.aborted;
    throw new ApiError({
      kind: aborted ? "timeout" : "network",
      method,
      url,
      cause,
      message: aborted
        ? `Backend không phản hồi trong ${Math.round(timeoutMs / 1000)}s.`
        : "Request không tới được backend — lỗi mạng, sai base URL, hoặc CORS chặn ở trình duyệt.",
      hint: aborted
        ? "Kiểm tra backend có đang chạy và không bị treo ở tầng proxy."
        : `Mở DevTools → Network → ${method} ${url}. Nếu status là (failed) và Console báo "blocked by CORS policy" thì backend/Caddy chưa trả Access-Control-Allow-Origin — tài liệu §3 xác nhận app FastAPI KHÔNG cài CORSMiddleware.`,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", externalAbort);
  }

  const latencyMs = Date.now() - startedAt;
  const correlationId = response.headers.get("x-correlation-id") ?? undefined;
  const contentLanguage = response.headers.get("content-language") ?? undefined;
  const contentType = response.headers.get("content-type") ?? "";

  const mode = options.parse ?? "auto";
  const wantsJson =
    mode === "json" || (mode === "auto" && contentType.includes("application/json"));

  let rawText: string | undefined;
  let parsed: unknown;
  if (mode !== "none" && response.status !== 204) {
    rawText = await response.text().catch(() => undefined);
    if (wantsJson && rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch (cause) {
        if (response.ok) {
          throw new ApiError({
            kind: "parse",
            method,
            url,
            status: response.status,
            correlationId,
            cause,
            message: "Backend trả 200 nhưng body không phải JSON hợp lệ.",
            hint: "Có thể đang bị proxy/HTML error page chặn giữa đường.",
          });
        }
        parsed = undefined;
      }
    } else {
      parsed = rawText;
    }
  }

  if (!response.ok) {
    const { detail, issues } = extractDetail(parsed);

    if (response.status === 401) {
      // Do NOT wipe the persisted key on a single 401: a transient race during
      // a hard refresh would log the operator out. defaultUnauthorizedHandler
      // clears only the in-memory token and sends /login?reason=unauthorized,
      // which deliberately skips the "already logged in" auto-redirect.
      if (!options.suppressUnauthorizedRedirect) unauthorizedHandler();
    }

    const message =
      (issues && issues.length ? formatIssues(issues) : undefined) ??
      detail ??
      STATUS_FALLBACK[response.status] ??
      `Backend trả về HTTP ${response.status}.`;

    throw new ApiError({
      kind: "http",
      method,
      url,
      status: response.status,
      detail,
      issues,
      correlationId,
      message,
      hint:
        response.status === 401
          ? "Phiên làm việc đã hết hạn hoặc không có quyền truy cập. Vui lòng đăng nhập lại."
          : undefined,
    });
  }

  return {
    data: (mode === "none" ? undefined : parsed) as T,
    status: response.status,
    latencyMs,
    correlationId,
    contentLanguage,
    headers: response.headers,
  };
}

export const api = {
  get: <T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method" | "body">) =>
    apiRequest<T>(path, { ...options, method: "GET" }),
  post: <T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "POST", body }),
  patch: <T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "PATCH", body }),
  delete: <T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "DELETE" }),
};

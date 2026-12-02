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
  ApiError,
  describeApiError,
  extractDetail,
  formatIssues,
  STATUS_FALLBACK,
  type ApiErrorKind,
  type ValidationIssue,
} from "@/lib/api-error";
import {
  getEffectiveAuthIdToken,
  getEffectiveAuthToken,
  setExplicitAuth0Token,
  subscribeAuthChange,
} from "@/lib/auth-token";
import { isAuth0Configured } from "@/lib/auth0";
import { initBffSession, isBffChecked, isBffEnabled, markBffUnauthorized } from "@/lib/bff-auth";
import { purgeGlobalQueryCache } from "@/lib/query-client";

export { ApiError, describeApiError, type ApiErrorKind, type ValidationIssue };

/* -------------------------------------------------------------------------- */
/* Base URL                                                                    */
/* -------------------------------------------------------------------------- */

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Read from the Vite env var. Never hardcode a base URL in source.
 * Set VITE_API_BASE_URL in `.env` / `.env.production` (see `.env.example`).
 */
export function getApiBaseUrl(): string {
  const raw = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (!raw || !raw.trim()) return "";
  const trimmed = raw.trim();
  if (trimmed === "/" || trimmed.toLowerCase() === "same-origin") return "";
  return stripTrailingSlashes(trimmed);
}

export function isApiBaseUrlConfigured(): boolean {
  const raw = import.meta.env.VITE_API_BASE_URL as string | undefined;
  // Trong production (chạy sau Caddy reverse proxy cùng origin), URL tương đối là mặc định hợp lệ.
  if (import.meta.env.PROD) return true;
  return raw !== undefined && raw.trim() !== "";
}

/**
 * Origin cho EDGE NODE điền vào MASTER_API_URL khi tự cài đặt.
 *
 * Khác với dashboard (luôn same-origin qua gateway/Worker), khi SPA được serve
 * từ Cloudflare Workers có thể trỏ edge node qua một origin riêng bằng
 * `VITE_NODE_API_URL` để không đốt quota 100k req/ngày của Worker Free (hoặc
 * trỏ tới endpoint không qua Cloudflare proxy nếu upload export MP4 >100 MB,
 * vì cả Cloudflare proxy lẫn Tunnel Free đều giới hạn 100 MB/request).
 * Nếu không set thì fallback về origin hiện tại như cũ.
 */
export function getNodeApiOrigin(): string {
  const raw = (import.meta.env.VITE_NODE_API_URL as string | undefined)?.trim();
  if (raw) return stripTrailingSlashes(raw);
  return getApiBaseUrl() || (typeof window !== "undefined" ? window.location.origin : "");
}

/* -------------------------------------------------------------------------- */
/* 401 handling                                                                */
/* -------------------------------------------------------------------------- */

type UnauthorizedHandler = () => void;

const PUBLIC_PATHS = new Set(["/login", "/privacy", "/terms", "/pricing"]);

function defaultUnauthorizedHandler() {
  if (typeof window === "undefined") return;
  if (isBffEnabled()) {
    markBffUnauthorized();
    purgeGlobalQueryCache();
    if (!PUBLIC_PATHS.has(window.location.pathname)) {
      const redirect = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.assign(`/login?reason=unauthorized&redirect=${redirect}`);
    }
    return;
  }
  // If user is using Auth0 SSO, avoid instant hard-redirect loop or cache wipe on transient 401s
  if (isAuth0Configured()) {
    return;
  }
  setExplicitAuth0Token(null);
  purgeGlobalQueryCache();
  if (!PUBLIC_PATHS.has(window.location.pathname)) {
    const redirect = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.assign(`/login?reason=unauthorized&redirect=${redirect}`);
  }
}

const unauthorizedHandler: UnauthorizedHandler = defaultUnauthorizedHandler;

/* -------------------------------------------------------------------------- */
/* Request                                                                     */
/* -------------------------------------------------------------------------- */

export type ApiRequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Query params; undefined/null entries are dropped, arrays repeat the key. */
  query?: Record<string, string | number | boolean | null | undefined | Array<string | number>>;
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
    if (Array.isArray(v)) {
      for (const item of v) params.append(k, String(item));
    } else {
      params.append(k, String(v));
    }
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

let _sharedAuthTokenPromise: Promise<string | null> | null = null;

async function waitForAuth0Token(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  if (!_sharedAuthTokenPromise) {
    _sharedAuthTokenPromise = (async () => {
      const immediate = await getEffectiveAuthToken();
      if (immediate || !isAuth0Configured()) return immediate;
      return new Promise<string | null>((resolve) => {
        let settled = false;
        let unsub: (() => void) | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = (token: string | null) => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          unsub?.();
          signal?.removeEventListener("abort", onAbort);
          resolve(token);
        };

        const check = async () => {
          if (settled || signal?.aborted) {
            finish(null);
            return;
          }
          const t = await getEffectiveAuthToken();
          if (t) finish(t);
        };

        const onAbort = () => finish(null);
        signal?.addEventListener("abort", onAbort, { once: true });
        unsub = subscribeAuthChange(() => {
          void check();
        });
        timer = setTimeout(() => {
          void getEffectiveAuthToken().then((t) => finish(t));
        }, 800);
        void check();
      });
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
    if (!isBffChecked()) {
      await initBffSession();
    }
    if (!isBffEnabled()) {
      let token = await getEffectiveAuthToken();
      if (!token && isAuth0Configured() && !options.signal?.aborted) {
        token = await waitForAuth0Token(options.signal);
      }
      if (token) headers.set("Authorization", `Bearer ${token}`);
      const idToken = getEffectiveAuthIdToken();
      if (idToken) headers.set("X-Auth0-Id-Token", idToken);
    }
  }

  if (method !== "GET") {
    headers.set("X-Requested-With", "StreamKeeper");
  }

  let payload: BodyInit | undefined;
  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    payload = JSON.stringify(options.body);
  }

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  const externalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", externalAbort);

  const startedAt = Date.now();
  const baseUrl = getApiBaseUrl();
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: controller.signal,
      credentials: baseUrl === "" ? "same-origin" : "include",
      mode: baseUrl === "" ? "same-origin" : "cors",
    });
  } catch (cause) {
    if (!didTimeout && options.signal?.aborted) {
      throw new ApiError({
        kind: "network",
        method,
        url,
        cause,
        message: "Yêu cầu đã bị huỷ.",
      });
    }
    const timedOut = didTimeout;
    throw new ApiError({
      kind: timedOut ? "timeout" : "network",
      method,
      url,
      cause,
      message: timedOut
        ? `Backend không phản hồi trong ${Math.round(timeoutMs / 1000)}s.`
        : "Request không tới được backend — lỗi mạng, sai base URL, hoặc CORS chặn ở trình duyệt.",
      hint: timedOut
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
  put: <T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "PUT", body }),
  patch: <T = unknown>(path: string, body?: unknown, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "PATCH", body }),
  delete: <T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "DELETE" }),
};

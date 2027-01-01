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
  apiErrorText,
  describeApiError,
  extractDetail,
  formatIssues,
  getStatusFallback,
  type ApiErrorKind,
  type ValidationIssue,
} from "@/lib/api-error";
import { getEffectiveAuthToken, setExplicitAuthToken } from "@/lib/auth-token";
import {
  initBffSession,
  isBffChecked,
  isBffEnabled,
  isBffLoggingOut,
  markBffUnauthorized,
} from "@/lib/bff-auth";
import { getLang } from "@/lib/i18n";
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
  if (isBffLoggingOut()) return;
  if (isBffEnabled()) {
    markBffUnauthorized();
    purgeGlobalQueryCache();
    if (!PUBLIC_PATHS.has(window.location.pathname)) {
      const redirect = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.assign(`/login?reason=unauthorized&redirect=${redirect}`);
    }
    return;
  }
  setExplicitAuthToken(null);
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

/**
 * Fetch priority hint (A-P7). Maps to RequestInit.priority where the browser
 * supports it; unsupported browsers silently ignore the unknown member.
 * "high" for requests gating first frame (playback URL, recording detail),
 * "low" for background work (seek-hint, storyboard, sidebar lists).
 */
export type FetchPriority = "high" | "low" | "auto";

export type ApiRequestOptions = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Browser fetch-priority hint; omit for the browser default. */
  priority?: FetchPriority;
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
  /** Internal guard: prevents infinite retry loops after forced BFF session refresh. */
  _retriedAfterAuthRefresh?: boolean;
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
      message: apiErrorText("apiError.msgConfig"),
      hint: "Configure VITE_API_BASE_URL in .env (see .env.example) and restart the dev server.",
    });
  }

  const url = buildUrl(path, options.query);
  const headers = new Headers({
    Accept: "application/json",
    "Accept-Language": getLang(),
  });

  if (!options.skipAuth) {
    if (!isBffChecked()) {
      await initBffSession();
    }
    if (!isBffEnabled()) {
      const token = await getEffectiveAuthToken();
      if (token) headers.set("Authorization", `Bearer ${token}`);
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
    // Intersection type keeps this compiling on DOM libs without
    // RequestInit.priority; at runtime the member is passed through and
    // browsers without fetch-priority support ignore it.
    const init: RequestInit & { priority?: FetchPriority } = {
      method,
      headers,
      body: payload,
      signal: controller.signal,
      credentials: baseUrl === "" ? "same-origin" : "include",
      mode: baseUrl === "" ? "same-origin" : "cors",
      ...(options.priority ? { priority: options.priority } : {}),
    };
    response = await fetch(url, init);
  } catch (cause) {
    if (!didTimeout && options.signal?.aborted) {
      throw new ApiError({
        kind: "network",
        method,
        url,
        cause,
        message: apiErrorText("apiError.msgCancelled"),
      });
    }
    const timedOut = didTimeout;
    throw new ApiError({
      kind: timedOut ? "timeout" : "network",
      method,
      url,
      cause,
      message: timedOut
        ? apiErrorText("apiError.msgTimeout", { seconds: Math.round(timeoutMs / 1000) })
        : apiErrorText("apiError.msgNetwork"),
      hint: timedOut
        ? "Check that the backend is running and not stalled behind the proxy."
        : `Open DevTools → Network → ${method} ${url} to inspect network/CORS status.`,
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
            message: apiErrorText("apiError.msgParse"),
            hint: "An upstream proxy or HTML error page may have intercepted the response.",
          });
        }
        parsed = undefined;
      }
    } else {
      parsed = rawText;
    }
  }

  if (!response.ok) {
    const {
      detail,
      issues,
      rayId: bodyRayId,
    } = extractDetail(parsed, {
      contentType,
      status: response.status,
    });
    const cfRay = response.headers.get("cf-ray")?.trim() || bodyRayId;

    if (response.status === 401) {
      const forceClearSession = response.headers.get("x-sk-clear-session") === "1";
      if (
        !forceClearSession &&
        !options.skipAuth &&
        !options._retriedAfterAuthRefresh &&
        isBffEnabled()
      ) {
        // One silent BFF session refresh + retry absorbs transient token-expiry
        // races (e.g. concurrent Refresh clicks right at Google's 1h id_token edge).
        const refreshed = await initBffSession(true);
        if (refreshed.enabled && refreshed.authenticated) {
          return apiRequest<T>(path, { ...options, _retriedAfterAuthRefresh: true });
        }
      }
      // Do NOT wipe the persisted key on a single 401: a transient race during
      // a hard refresh would log the operator out. defaultUnauthorizedHandler
      // clears only the in-memory token and sends /login?reason=unauthorized,
      // which deliberately skips the "already logged in" auto-redirect.
      // When the backend explicitly signals X-SK-Clear-Session: 1 (e.g. account
      // deleted or session revoked), force immediate logout even during initial boot.
      if (forceClearSession || !options.suppressUnauthorizedRedirect) {
        unauthorizedHandler();
      }
    }

    const message =
      (issues && issues.length ? formatIssues(issues) : undefined) ??
      detail ??
      getStatusFallback(response.status) ??
      apiErrorText("apiError.httpGeneric", { status: response.status });

    const hintParts = [
      response.status === 401 ? apiErrorText("apiError.hint401") : null,
      cfRay ? `Cloudflare Ray ID: ${cfRay}` : null,
    ].filter(Boolean);

    const rawRetryAfter = response.headers.get("retry-after")?.trim();
    let retryAfterSeconds: number | undefined;
    if (rawRetryAfter) {
      if (/^\d+$/.test(rawRetryAfter)) {
        const parsedSec = Number.parseInt(rawRetryAfter, 10);
        if (Number.isFinite(parsedSec) && parsedSec > 0) retryAfterSeconds = parsedSec;
      } else {
        const dateMs = Date.parse(rawRetryAfter);
        if (Number.isFinite(dateMs)) {
          const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
          if (deltaSec > 0) retryAfterSeconds = deltaSec;
        }
      }
    }

    throw new ApiError({
      kind: "http",
      method,
      url,
      status: response.status,
      detail,
      issues,
      correlationId,
      message,
      hint: hintParts.length ? hintParts.join(" · ") : undefined,
      retryAfterSeconds,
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

/**
 * Fire-and-forget beacon POST (playback QoE). fetch keepalive instead of
 * navigator.sendBeacon: sendBeacon cannot set X-Requested-With/Authorization,
 * so it would 403 under BFF CSRF and 401 in API-key mode. Never throws,
 * never redirects on 401, payload capped well under the keepalive budget.
 */
export function apiBeacon(path: string, body: unknown): void {
  try {
    const payload = JSON.stringify(body);
    if (payload.length > 8192) return;
    const baseUrl = getApiBaseUrl();
    const headers = new Headers({
      "Content-Type": "application/json",
      "X-Requested-With": "StreamKeeper",
    });
    const send = (token: string | null) => {
      if (token && !isBffEnabled()) headers.set("Authorization", `Bearer ${token}`);
      void fetch(buildUrl(path), {
        method: "POST",
        headers,
        body: payload,
        keepalive: true,
        credentials: baseUrl === "" ? "same-origin" : "include",
        mode: baseUrl === "" ? "same-origin" : "cors",
      }).catch(() => {});
    };
    if (isBffEnabled() || isBffChecked()) {
      // BFF cookie auth needs no token; resolve synchronously so a pagehide
      // flush is not lost waiting on an async token lookup.
      if (isBffEnabled()) send(null);
      else
        void getEffectiveAuthToken()
          .then(send)
          .catch(() => send(null));
    } else {
      void initBffSession()
        .then(() => (isBffEnabled() ? send(null) : getEffectiveAuthToken().then(send)))
        .catch(() => send(null));
    }
  } catch {
    /* telemetry must never break playback */
  }
}

/**
 * Edge BFF (Backend-for-Frontend) helpers for Cloudflare Workers.
 *
 * Encrypts API keys and Auth0 OAuth tokens into AES-256-GCM HttpOnly cookies
 * (`__Host-sk_session` on HTTPS, `sk_session` on local HTTP) so credentials
 * never touch browser JavaScript or localStorage.
 *
 * Uses Web Crypto / Fetch / URL standard APIs only (runs both on Cloudflare
 * Workers and under Node 22 for automated regression tests).
 */

export interface BffEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  ORIGIN_URL?: string;
  BFF_COOKIE_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  AUTH0_DOMAIN?: string;
  AUTH0_CLIENT_ID?: string;
  AUTH0_CLIENT_SECRET?: string;
  AUTH0_AUDIENCE?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  CF_WEB_ANALYTICS_TOKEN?: string;
}

export type BffSessionMode = "api_key" | "auth0" | "google";

export type BffSessionPayload = {
  mode: BffSessionMode;
  token: string;
  idToken?: string;
  refreshToken?: string;
  email?: string;
  exp: number;
};

type PkceCookiePayload = {
  provider?: "auth0" | "google";
  state: string;
  codeVerifier: string;
  redirect: string;
  exp: number;
};

const COOKIE_CHUNK_SIZE = 3400;
const API_KEY_SESSION_TTL_SEC = 30 * 86400;
const PKCE_COOKIE_TTL_SEC = 300;
const BFF_COOKIE_NAME_RE = /^(?:__Host-)?sk_(?:session|pkce)(?:\.\d+)?$/;

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();
const EDGE_AUTH_RATE_WINDOW_MS = 60_000;
const EDGE_AUTH_RATE_MAX_KEYS = 2048;
const edgeAuthRateStore = new Map<string, number[]>();

export function resetBffRateLimits(): void {
  edgeAuthRateStore.clear();
}

function getEdgeClientIp(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip")?.trim() ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function checkEdgeAuthRateLimit(
  request: Request,
  bucket: string,
  maxRequests: number,
): Response | null {
  const ip = getEdgeClientIp(request);
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const cutoff = now - EDGE_AUTH_RATE_WINDOW_MS;
  const existing = (edgeAuthRateStore.get(key) ?? []).filter((ts) => ts >= cutoff);

  if (existing.length >= maxRequests) {
    const retryAfter = Math.max(
      1,
      Math.ceil((EDGE_AUTH_RATE_WINDOW_MS - (now - existing[0]!)) / 1000),
    );
    edgeAuthRateStore.set(key, existing);
    return jsonResponse(
      429,
      { detail: `Too many authentication requests. Please retry after ${retryAfter}s.` },
      {
        "Retry-After": String(retryAfter),
        "X-RateLimit-Limit": String(maxRequests),
        "X-RateLimit-Remaining": "0",
      },
    );
  }

  existing.push(now);
  if (edgeAuthRateStore.size >= EDGE_AUTH_RATE_MAX_KEYS && !edgeAuthRateStore.has(key)) {
    const firstKey = edgeAuthRateStore.keys().next().value;
    if (firstKey !== undefined) edgeAuthRateStore.delete(firstKey);
  }
  edgeAuthRateStore.set(key, existing);
  return null;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export function isBffConfigured(env: Pick<BffEnv, "BFF_COOKIE_SECRET">): boolean {
  return Boolean(env.BFF_COOKIE_SECRET && env.BFF_COOKIE_SECRET.trim().length >= 16);
}

const SAFE_AUTH0_HOSTNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const SAFE_OAUTH_ERROR_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Reject ASCII control chars (\x00-\x1f, \x7f) and backslashes in redirect paths.
// eslint-disable-next-line no-control-regex
const UNSAFE_REDIRECT_CHARS_RE = /[\x00-\x1f\x7f\\]/;

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const maxLen = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function stripTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function normalizeAuth0Domain(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withoutScheme = stripTrailingChar(trimmed.replace(/^https?:\/\//i, ""), 47);
  if (!withoutScheme || !SAFE_AUTH0_HOSTNAME_RE.test(withoutScheme)) return null;
  return withoutScheme;
}

export function isGoogleBffConfigured(
  env: Pick<BffEnv, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">,
): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
}

export function isAuth0BffConfigured(
  env: Pick<BffEnv, "AUTH0_DOMAIN" | "AUTH0_CLIENT_ID">,
): boolean {
  return Boolean(normalizeAuth0Domain(env.AUTH0_DOMAIN) && env.AUTH0_CLIENT_ID?.trim());
}

const CF_WEB_ANALYTICS_TOKEN_RE = /^[0-9a-f]{32}$/i;

export function getTurnstileSiteKey(
  env: Pick<BffEnv, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET_KEY">,
): string | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  const secretKey = env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey || !secretKey) return null;
  return siteKey;
}

export function getWebAnalyticsToken(env: Pick<BffEnv, "CF_WEB_ANALYTICS_TOKEN">): string | null {
  const token = env.CF_WEB_ANALYTICS_TOKEN?.trim();
  if (!token || !CF_WEB_ANALYTICS_TOKEN_RE.test(token)) return null;
  return token;
}

export async function verifyTurnstileToken(
  token: string,
  secret: string,
  opts: { remoteIp?: string; expectedHostname?: string } = {},
): Promise<boolean> {
  const cleanToken = token.trim();
  if (!cleanToken || cleanToken.length > 2048) return false;
  try {
    const form = new URLSearchParams({
      secret: secret.trim(),
      response: cleanToken,
    });
    if (opts.remoteIp && opts.remoteIp !== "unknown") {
      form.set("remoteip", opts.remoteIp);
    }
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: unknown; hostname?: unknown };
    if (data?.success !== true) return false;
    if (
      typeof data.hostname === "string" &&
      data.hostname.trim() &&
      opts.expectedHostname &&
      opts.expectedHostname !== "localhost" &&
      opts.expectedHostname !== "127.0.0.1" &&
      data.hostname.trim().toLowerCase() !== opts.expectedHostname.toLowerCase()
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const BFF_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};
const SESSION_SEAL_AAD = "bff-session";
const PKCE_SEAL_AAD = "bff-pkce";

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
  setCookies: string[] = [],
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...BFF_SECURITY_HEADERS,
    ...extraHeaders,
  });
  for (const c of setCookies) {
    headers.append("Set-Cookie", c);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function redirectResponse(location: string, setCookies: string[] = []): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    ...BFF_SECURITY_HEADERS,
  });
  for (const c of setCookies) {
    headers.append("Set-Cookie", c);
  }
  return new Response(null, { status: 302, headers });
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return stripTrailingChar(btoa(binary).replace(/\+/g, "-").replace(/\//g, "_"), 61);
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function randomBase64Url(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toBase64Url(new Uint8Array(digest));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function getAesKey(secret: string): Promise<CryptoKey> {
  const keyText = secret.trim();
  let cached = derivedKeyCache.get(keyText);
  if (!cached) {
    cached = (async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyText));
      return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
    })();
    if (derivedKeyCache.size > 4) derivedKeyCache.clear();
    derivedKeyCache.set(keyText, cached);
  }
  try {
    return await cached;
  } catch (err) {
    derivedKeyCache.delete(keyText);
    throw err;
  }
}

export async function sealJson(
  payload: unknown,
  secret: string,
  aad: string = SESSION_SEAL_AAD,
): Promise<string> {
  const key = await getAesKey(secret);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const additionalData = toArrayBuffer(new TextEncoder().encode(aad));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData },
    key,
    toArrayBuffer(encoded),
  );
  return `v2.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

export async function unsealJson<T>(
  sealed: string,
  secret: string,
  aad: string = SESSION_SEAL_AAD,
): Promise<T | null> {
  if (!sealed) return null;
  const parts = sealed.split(".");
  if (parts.length !== 3) return null;
  const version = parts[0];
  if (version !== "v2" && version !== "v1") return null;
  // Legacy v1 cookies (issued before AAD binding) are accepted only for session cookies
  // during zero-downtime rollout; short-lived PKCE cookies strictly require v2 + AAD.
  if (version === "v1" && aad !== SESSION_SEAL_AAD) return null;
  try {
    const iv = fromBase64Url(parts[1]);
    if (iv.byteLength !== 12) return null;
    const cipher = fromBase64Url(parts[2]);
    const key = await getAesKey(secret);
    const decryptParams: AesGcmParams =
      version === "v2"
        ? {
            name: "AES-GCM",
            iv: toArrayBuffer(iv),
            additionalData: toArrayBuffer(new TextEncoder().encode(aad)),
          }
        : { name: "AES-GCM", iv: toArrayBuffer(iv) };
    const plain = await crypto.subtle.decrypt(decryptParams, key, toArrayBuffer(cipher));
    return JSON.parse(new TextDecoder().decode(plain)) as T;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) map.set(name, val);
  }
  return map;
}

function readChunkedCookie(cookies: Map<string, string>, baseName: string): string | null {
  const head = cookies.get(baseName);
  if (!head) return null;
  let combined = head;
  for (let i = 1; i <= 24; i++) {
    const next = cookies.get(`${baseName}.${i}`);
    if (!next) break;
    combined += next;
  }
  return combined;
}

function formatSetCookie(name: string, value: string, maxAge: number, isHttps: boolean): string {
  const attrs = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAge))}`,
  ];
  if (isHttps) attrs.push("Secure");
  return attrs.join("; ");
}

function buildChunkedSetCookies(
  baseName: string,
  value: string,
  opts: { maxAge: number; isHttps: boolean; existingCookies: Map<string, string> },
): string[] {
  const headers: string[] = [];
  const chunks: string[] = [];
  if (value.length > 0) {
    for (let i = 0; i < value.length; i += COOKIE_CHUNK_SIZE) {
      chunks.push(value.slice(i, i + COOKIE_CHUNK_SIZE));
    }
  }

  for (let i = 0; i < chunks.length; i++) {
    const name = i === 0 ? baseName : `${baseName}.${i}`;
    headers.push(formatSetCookie(name, chunks[i], opts.maxAge, opts.isHttps));
  }

  if (chunks.length === 0) {
    headers.push(formatSetCookie(baseName, "", 0, opts.isHttps));
  }

  const chunkPrefix = `${baseName}.`;
  for (const existingName of opts.existingCookies.keys()) {
    if (!existingName.startsWith(chunkPrefix)) continue;
    const idx = Number(existingName.slice(chunkPrefix.length));
    if (Number.isInteger(idx) && idx >= chunks.length) {
      headers.push(formatSetCookie(existingName, "", 0, opts.isHttps));
    }
  }

  return headers;
}

export function stripBffCookiesFromHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const kept: string[] = [];
  for (const rawPart of cookieHeader.split(";")) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    const name = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed;
    if (!BFF_COOKIE_NAME_RE.test(name)) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

function sessionCookieName(isHttps: boolean): string {
  return isHttps ? "__Host-sk_session" : "sk_session";
}

function pkceCookieName(isHttps: boolean): string {
  return isHttps ? "__Host-sk_pkce" : "sk_pkce";
}

function decodeJwtEmail(jwt?: string): string | undefined {
  if (!jwt) return undefined;
  const parts = jwt.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const json = new TextDecoder().decode(fromBase64Url(parts[1]));
    const claims = JSON.parse(json) as { email?: unknown };
    return typeof claims.email === "string" && claims.email.trim()
      ? claims.email.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeRedirectPath(raw: string | null): string {
  if (!raw) return "/dashboard";
  if (UNSAFE_REDIRECT_CHARS_RE.test(raw)) return "/dashboard";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    UNSAFE_REDIRECT_CHARS_RE.test(trimmed) ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return "/dashboard";
  }
  return trimmed;
}

export function verifyCsrf(request: Request, url: URL): Response | null {
  if (request.headers.get("x-requested-with") !== "StreamKeeper") {
    return jsonResponse(403, { detail: "CSRF validation failed" });
  }
  const originHeader = request.headers.get("origin")?.trim();
  if (originHeader) {
    if (originHeader === url.origin) return null;
    return jsonResponse(403, { detail: "CSRF validation failed" });
  }
  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    try {
      if (new URL(refererHeader).origin === url.origin) return null;
    } catch {
      /* invalid referer */
    }
  }
  return jsonResponse(403, { detail: "CSRF validation failed" });
}

type ReadSessionResult = {
  session: BffSessionPayload | null;
  setCookies: string[];
};

async function readAndRefreshSession(
  request: Request,
  url: URL,
  env: BffEnv,
): Promise<ReadSessionResult> {
  if (!isBffConfigured(env)) {
    return { session: null, setCookies: [] };
  }
  const secret = env.BFF_COOKIE_SECRET!.trim();
  const isHttps = url.protocol === "https:";
  const baseName = sessionCookieName(isHttps);
  const cookies = parseCookies(request.headers.get("cookie"));
  const rawCookie = readChunkedCookie(cookies, baseName);
  if (!rawCookie) {
    return { session: null, setCookies: [] };
  }

  const parsed = await unsealJson<BffSessionPayload>(rawCookie, secret);
  if (!parsed || !parsed.token || !Number.isFinite(parsed.exp)) {
    return {
      session: null,
      setCookies: buildChunkedSetCookies(baseName, "", {
        maxAge: 0,
        isHttps,
        existingCookies: cookies,
      }),
    };
  }

  const now = nowSec();
  if (parsed.mode === "api_key") {
    if (parsed.exp <= now) {
      return {
        session: null,
        setCookies: buildChunkedSetCookies(baseName, "", {
          maxAge: 0,
          isHttps,
          existingCookies: cookies,
        }),
      };
    }
    return { session: parsed, setCookies: [] };
  }

  // OAuth session (Google / Auth0): attempt silent refresh when expiring within 120s.
  if (parsed.exp > now + 120) {
    return { session: parsed, setCookies: [] };
  }

  if (parsed.mode === "google" && parsed.refreshToken && isGoogleBffConfigured(env)) {
    try {
      const form = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: env.GOOGLE_CLIENT_ID!.trim(),
        client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
        refresh_token: parsed.refreshToken,
      });
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      });
      if (tokenRes.ok) {
        const tokenData = (await tokenRes.json()) as {
          id_token?: string;
          expires_in?: number;
        };
        if (tokenData.id_token) {
          const expiresIn =
            typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
              ? tokenData.expires_in
              : 3600;
          const nextSession: BffSessionPayload = {
            mode: "google",
            token: tokenData.id_token,
            idToken: tokenData.id_token,
            refreshToken: parsed.refreshToken,
            email: decodeJwtEmail(tokenData.id_token) ?? parsed.email,
            exp: now + expiresIn,
          };
          const sealed = await sealJson(nextSession, secret);
          const setCookies = buildChunkedSetCookies(baseName, sealed, {
            maxAge: API_KEY_SESSION_TTL_SEC,
            isHttps,
            existingCookies: cookies,
          });
          return { session: nextSession, setCookies };
        }
      }
    } catch {
      /* transient refresh error falls through to expiry check */
    }
  }

  const domain = normalizeAuth0Domain(env.AUTH0_DOMAIN);
  const clientId = env.AUTH0_CLIENT_ID?.trim();
  if (parsed.mode === "auth0" && parsed.refreshToken && domain && clientId) {
    try {
      const body: Record<string, string> = {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: parsed.refreshToken,
      };
      if (env.AUTH0_CLIENT_SECRET?.trim()) {
        body.client_secret = env.AUTH0_CLIENT_SECRET.trim();
      }
      const tokenRes = await fetch(`https://${domain}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
      });
      if (tokenRes.ok) {
        const tokenData = (await tokenRes.json()) as {
          access_token?: string;
          id_token?: string;
          refresh_token?: string;
          expires_in?: number;
        };
        if (tokenData.access_token) {
          const expiresIn =
            typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
              ? tokenData.expires_in
              : 3600;
          const nextIdToken = tokenData.id_token ?? parsed.idToken;
          const nextRefresh = tokenData.refresh_token ?? parsed.refreshToken;
          const nextSession: BffSessionPayload = {
            mode: "auth0",
            token: tokenData.access_token,
            idToken: nextIdToken,
            refreshToken: nextRefresh,
            email: decodeJwtEmail(nextIdToken) ?? parsed.email,
            exp: now + expiresIn,
          };
          const sealed = await sealJson(nextSession, secret);
          const setCookies = buildChunkedSetCookies(baseName, sealed, {
            maxAge: nextRefresh ? API_KEY_SESSION_TTL_SEC : expiresIn,
            isHttps,
            existingCookies: cookies,
          });
          return { session: nextSession, setCookies };
        }
      }
    } catch {
      /* transient refresh error falls through to expiry check */
    }
  }

  if (parsed.exp <= now) {
    return {
      session: null,
      setCookies: buildChunkedSetCookies(baseName, "", {
        maxAge: 0,
        isHttps,
        existingCookies: cookies,
      }),
    };
  }
  return { session: parsed, setCookies: [] };
}

export type BffProxyAuthResult = {
  errorResponse?: Response;
  headers: Headers;
  setCookies: string[];
};

export async function prepareBffApiProxy(
  request: Request,
  url: URL,
  env: BffEnv,
): Promise<BffProxyAuthResult> {
  const headers = new Headers(request.headers);
  // Strip internal queue-relay headers so external clients can never spoof trusted relay auth.
  headers.delete("x-sk-queue-relay");
  headers.delete("x-sk-queue-relay-secret");
  headers.delete("x-sk-queue-trace-id");
  const cleanedCookies = stripBffCookiesFromHeader(request.headers.get("cookie"));
  if (cleanedCookies) headers.set("cookie", cleanedCookies);
  else headers.delete("cookie");

  // Keep explicit Bearer intact for Edge Nodes (/api/v1/nodes/*) or fallback clients.
  if (headers.has("authorization")) {
    return { headers, setCookies: [] };
  }

  if (
    !isBffConfigured(env) ||
    url.pathname.startsWith("/media/") ||
    url.pathname.startsWith("/api/v1/billing/webhook/")
  ) {
    return { headers, setCookies: [] };
  }

  const { session, setCookies } = await readAndRefreshSession(request, url, env);
  if (session) {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const csrfError = verifyCsrf(request, url);
      if (csrfError) {
        return { errorResponse: csrfError, headers, setCookies: [] };
      }
    }
    headers.set("Authorization", `Bearer ${session.token}`);
    if (session.idToken) {
      headers.set("X-Auth0-Id-Token", session.idToken);
    }
  }

  return { headers, setCookies };
}

async function handleGetSession(request: Request, url: URL, env: BffEnv, origin: URL | null) {
  const webAnalyticsToken = getWebAnalyticsToken(env);
  if (!isBffConfigured(env) || !origin) {
    return jsonResponse(200, {
      enabled: false,
      authenticated: false,
      googleEnabled: false,
      auth0Enabled: false,
      ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
    });
  }

  const turnstileSiteKey = getTurnstileSiteKey(env);
  const { session, setCookies } = await readAndRefreshSession(request, url, env);
  return jsonResponse(
    200,
    {
      enabled: true,
      authenticated: Boolean(session),
      googleEnabled: isGoogleBffConfigured(env),
      auth0Enabled: isAuth0BffConfigured(env),
      ...(turnstileSiteKey ? { turnstileSiteKey } : {}),
      ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
      ...(session ? { mode: session.mode, email: session.email } : {}),
    },
    undefined,
    setCookies,
  );
}

async function handleLoginWithKey(request: Request, url: URL, env: BffEnv, origin: URL | null) {
  if (!isBffConfigured(env) || !origin) {
    return jsonResponse(503, { detail: "Edge BFF is not configured" });
  }
  const csrfError = verifyCsrf(request, url);
  if (csrfError) return csrfError;

  let body: { apiKey?: unknown; turnstileToken?: unknown } | null = null;
  try {
    body = (await request.json()) as { apiKey?: unknown; turnstileToken?: unknown };
  } catch {
    return jsonResponse(400, { detail: "Invalid JSON body" });
  }

  const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
  if (!apiKey) {
    return jsonResponse(400, { detail: "API key is required" });
  }

  if (getTurnstileSiteKey(env)) {
    const turnstileToken =
      typeof body?.turnstileToken === "string" ? body.turnstileToken.trim() : "";
    if (!turnstileToken) {
      return jsonResponse(400, { detail: "Turnstile verification is required" });
    }
    const verified = await verifyTurnstileToken(turnstileToken, env.TURNSTILE_SECRET_KEY!, {
      remoteIp: getEdgeClientIp(request),
      expectedHostname: url.hostname,
    });
    if (!verified) {
      return jsonResponse(403, { detail: "Turnstile verification failed. Please retry." });
    }
  }

  const upstreamHeaders: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) upstreamHeaders["CF-Connecting-IP"] = cfIp;
  const xff = request.headers.get("x-forwarded-for")?.trim();
  if (xff) upstreamHeaders["X-Forwarded-For"] = xff;

  let upstream: Response;
  try {
    upstream = await fetch(new URL("/api/v1/users/me", origin), {
      method: "GET",
      headers: upstreamHeaders,
    });
  } catch {
    return jsonResponse(502, { detail: "Upstream origin unreachable" });
  }

  if (!upstream.ok) {
    let detail = "Invalid API key";
    try {
      const errJson = (await upstream.json()) as { detail?: unknown };
      if (typeof errJson?.detail === "string" && errJson.detail.trim()) {
        detail = errJson.detail.trim();
      }
    } catch {
      /* ignore non-JSON upstream error */
    }
    const status = upstream.status === 401 || upstream.status === 403 ? upstream.status : 502;
    return jsonResponse(status, { detail });
  }

  let email: string | undefined;
  try {
    const profile = (await upstream.json()) as { email?: unknown };
    if (typeof profile?.email === "string" && profile.email.trim()) {
      email = profile.email.trim();
    }
  } catch {
    /* optional email metadata */
  }

  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  const sealed = await sealJson(
    {
      mode: "api_key",
      token: apiKey,
      email,
      exp: nowSec() + API_KEY_SESSION_TTL_SEC,
    } satisfies BffSessionPayload,
    env.BFF_COOKIE_SECRET!.trim(),
  );
  const setCookies = buildChunkedSetCookies(sessionCookieName(isHttps), sealed, {
    maxAge: API_KEY_SESSION_TTL_SEC,
    isHttps,
    existingCookies,
  });

  return jsonResponse(
    200,
    {
      enabled: true,
      authenticated: true,
      googleEnabled: isGoogleBffConfigured(env),
      auth0Enabled: isAuth0BffConfigured(env),
      mode: "api_key" as const,
      email,
    },
    undefined,
    setCookies,
  );
}

async function handleLoginGoogle(request: Request, url: URL, env: BffEnv) {
  if (!isBffConfigured(env) || !isGoogleBffConfigured(env)) {
    return redirectResponse(`${url.origin}/login?error=google_not_configured`);
  }

  const clientId = env.GOOGLE_CLIENT_ID!.trim();
  const redirect = sanitizeRedirectPath(url.searchParams.get("redirect"));
  const state = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  const sealedPkce = await sealJson(
    {
      provider: "google",
      state,
      codeVerifier,
      redirect,
      exp: nowSec() + PKCE_COOKIE_TTL_SEC,
    } satisfies PkceCookiePayload,
    env.BFF_COOKIE_SECRET!.trim(),
    PKCE_SEAL_AAD,
  );
  const setCookies = buildChunkedSetCookies(pkceCookieName(isHttps), sealedPkce, {
    maxAge: PKCE_COOKIE_TTL_SEC,
    isHttps,
    existingCookies,
  });

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", `${url.origin}/bff/callback`);
  authUrl.searchParams.set("scope", "openid email profile");
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "select_account consent");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  return redirectResponse(authUrl.toString(), setCookies);
}

async function handleLoginAuth0(request: Request, url: URL, env: BffEnv) {
  if (!isBffConfigured(env) || !isAuth0BffConfigured(env)) {
    return redirectResponse(`${url.origin}/login?error=auth0_not_configured`);
  }

  const domain = normalizeAuth0Domain(env.AUTH0_DOMAIN)!;
  const clientId = env.AUTH0_CLIENT_ID!.trim();
  const redirect = sanitizeRedirectPath(url.searchParams.get("redirect"));
  const state = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  const sealedPkce = await sealJson(
    {
      provider: "auth0",
      state,
      codeVerifier,
      redirect,
      exp: nowSec() + PKCE_COOKIE_TTL_SEC,
    } satisfies PkceCookiePayload,
    env.BFF_COOKIE_SECRET!.trim(),
    PKCE_SEAL_AAD,
  );
  const setCookies = buildChunkedSetCookies(pkceCookieName(isHttps), sealedPkce, {
    maxAge: PKCE_COOKIE_TTL_SEC,
    isHttps,
    existingCookies,
  });

  const authUrl = new URL(`https://${domain}/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", `${url.origin}/bff/callback`);
  authUrl.searchParams.set("scope", "openid profile email offline_access");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);
  const audience = env.AUTH0_AUDIENCE?.trim();
  if (audience) authUrl.searchParams.set("audience", audience);

  return redirectResponse(authUrl.toString(), setCookies);
}

async function handleOAuthCallback(request: Request, url: URL, env: BffEnv) {
  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  const pkceName = pkceCookieName(isHttps);
  const clearPkceCookies = buildChunkedSetCookies(pkceName, "", {
    maxAge: 0,
    isHttps,
    existingCookies,
  });

  if (!isBffConfigured(env)) {
    return redirectResponse(`${url.origin}/login?error=bff_not_configured`, clearPkceCookies);
  }

  const oauthError = url.searchParams.get("error");
  if (oauthError) {
    const cleanCode = oauthError.trim();
    const safeCode = SAFE_OAUTH_ERROR_RE.test(cleanCode) ? cleanCode : "oauth_error";
    return redirectResponse(
      `${url.origin}/login?error=${encodeURIComponent(safeCode)}`,
      clearPkceCookies,
    );
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  const rawPkce = readChunkedCookie(existingCookies, pkceName);
  const pkce = rawPkce
    ? await unsealJson<PkceCookiePayload>(rawPkce, env.BFF_COOKIE_SECRET!, PKCE_SEAL_AAD)
    : null;
  if (!code || !state || !pkce || !timingSafeEqualStr(pkce.state, state) || pkce.exp <= nowSec()) {
    return redirectResponse(`${url.origin}/login?error=invalid_state`, clearPkceCookies);
  }

  if (pkce.provider === "google") {
    if (!isGoogleBffConfigured(env)) {
      return redirectResponse(`${url.origin}/login?error=google_not_configured`, clearPkceCookies);
    }
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: env.GOOGLE_CLIENT_SECRET!.trim(),
      code,
      code_verifier: pkce.codeVerifier,
      redirect_uri: `${url.origin}/bff/callback`,
    });
    let tokenRes: Response;
    try {
      tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      });
    } catch {
      return redirectResponse(`${url.origin}/login?error=google_unreachable`, clearPkceCookies);
    }
    if (!tokenRes.ok) {
      return redirectResponse(`${url.origin}/login?error=token_exchange_failed`, clearPkceCookies);
    }
    const tokenData = (await tokenRes.json()) as {
      id_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokenData.id_token) {
      return redirectResponse(`${url.origin}/login?error=missing_id_token`, clearPkceCookies);
    }
    const expiresIn =
      typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
        ? tokenData.expires_in
        : 3600;
    const session: BffSessionPayload = {
      mode: "google",
      token: tokenData.id_token,
      idToken: tokenData.id_token,
      refreshToken: tokenData.refresh_token,
      email: decodeJwtEmail(tokenData.id_token),
      exp: nowSec() + expiresIn,
    };
    const sealedSession = await sealJson(session, env.BFF_COOKIE_SECRET!.trim());
    const sessionCookies = buildChunkedSetCookies(sessionCookieName(isHttps), sealedSession, {
      maxAge: tokenData.refresh_token ? API_KEY_SESSION_TTL_SEC : expiresIn,
      isHttps,
      existingCookies,
    });
    const targetPath = sanitizeRedirectPath(pkce.redirect);
    return redirectResponse(`${url.origin}${targetPath}`, [...clearPkceCookies, ...sessionCookies]);
  }

  if (!isAuth0BffConfigured(env)) {
    return redirectResponse(`${url.origin}/login?error=auth0_not_configured`, clearPkceCookies);
  }

  const domain = normalizeAuth0Domain(env.AUTH0_DOMAIN)!;
  const clientId = env.AUTH0_CLIENT_ID!.trim();
  const tokenPayload: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: pkce.codeVerifier,
    redirect_uri: `${url.origin}/bff/callback`,
  };
  if (env.AUTH0_CLIENT_SECRET?.trim()) {
    tokenPayload.client_secret = env.AUTH0_CLIENT_SECRET.trim();
  }

  let tokenRes: Response;
  try {
    tokenRes = await fetch(`https://${domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(tokenPayload),
    });
  } catch {
    return redirectResponse(`${url.origin}/login?error=auth0_unreachable`, clearPkceCookies);
  }

  if (!tokenRes.ok) {
    return redirectResponse(`${url.origin}/login?error=token_exchange_failed`, clearPkceCookies);
  }

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    id_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!tokenData.access_token) {
    return redirectResponse(`${url.origin}/login?error=missing_access_token`, clearPkceCookies);
  }

  const expiresIn =
    typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
      ? tokenData.expires_in
      : 3600;
  const email = decodeJwtEmail(tokenData.id_token) ?? decodeJwtEmail(tokenData.access_token);
  const session: BffSessionPayload = {
    mode: "auth0",
    token: tokenData.access_token,
    idToken: tokenData.id_token,
    refreshToken: tokenData.refresh_token,
    email,
    exp: nowSec() + expiresIn,
  };
  const sealedSession = await sealJson(session, env.BFF_COOKIE_SECRET!.trim());
  const sessionCookies = buildChunkedSetCookies(sessionCookieName(isHttps), sealedSession, {
    maxAge: tokenData.refresh_token ? API_KEY_SESSION_TTL_SEC : expiresIn,
    isHttps,
    existingCookies,
  });

  const targetPath = sanitizeRedirectPath(pkce.redirect);
  return redirectResponse(`${url.origin}${targetPath}`, [...clearPkceCookies, ...sessionCookies]);
}

async function handleLogout(request: Request, url: URL, env: BffEnv) {
  const csrfError = verifyCsrf(request, url);
  if (csrfError) return csrfError;

  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  let sessionMode: BffSessionMode | null = null;
  let googleRefreshToken: string | undefined;
  if (isBffConfigured(env)) {
    const rawSession = readChunkedCookie(existingCookies, sessionCookieName(isHttps));
    if (rawSession) {
      const parsed = await unsealJson<BffSessionPayload>(rawSession, env.BFF_COOKIE_SECRET!.trim());
      sessionMode = parsed?.mode ?? null;
      if (parsed?.mode === "google" && parsed.refreshToken) {
        googleRefreshToken = parsed.refreshToken;
      }
    }
  }

  if (googleRefreshToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: googleRefreshToken }).toString(),
      });
    } catch {
      /* best-effort upstream token revocation */
    }
  }

  const clearCookies = [
    ...buildChunkedSetCookies(sessionCookieName(isHttps), "", {
      maxAge: 0,
      isHttps,
      existingCookies,
    }),
    ...buildChunkedSetCookies(pkceCookieName(isHttps), "", {
      maxAge: 0,
      isHttps,
      existingCookies,
    }),
  ];

  let logoutUrl: string | undefined;
  const domain = normalizeAuth0Domain(env.AUTH0_DOMAIN);
  const clientId = env.AUTH0_CLIENT_ID?.trim();
  if (sessionMode === "auth0" && domain && clientId) {
    const out = new URL(`https://${domain}/v2/logout`);
    out.searchParams.set("client_id", clientId);
    out.searchParams.set("returnTo", `${url.origin}/login`);
    logoutUrl = out.toString();
  }

  return jsonResponse(
    200,
    { ok: true, ...(logoutUrl ? { logoutUrl } : {}) },
    undefined,
    clearCookies,
  );
}

export async function handleBffRequest(
  request: Request,
  env: BffEnv,
  origin: URL | null,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (url.pathname === "/bff/session" && method === "GET") {
    return handleGetSession(request, url, env, origin);
  }
  if (url.pathname === "/bff/login/key" && method === "POST") {
    const limited = checkEdgeAuthRateLimit(request, "bff_login_key", 15);
    if (limited) return limited;
    return handleLoginWithKey(request, url, env, origin);
  }
  if (url.pathname === "/bff/login/google" && method === "GET") {
    const limited = checkEdgeAuthRateLimit(request, "bff_oauth", 30);
    if (limited) return limited;
    return handleLoginGoogle(request, url, env);
  }
  if (url.pathname === "/bff/login/auth0" && method === "GET") {
    const limited = checkEdgeAuthRateLimit(request, "bff_oauth", 30);
    if (limited) return limited;
    return handleLoginAuth0(request, url, env);
  }
  if (url.pathname === "/bff/callback" && method === "GET") {
    const limited = checkEdgeAuthRateLimit(request, "bff_oauth", 30);
    if (limited) return limited;
    return handleOAuthCallback(request, url, env);
  }
  if (url.pathname === "/bff/logout" && method === "POST") {
    return handleLogout(request, url, env);
  }

  return jsonResponse(404, { detail: "Not found" });
}

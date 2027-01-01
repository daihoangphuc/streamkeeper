/**
 * Edge BFF (Backend-for-Frontend) helpers for Cloudflare Workers.
 *
 * Encrypts API keys and Google OAuth 2.0 tokens into AES-256-GCM HttpOnly cookies
 * (`__Host-sk_session` on HTTPS, `sk_session` on local HTTP) so credentials
 * never touch browser JavaScript or localStorage.
 *
 * Uses Web Crypto / Fetch / URL standard APIs only (runs both on Cloudflare
 * Workers and under Node 22 for automated regression tests).
 */

export interface EdgeStateKvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface BffEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  ORIGIN_URL?: string;
  BFF_COOKIE_SECRET?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  CF_WEB_ANALYTICS_TOKEN?: string;
  BILLING_MODE?: string;
  /** Optional Cloudflare Workers KV binding for durable Edge session revocation & banlists. */
  SK_EDGE_STATE?: EdgeStateKvLike;
  /** Shared HMAC secret (= VPS SECRET_KEY) for signing `X-SK-Session-Meta` to origin. */
  MEDIA_SIGNING_SECRET?: string;
}

export interface BffPublicAdsSnapshot {
  enabled: boolean;
  hasCookieProviders: boolean;
  requiresConsent: boolean;
  frameOrigin?: string;
  aads?: { bannerId?: string; rectId?: string };
  adsterra?: {
    hasBanner?: boolean;
    hasMobile?: boolean;
    hasRect?: boolean;
    hasNative?: boolean;
  };
  sponsor?: { url: string; title: string; desc: string; cta: string; badge?: string };
  renewGateSeconds: number;
  exportGateSeconds: number;
  player?: {
    mode: "overlay" | "vast" | "hybrid";
    hasVastPreroll: boolean;
    hasVastMidroll: boolean;
    skipSeconds: number;
    cooldownMinutes: number;
    midrollMinutes: number;
  };
}

export type BffSessionMode = "api_key" | "google";

export type BffSessionPayload = {
  mode: BffSessionMode;
  token: string;
  idToken?: string;
  refreshToken?: string;
  email?: string;
  exp: number;
  /** Immutable Unix-seconds timestamp of the original login (preserved across silent refreshes). */
  createdAt?: number;
};

type PkceCookiePayload = {
  provider?: "google";
  state: string;
  nonce?: string;
  codeVerifier: string;
  redirect: string;
  exp: number;
};

const COOKIE_CHUNK_SIZE = 3400;
const API_KEY_SESSION_TTL_SEC = 30 * 86400;
// Absolute BFF session lifetime from the original login (createdAt), across
// silent refreshes: after 90 days the user must re-authenticate.
const SESSION_ABSOLUTE_TTL_SEC = 90 * 86400;
const PKCE_COOKIE_TTL_SEC = 300;
const BFF_COOKIE_NAME_RE = /^(?:__Host-)?sk_(?:session|pkce)(?:\.\d+)?$/;

const derivedKeyCache = new Map<string, Promise<CryptoKey>>();
const EDGE_AUTH_RATE_WINDOW_MS = 60_000;
const EDGE_AUTH_RATE_MAX_KEYS = 2048;
const edgeAuthRateStore = new Map<string, number[]>();
const REVOCATION_CACHE_TTL_MS = 120_000;
const REVOCATION_CACHE_MAX = 512;
const edgeRevocationCache = new Map<string, { blocked: boolean; expiresAt: number }>();

export function resetBffRateLimits(): void {
  edgeAuthRateStore.clear();
  edgeRevocationCache.clear();
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signSessionMetaHeader(createdAt: number, secret: string): Promise<string> {
  const ts = Math.max(1, Math.floor(createdAt));
  const sig = await hmacSha256Hex(secret, `sk-sess-meta:${ts}`);
  return `${ts}.${sig}`;
}

async function isKvKeyPresentCached(kv: EdgeStateKvLike, key: string): Promise<boolean | null> {
  const now = Date.now();
  const cached = edgeRevocationCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.blocked;
  }
  let blocked: boolean;
  try {
    blocked = (await kv.get(key)) !== null;
  } catch {
    // Fail closed: a KV error is "unknown", never cached as "not banned".
    return null;
  }
  if (edgeRevocationCache.size >= REVOCATION_CACHE_MAX && !edgeRevocationCache.has(key)) {
    const oldest = edgeRevocationCache.keys().next().value;
    if (oldest !== undefined) edgeRevocationCache.delete(oldest);
  }
  edgeRevocationCache.set(key, { blocked, expiresAt: now + REVOCATION_CACHE_TTL_MS });
  return blocked;
}

async function checkEdgeSessionBlocked(
  env: BffEnv,
  rawCookie: string,
  email?: string,
): Promise<"revoked" | "banned" | "unavailable" | null> {
  const kv = env.SK_EDGE_STATE;
  if (!kv) return null;
  const normalizedEmail = email?.trim().toLowerCase();
  if (!normalizedEmail) {
    const sessKey = `revoked:sess:${await sha256Hex(rawCookie)}`;
    const present = await isKvKeyPresentCached(kv, sessKey);
    if (present === null) return "unavailable";
    return present ? "revoked" : null;
  }
  // Parallelize both Edge KV checks on isolate cache miss (cuts 2 RTT -> 1 RTT).
  const [sessHash, emailHash] = await Promise.all([
    sha256Hex(rawCookie),
    sha256Hex(normalizedEmail),
  ]);
  const [isRevoked, isBanned] = await Promise.all([
    isKvKeyPresentCached(kv, `revoked:sess:${sessHash}`),
    isKvKeyPresentCached(kv, `ban:email:${emailHash}`),
  ]);
  if (isRevoked) return "revoked";
  if (isBanned) return "banned";
  if (isRevoked === null || isBanned === null) return "unavailable";
  return null;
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
  // Minimum 32 bytes of secret material (UTF-8), not 32 characters.
  // Deploy note: rotate/set BFF_COOKIE_SECRET to >=32 bytes before deploying;
  // a shorter legacy secret disables the BFF instead of sealing weakly.
  if (!env.BFF_COOKIE_SECRET) return false;
  return new TextEncoder().encode(env.BFF_COOKIE_SECRET.trim()).length >= 32;
}

const SAFE_OAUTH_ERROR_RE = /^[A-Za-z0-9_-]{1,64}$/;
// Reject ASCII control chars (\x00-\x1f, \x7f) and backslashes in redirect paths.
// eslint-disable-next-line no-control-regex
const UNSAFE_REDIRECT_CHARS_RE = /[\x00-\x1f\x7f\\]/;

async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBuffer, y: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(da, db);
  }
  const ab = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i]! ^ bb[i]!;
  }
  return diff === 0;
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  return typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(ms)
    : undefined;
}

function stripTrailingChar(value: string, charCode: number): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === charCode) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function isGoogleBffConfigured(
  env: Pick<BffEnv, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">,
): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID?.trim() && env.GOOGLE_CLIENT_SECRET?.trim());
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
      redirect: "manual",
      signal: timeoutSignal(10_000),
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
  "Cross-Origin-Resource-Policy": "same-origin",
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

type JwtClaims = {
  email?: string;
  email_verified?: boolean;
  iss?: string;
  aud?: string | string[];
  nonce?: string;
  iat?: number;
  exp?: number;
};

const PROACTIVE_GOOGLE_REFRESH_WINDOW_SEC = 300;

function decodeJwtClaims(jwt?: string): JwtClaims | null {
  if (!jwt) return null;
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const json = new TextDecoder().decode(fromBase64Url(parts[1]));
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      email:
        typeof parsed.email === "string" && parsed.email.trim() ? parsed.email.trim() : undefined,
      email_verified:
        typeof parsed.email_verified === "boolean" ? parsed.email_verified : undefined,
      iss: typeof parsed.iss === "string" ? parsed.iss : undefined,
      aud:
        typeof parsed.aud === "string" || Array.isArray(parsed.aud)
          ? (parsed.aud as string | string[])
          : undefined,
      nonce: typeof parsed.nonce === "string" ? parsed.nonce : undefined,
      iat: typeof parsed.iat === "number" && Number.isFinite(parsed.iat) ? parsed.iat : undefined,
      exp: typeof parsed.exp === "number" && Number.isFinite(parsed.exp) ? parsed.exp : undefined,
    };
  } catch {
    return null;
  }
}

function resolveGoogleSessionExp(now: number, expiresIn: number, idToken?: string): number {
  const fallbackExp = now + expiresIn;
  const jwtExp = decodeJwtClaims(idToken)?.exp;
  if (typeof jwtExp === "number" && Number.isFinite(jwtExp) && jwtExp > now) {
    return Math.min(fallbackExp, Math.floor(jwtExp));
  }
  return fallbackExp;
}

function resolveSessionCreatedAt(session: BffSessionPayload): number {
  if (
    typeof session.createdAt === "number" &&
    Number.isFinite(session.createdAt) &&
    session.createdAt > 0
  ) {
    return Math.floor(session.createdAt);
  }
  const tokenIat = decodeJwtClaims(session.idToken ?? session.token)?.iat;
  if (typeof tokenIat === "number" && Number.isFinite(tokenIat) && tokenIat > 0) {
    return Math.floor(tokenIat);
  }
  return Math.max(1, Math.floor(session.exp - 3600));
}

function decodeJwtEmail(jwt?: string): string | undefined {
  return decodeJwtClaims(jwt)?.email;
}

export function sanitizeRedirectPath(raw: string | null): string {
  if (!raw) return "/";
  if (UNSAFE_REDIRECT_CHARS_RE.test(raw)) return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    UNSAFE_REDIRECT_CHARS_RE.test(trimmed) ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return "/";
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
  blockedReason?: "revoked" | "banned" | "unavailable";
  transientRefreshError?: boolean;
  rawCookie?: string;
};

async function readAndRefreshSession(
  request: Request,
  url: URL,
  env: BffEnv,
  opts?: { forceRefresh?: boolean },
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

  const blockedReason = await checkEdgeSessionBlocked(env, rawCookie, parsed.email);
  if (blockedReason === "unavailable") {
    // Banlist/revocation store unreachable: fail closed with 503 upstream,
    // but keep the cookie so a transient KV outage is not a forced logout.
    return { session: null, blockedReason, setCookies: [], rawCookie };
  }
  if (blockedReason) {
    return {
      session: null,
      blockedReason,
      setCookies: buildChunkedSetCookies(baseName, "", {
        maxAge: 0,
        isHttps,
        existingCookies: cookies,
      }),
    };
  }

  const now = nowSec();
  // Absolute lifetime: no silent refresh past createdAt + 90 days.
  const createdAt = resolveSessionCreatedAt(parsed);
  if (createdAt > now + 300 || now >= createdAt + SESSION_ABSOLUTE_TTL_SEC) {
    return {
      session: null,
      setCookies: buildChunkedSetCookies(baseName, "", {
        maxAge: 0,
        isHttps,
        existingCookies: cookies,
      }),
    };
  }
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
    return { session: parsed, setCookies: [], rawCookie };
  }

  // Respect the true `exp` claim embedded in the Google ID token (if earlier than
  // our stored wall-clock expiry) and refresh proactively 5 minutes before expiry.
  const embeddedJwtExp = decodeJwtClaims(parsed.idToken ?? parsed.token)?.exp;
  const effectiveExp =
    typeof embeddedJwtExp === "number" && Number.isFinite(embeddedJwtExp)
      ? Math.min(parsed.exp, Math.floor(embeddedJwtExp))
      : parsed.exp;

  if (!opts?.forceRefresh && effectiveExp > now + PROACTIVE_GOOGLE_REFRESH_WINDOW_SEC) {
    return { session: parsed, setCookies: [], rawCookie };
  }

  let refreshOutcome: "none" | "definitive_reject" | "transient_error" = "none";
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
        redirect: "manual",
        signal: timeoutSignal(10_000),
      });
      if (tokenRes.ok) {
        const tokenData = (await tokenRes.json()) as {
          id_token?: string;
          refresh_token?: string;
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
            refreshToken: tokenData.refresh_token || parsed.refreshToken,
            email: decodeJwtEmail(tokenData.id_token) ?? parsed.email,
            exp: resolveGoogleSessionExp(now, expiresIn, tokenData.id_token),
            createdAt: resolveSessionCreatedAt(parsed),
          };
          const sealed = await sealJson(nextSession, secret);
          const setCookies = buildChunkedSetCookies(baseName, sealed, {
            maxAge: Math.max(
              0,
              Math.min(API_KEY_SESSION_TTL_SEC, createdAt + SESSION_ABSOLUTE_TTL_SEC - now),
            ),
            isHttps,
            existingCookies: cookies,
          });
          return { session: nextSession, setCookies, rawCookie };
        }
        refreshOutcome = "transient_error";
      } else if (tokenRes.status === 400 || tokenRes.status === 401) {
        // Definitive OAuth rejection (e.g. invalid_grant / revoked refresh token).
        refreshOutcome = "definitive_reject";
      } else {
        refreshOutcome = "transient_error";
      }
    } catch {
      refreshOutcome = "transient_error";
    }
  }

  if (effectiveExp <= now || opts?.forceRefresh) {
    if (refreshOutcome === "transient_error") {
      // Preserve the encrypted refresh_token cookie on transient Google 5xx/timeouts
      // so a momentary hiccup never permanently logs the user out.
      return {
        session: null,
        setCookies: [],
        transientRefreshError: true,
        rawCookie,
      };
    }
    return {
      session: null,
      setCookies: buildChunkedSetCookies(baseName, "", {
        maxAge: 0,
        isHttps,
        existingCookies: cookies,
      }),
    };
  }
  return { session: parsed, setCookies: [], rawCookie };
}

export type BffProxyAuthResult = {
  errorResponse?: Response;
  headers: Headers;
  setCookies: string[];
  hadBffSession?: boolean;
  rawSessionCookie?: string;
  sessionExp?: number;
  googleRefreshToken?: string;
  sessionEmail?: string;
};

/**
 * Persist an edge ban entry after the origin confirms suspension, so later
 * requests are rejected at the edge without an origin round-trip. Short TTL:
 * the backend suspension flag stays authoritative and unsuspending takes
 * effect at the edge within the TTL.
 */
export async function recordEdgeBan(env: BffEnv, email?: string): Promise<void> {
  const normalized = email?.trim().toLowerCase();
  if (!normalized || !env.SK_EDGE_STATE) return;
  const key = `ban:email:${await sha256Hex(normalized)}`;
  try {
    await env.SK_EDGE_STATE.put(key, "1", { expirationTtl: 900 });
    edgeRevocationCache.set(key, {
      blocked: true,
      expiresAt: Date.now() + REVOCATION_CACHE_TTL_MS,
    });
  } catch {
    /* best-effort edge ban write */
  }
}

export async function prepareBffApiProxy(
  request: Request,
  url: URL,
  env: BffEnv,
  opts?: { forceRefresh?: boolean },
): Promise<BffProxyAuthResult> {
  const headers = new Headers(request.headers);
  // Strip internal relay and session-meta headers so external clients can never spoof trusted Edge auth.
  headers.delete("x-sk-queue-relay");
  headers.delete("x-sk-queue-relay-secret");
  headers.delete("x-sk-queue-trace-id");
  headers.delete("x-sk-session-meta");
  const cleanedCookies = stripBffCookiesFromHeader(request.headers.get("cookie"));
  if (cleanedCookies) headers.set("cookie", cleanedCookies);
  else headers.delete("cookie");

  // Keep explicit Bearer intact for Edge Nodes (/api/v1/nodes/*) or fallback clients.
  if (headers.has("authorization")) {
    // A browser request that also carries a BFF session cookie must not
    // bypass the edge banlist/revocation check by adding a Bearer header.
    // Pure-Bearer API clients remain enforced by the backend suspension
    // check; node routes keep their per-node token auth.
    const cookieHeader = request.headers.get("cookie") || "";
    if (
      !url.pathname.startsWith("/api/v1/nodes/") &&
      /(?:^|;\s*)(?:__Host-)?sk_session(?:\.\d+)?=/.test(cookieHeader) &&
      isBffConfigured(env)
    ) {
      const probe = await readAndRefreshSession(request, url, env, opts);
      if (probe.blockedReason === "banned") {
        return {
          errorResponse: jsonResponse(
            403,
            { detail: "Account suspended" },
            undefined,
            probe.setCookies,
          ),
          headers,
          setCookies: probe.setCookies,
        };
      }
      if (probe.blockedReason === "revoked") {
        return {
          errorResponse: jsonResponse(
            401,
            { detail: "Session revoked" },
            { "X-SK-Clear-Session": "1" },
            probe.setCookies,
          ),
          headers,
          setCookies: probe.setCookies,
        };
      }
      if (probe.blockedReason === "unavailable") {
        return {
          errorResponse: jsonResponse(
            503,
            { detail: "Session check temporarily unavailable. Please retry." },
            { "Retry-After": "2" },
          ),
          headers,
          setCookies: [],
        };
      }
    }
    return { headers, setCookies: [] };
  }

  if (
    !isBffConfigured(env) ||
    url.pathname.startsWith("/media/") ||
    url.pathname.startsWith("/api/v1/billing/webhook/")
  ) {
    return { headers, setCookies: [] };
  }

  const { session, setCookies, blockedReason, transientRefreshError, rawCookie } =
    await readAndRefreshSession(request, url, env, opts);
  if (blockedReason === "unavailable") {
    return {
      errorResponse: jsonResponse(
        503,
        { detail: "Session check temporarily unavailable. Please retry." },
        { "Retry-After": "2" },
      ),
      headers,
      setCookies: [],
    };
  }
  if (blockedReason === "banned") {
    return {
      errorResponse: jsonResponse(403, { detail: "Account suspended" }, undefined, setCookies),
      headers,
      setCookies,
    };
  }
  if (blockedReason === "revoked") {
    return {
      errorResponse: jsonResponse(
        401,
        { detail: "Session revoked" },
        { "X-SK-Clear-Session": "1" },
        setCookies,
      ),
      headers,
      setCookies,
    };
  }
  if (transientRefreshError) {
    return {
      errorResponse: jsonResponse(
        503,
        { detail: "Session refresh temporarily unavailable. Please retry." },
        { "Retry-After": "2" },
      ),
      headers,
      setCookies: [],
    };
  }
  if (session) {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const csrfError = verifyCsrf(request, url);
      if (csrfError) {
        return { errorResponse: csrfError, headers, setCookies: [] };
      }
    }
    headers.set("Authorization", `Bearer ${session.token}`);
    const signingSecret = env.MEDIA_SIGNING_SECRET?.trim();
    if (signingSecret) {
      const createdAt = resolveSessionCreatedAt(session);
      headers.set("X-SK-Session-Meta", await signSessionMetaHeader(createdAt, signingSecret));
    }
    return {
      headers,
      setCookies,
      hadBffSession: true,
      rawSessionCookie: rawCookie,
      sessionExp: session.exp,
      googleRefreshToken: session.mode === "google" ? session.refreshToken : undefined,
      sessionEmail: session.email,
    };
  }

  return { headers, setCookies };
}

function buildClearAuthCookies(isHttps: boolean, existingCookies: Map<string, string>): string[] {
  return [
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
}

async function revokeEdgeSessionState(
  env: BffEnv,
  rawSessionCookie?: string,
  sessionExp?: number,
  googleRefreshToken?: string,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<void> {
  if (rawSessionCookie && env.SK_EDGE_STATE) {
    const sessKey = `revoked:sess:${await sha256Hex(rawSessionCookie)}`;
    const remainingSec = sessionExp ? Math.floor(sessionExp - nowSec()) : 3600;
    const ttl = Math.min(API_KEY_SESSION_TTL_SEC, Math.max(60, remainingSec || 3600));
    try {
      await env.SK_EDGE_STATE.put(sessKey, "1", { expirationTtl: ttl });
      edgeRevocationCache.set(sessKey, {
        blocked: true,
        expiresAt: Date.now() + REVOCATION_CACHE_TTL_MS,
      });
    } catch {
      /* best-effort Edge revocation */
    }
  }

  if (googleRefreshToken) {
    const revokeTask = fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: googleRefreshToken }).toString(),
      redirect: "manual",
      signal: timeoutSignal(10_000),
    }).catch(() => {
      /* best-effort upstream token revocation */
    });
    if (ctx?.waitUntil) {
      ctx.waitUntil(revokeTask);
    } else {
      await revokeTask;
    }
  }
}

export async function clearBffSessionOnUpstreamReject(
  request: Request,
  url: URL,
  env: BffEnv,
  proxyAuth: BffProxyAuthResult,
  ctx?: { waitUntil(promise: Promise<unknown>): void },
): Promise<string[]> {
  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  await revokeEdgeSessionState(
    env,
    proxyAuth.rawSessionCookie,
    proxyAuth.sessionExp,
    proxyAuth.googleRefreshToken,
    ctx,
  );
  return buildClearAuthCookies(isHttps, existingCookies);
}

function getBillingMode(
  env: Pick<BffEnv, "BILLING_MODE">,
): "hidden" | "beta" | "enabled" | undefined {
  const raw = env.BILLING_MODE?.trim().toLowerCase();
  if (raw === "hidden" || raw === "beta" || raw === "enabled") {
    return raw;
  }
  return undefined;
}

async function handleGetSession(
  request: Request,
  url: URL,
  env: BffEnv,
  origin: URL | null,
  adsConfig?: BffPublicAdsSnapshot | null,
) {
  const webAnalyticsToken = getWebAnalyticsToken(env);
  const billingMode = getBillingMode(env);
  const adsField = adsConfig ? { ads: adsConfig } : {};
  if (!isBffConfigured(env) || !origin) {
    return jsonResponse(200, {
      enabled: false,
      authenticated: false,
      googleEnabled: false,
      ...(billingMode ? { billingMode } : {}),
      ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
      ...adsField,
    });
  }

  const turnstileSiteKey = getTurnstileSiteKey(env);
  const { session, setCookies, transientRefreshError, blockedReason } = await readAndRefreshSession(
    request,
    url,
    env,
  );
  if (blockedReason === "unavailable") {
    return jsonResponse(
      503,
      { detail: "Session check temporarily unavailable. Please retry." },
      { "Retry-After": "2" },
    );
  }
  if (transientRefreshError) {
    return jsonResponse(
      503,
      { detail: "Session refresh temporarily unavailable. Please retry." },
      { "Retry-After": "2" },
    );
  }
  return jsonResponse(
    200,
    {
      enabled: true,
      authenticated: Boolean(session),
      googleEnabled: isGoogleBffConfigured(env),
      ...(billingMode ? { billingMode } : {}),
      ...(turnstileSiteKey ? { turnstileSiteKey } : {}),
      ...(webAnalyticsToken ? { webAnalyticsToken } : {}),
      ...adsField,
      ...(session ? { mode: session.mode, email: session.email } : {}),
    },
    undefined,
    setCookies,
  );
}

async function handleLoginWithKey(
  request: Request,
  url: URL,
  env: BffEnv,
  origin: URL | null,
  originGeoBypassToken?: string | null,
) {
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
  if (cfIp) {
    upstreamHeaders["CF-Connecting-IP"] = cfIp;
    upstreamHeaders["X-Real-IP"] = cfIp;
    upstreamHeaders["X-Forwarded-For"] = cfIp;
  }
  if (originGeoBypassToken) {
    upstreamHeaders["X-SK-Geo-Bypass"] = originGeoBypassToken;
  }
  // Origin geo middleware fails closed without a country assertion; forward
  // the edge-resolved country (request.cf first) like the main proxy does.
  const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  const country =
    typeof cfCountry === "string" && /^[A-Za-z]{2}$/.test(cfCountry.trim())
      ? cfCountry.trim().toUpperCase()
      : request.headers.get("cf-ipcountry")?.trim().toUpperCase();
  if (country && /^[A-Z]{2}$/.test(country)) {
    upstreamHeaders["CF-IPCountry"] = country;
  }

  let upstream: Response;
  try {
    upstream = await fetch(new URL("/api/v1/users/me", origin), {
      method: "GET",
      headers: upstreamHeaders,
      redirect: "manual",
      signal: timeoutSignal(10_000),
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
  const issuedAt = nowSec();
  const sealed = await sealJson(
    {
      mode: "api_key",
      token: apiKey,
      email,
      exp: issuedAt + API_KEY_SESSION_TTL_SEC,
      createdAt: issuedAt,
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
  const nonce = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = await sha256Base64Url(codeVerifier);

  const isHttps = url.protocol === "https:";
  const existingCookies = parseCookies(request.headers.get("cookie"));
  const sealedPkce = await sealJson(
    {
      provider: "google",
      state,
      nonce,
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
  authUrl.searchParams.set("nonce", nonce);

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
  if (
    !code ||
    !state ||
    !pkce ||
    pkce.provider !== "google" ||
    !(await timingSafeEqualStr(pkce.state, state)) ||
    pkce.exp <= nowSec()
  ) {
    return redirectResponse(`${url.origin}/login?error=invalid_state`, clearPkceCookies);
  }

  if (!isGoogleBffConfigured(env)) {
    return redirectResponse(`${url.origin}/login?error=google_not_configured`, clearPkceCookies);
  }

  const clientId = env.GOOGLE_CLIENT_ID!.trim();
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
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
      redirect: "manual",
      signal: timeoutSignal(10_000),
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
  const claims = decodeJwtClaims(tokenData.id_token);
  const validIss =
    claims?.iss === "https://accounts.google.com" || claims?.iss === "accounts.google.com";
  const validAud =
    typeof claims?.aud === "string"
      ? claims.aud === clientId
      : Array.isArray(claims?.aud) && claims.aud.includes(clientId);
  const validNonce =
    !pkce.nonce ||
    (typeof claims?.nonce === "string" && (await timingSafeEqualStr(pkce.nonce, claims.nonce)));
  if (!claims || !validIss || !validAud || !validNonce || claims.email_verified !== true) {
    return redirectResponse(`${url.origin}/login?error=invalid_id_token`, clearPkceCookies);
  }
  const expiresIn =
    typeof tokenData.expires_in === "number" && tokenData.expires_in > 0
      ? tokenData.expires_in
      : 3600;
  const issuedAt = nowSec();
  const session: BffSessionPayload = {
    mode: "google",
    token: tokenData.id_token,
    idToken: tokenData.id_token,
    refreshToken: tokenData.refresh_token,
    email: claims.email,
    exp: resolveGoogleSessionExp(issuedAt, expiresIn, tokenData.id_token),
    createdAt: issuedAt,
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
  let rawSessionCookie: string | undefined;
  let sessionExp: number | undefined;
  let googleRefreshToken: string | undefined;
  if (isBffConfigured(env)) {
    const rawSession = readChunkedCookie(existingCookies, sessionCookieName(isHttps));
    if (rawSession) {
      const parsed = await unsealJson<BffSessionPayload>(rawSession, env.BFF_COOKIE_SECRET!.trim());
      if (parsed) {
        rawSessionCookie = rawSession;
        sessionExp = parsed.exp;
        if (parsed.mode === "google" && parsed.refreshToken) {
          googleRefreshToken = parsed.refreshToken;
        }
      }
    }
  }

  await revokeEdgeSessionState(env, rawSessionCookie, sessionExp, googleRefreshToken);
  const clearCookies = buildClearAuthCookies(isHttps, existingCookies);
  // Preserve operator geo-bypass cookie (__Host-sk_geo_bypass) across logout:
  // `clearCookies` already explicitly expires all session/PKCE cookie chunks,
  // whereas `Clear-Site-Data: "cookies"` would wipe every cookie on the origin.
  const hasGeoBypass = existingCookies.has(isHttps ? "__Host-sk_geo_bypass" : "sk_geo_bypass");
  const clearSiteData = hasGeoBypass ? '"storage", "cache"' : '"cookies", "storage", "cache"';

  return jsonResponse(200, { ok: true }, { "Clear-Site-Data": clearSiteData }, clearCookies);
}

export async function handleBffRequest(
  request: Request,
  env: BffEnv,
  origin: URL | null,
  originGeoBypassToken?: string | null,
  adsConfig?: BffPublicAdsSnapshot | null,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();

  if (url.pathname === "/bff/session" && method === "GET") {
    return handleGetSession(request, url, env, origin, adsConfig);
  }
  if (url.pathname === "/bff/login/key" && method === "POST") {
    const limited = checkEdgeAuthRateLimit(request, "bff_login_key", 15);
    if (limited) return limited;
    return handleLoginWithKey(request, url, env, origin, originGeoBypassToken);
  }
  if (url.pathname === "/bff/login/google" && method === "GET") {
    const limited = checkEdgeAuthRateLimit(request, "bff_oauth", 30);
    if (limited) return limited;
    return handleLoginGoogle(request, url, env);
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

/**
 * Edge Geo-Blocking & Owner Bypass for Cloudflare Workers.
 *
 * Enforces territorial access restrictions (default: BLOCKED_COUNTRIES="VN")
 * at the Cloudflare Edge before SPA HTML, /bff/* auth, /api/*, or /media/*
 * are served. Returns HTTP 451 Unavailable For Legal Reasons to blocked visitors.
 *
 * Operator/owner access from a blocked region remains available via:
 *   1) Non-blocked VPN / IP outside BLOCKED_COUNTRIES, OR
 *   2) GEO_BYPASS_IPS (comma-separated allowed client IPs), OR
 *   3) GEO_BYPASS_SECRET (>=32 chars): POST the secret to `/bff/geo-unlock`
 *      (JSON/form field `key`, never a GET query string) to receive a 7-day
 *      HMAC-SHA256 signed, client-IP-bound HttpOnly cookie.
 *
 * Uses Web Crypto / Fetch / URL standard APIs only (runs on Cloudflare Workers
 * and under Node 22 for automated unit tests).
 */

export interface GeoEnv {
  /** Comma-separated ISO 3166-1 alpha-2 country codes to block (e.g. "VN"). Blank disables. */
  BLOCKED_COUNTRIES?: string;
  /** Optional comma-separated IP addresses allowed to bypass geo-blocking. */
  GEO_BYPASS_IPS?: string;
  /** Optional secret (>=32 chars) enabling POST `/bff/geo-unlock` bypass cookie. */
  GEO_BYPASS_SECRET?: string;
  /**
   * When set, geo-unlock also requires a valid Turnstile token. Deliberately
   * separate from the login TURNSTILE_SECRET_KEY: there is no unlock UI to
   * mint a token, so reusing the login secret would dead-lock geo-unlock
   * whenever login Turnstile is enabled.
   */
  GEO_TURNSTILE_SECRET_KEY?: string;
  /** Shared HMAC secret (= VPS SECRET_KEY) for signing `X-SK-Geo-Bypass` to origin. */
  MEDIA_SIGNING_SECRET?: string;
}

export type GeoCheckResult =
  | { blocked: false; bypassed: boolean; country: string | null; response?: never }
  | { blocked: true; bypassed: false; country: string | null; response: Response };

const ISO_COUNTRY_RE = /^[A-Z]{2}$/;
const GEO_BYPASS_COOKIE_TTL_SEC = 7 * 86400;
const GEO_UNLOCK_RATE_WINDOW_MS = 60_000;
const GEO_UNLOCK_RATE_MAX = 5;
const geoUnlockAttempts = new Map<string, number[]>();

export function resetGeoUnlockRateLimits(): void {
  geoUnlockAttempts.clear();
}

function geoUnlockRateLimited(request: Request): boolean {
  const ip = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  const now = Date.now();
  const recent = (geoUnlockAttempts.get(ip) ?? []).filter(
    (ts) => now - ts < GEO_UNLOCK_RATE_WINDOW_MS,
  );
  recent.push(now);
  if (geoUnlockAttempts.size >= 2048 && !geoUnlockAttempts.has(ip)) {
    const oldest = geoUnlockAttempts.keys().next().value;
    if (oldest !== undefined) geoUnlockAttempts.delete(oldest);
  }
  geoUnlockAttempts.set(ip, recent);
  return recent.length > GEO_UNLOCK_RATE_MAX;
}
const AD_FRAME_BYPASS_TOKEN_TTL_SEC = 3600;
const GEO_UNLOCK_PATH = "/bff/geo-unlock";
const GEO_LOCK_PATH = "/bff/geo-lock";
const ALWAYS_ALLOWED_PATHS = new Set(["/healthz", "/readyz"]);

function hexEncode(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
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
  return hexEncode(sig);
}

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

export function parseBlockedCountries(raw?: string): Set<string> {
  const set = new Set<string>();
  if (!raw) return set;
  for (const part of raw.split(",")) {
    const code = part.trim().toUpperCase();
    if (ISO_COUNTRY_RE.test(code)) {
      set.add(code);
    }
  }
  return set;
}

export function extractRequestCountry(request: Request): string | null {
  const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  if (typeof cfCountry === "string") {
    const code = cfCountry.trim().toUpperCase();
    if (ISO_COUNTRY_RE.test(code)) return code;
  }
  const hdr = request.headers.get("cf-ipcountry");
  if (hdr) {
    const code = hdr.trim().toUpperCase();
    if (ISO_COUNTRY_RE.test(code)) return code;
  }
  return null;
}

function geoBypassCookieName(isHttps: boolean): string {
  return isHttps ? "__Host-sk_geo_bypass" : "sk_geo_bypass";
}

function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    if (k === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return null;
}

function buildBypassSetCookie(isHttps: boolean, value: string, maxAge: number): string {
  const parts = [
    `${geoBypassCookieName(isHttps)}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

async function geoClientIpHash(request: Request): Promise<string> {
  const ip = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  return hexEncode(digest).slice(0, 32);
}

async function signBypassCookieValue(
  secret: string,
  expSec: number,
  ipHash: string,
): Promise<string> {
  const sig = await hmacSha256Hex(secret, `sk-geo-cookie:${expSec}:${ipHash}`);
  return `${expSec}.${ipHash}.${sig}`;
}

async function verifyBypassCookieValue(
  secret: string,
  raw: string | null,
  request: Request,
): Promise<boolean> {
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 3) return false;
  const [expStr, ipHash, sig] = parts as [string, string, string];
  if (!/^\d{9,12}$/.test(expStr) || !/^[a-f0-9]{32}$/i.test(ipHash)) return false;
  if (!/^[a-f0-9]{64}$/i.test(sig)) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  if (!(await timingSafeEqualStr(ipHash.toLowerCase(), await geoClientIpHash(request)))) {
    return false;
  }
  const expected = await hmacSha256Hex(secret, `sk-geo-cookie:${exp}:${ipHash.toLowerCase()}`);
  return timingSafeEqualStr(sig.toLowerCase(), expected.toLowerCase());
}

function isBypassIp(request: Request, rawIps?: string): boolean {
  if (!rawIps) return false;
  const clientIp = request.headers.get("cf-connecting-ip")?.trim();
  if (!clientIp) return false;
  for (const part of rawIps.split(",")) {
    if (part.trim() === clientIp) return true;
  }
  return false;
}

/**
 * Resolve the HMAC secret used for geo-bypass tokens (prefers GEO_BYPASS_SECRET,
 * falling back to MEDIA_SIGNING_SECRET for IP-bypassed operators).
 */
export function resolveGeoBypassSecret(env: GeoEnv): string | null {
  const geoSecret = env.GEO_BYPASS_SECRET?.trim() ?? "";
  if (geoSecret.length >= 32) return geoSecret;
  const mediaSecret = env.MEDIA_SIGNING_SECRET?.trim() ?? "";
  if (mediaSecret.length >= 16) return mediaSecret;
  return null;
}

/**
 * Mint a short-lived (1h) HMAC token scoped strictly to cross-origin `/bff/ad-frame`
 * requests on `ADS_FRAME_ORIGIN`. Because `__Host-sk_geo_bypass` is a host-only cookie
 * bound to the main SPA origin, browsers cannot send it to the isolated SafeFrame
 * subdomain; this token allows geo-bypassed operators to load SafeFrame ads cleanly
 * without relaxing geo-blocking on any other route or for unauthenticated visitors.
 */
export async function signAdFrameBypassToken(secret: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + AD_FRAME_BYPASS_TOKEN_TTL_SEC;
  const sig = await hmacSha256Hex(secret, `sk-geo-adframe:${exp}`);
  return `${exp}.${sig}`;
}

export async function verifyAdFrameBypassToken(
  secret: string,
  raw: string | null,
): Promise<boolean> {
  if (!raw) return false;
  const dot = raw.indexOf(".");
  if (dot <= 0) return false;
  const expStr = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^\d{9,12}$/.test(expStr) || !/^[a-f0-9]{64}$/i.test(sig)) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacSha256Hex(secret, `sk-geo-adframe:${exp}`);
  return timingSafeEqualStr(sig.toLowerCase(), expected.toLowerCase());
}

/**
 * Create a short-lived HMAC token proving the Cloudflare Worker authorized a
 * geo-bypassed operator request. Verified by FastAPI's `GeoBlockMiddleware`.
 */
export async function signOriginGeoBypassToken(secret: string): Promise<string> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = await hmacSha256Hex(secret, `geo-bypass:${ts}`);
  return `${ts}.${sig}`;
}

function prefersJson(request: Request, url: URL): boolean {
  if (
    url.pathname === "/api" ||
    url.pathname.startsWith("/api/") ||
    url.pathname === "/bff" ||
    url.pathname.startsWith("/bff/") ||
    url.pathname === "/media" ||
    url.pathname.startsWith("/media/")
  ) {
    return true;
  }
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}

function buildGeoBlockedHtml(): string {
  return `<!doctype html>
<html lang="en" dir="ltr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Service Unavailable in Your Region — StreamKeeper</title>
  <style>
    :root { color-scheme: dark light; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: #06080d; color: #eef1f6;
    }
    main {
      max-width: 480px; width: 100%; border: 1px solid rgba(148,163,184,0.22);
      border-radius: 14px; padding: 32px 28px; background: #0d121d;
      box-shadow: 0 20px 50px rgba(0,0,0,0.4);
    }
    .code {
      display: inline-block; font-size: 12px; font-weight: 600; letter-spacing: 0.08em;
      text-transform: uppercase; color: #f59e0b; margin-bottom: 12px;
    }
    h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.3; }
    p { margin: 0 0 12px; font-size: 14px; line-height: 1.65; color: #94a3b8; }
    p:last-child { margin-bottom: 0; }
  </style>
</head>
<body>
  <main role="main">
    <div class="code">HTTP 451 · Service Unavailable</div>
    <h1>Service Not Available in Your Region</h1>
    <p>StreamKeeper is currently not available in your country or region.</p>
    <p>Access, account registration, and API usage are not supported from your current location in accordance with our Terms of Service.</p>
  </main>
</body>
</html>`;
}

export function buildGeoBlockedResponse(request: Request, url: URL, country: string): Response {
  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-StreamKeeper-Geo-Block": country,
  };
  if (prefersJson(request, url)) {
    return new Response(
      JSON.stringify({
        detail: "StreamKeeper is currently not available in your country or region.",
        code: "region_blocked",
        country,
      }),
      {
        status: 451,
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json; charset=utf-8",
        },
      },
    );
  }
  return new Response(buildGeoBlockedHtml(), {
    status: 451,
    headers: {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

async function handleGeoUnlock(
  request: Request,
  url: URL,
  env: GeoEnv,
  country: string | null,
): Promise<Response> {
  const secret = env.GEO_BYPASS_SECRET?.trim() ?? "";
  const blockedCode = country ?? "VN";
  // POST only: the secret must never travel in a GET query string (logs,
  // history, referers). Rate-limited per client IP before any comparison.
  if (request.method !== "POST" || secret.length < 32) {
    return buildGeoBlockedResponse(request, url, blockedCode);
  }
  if (geoUnlockRateLimited(request)) {
    return new Response(JSON.stringify({ detail: "Too many unlock attempts." }), {
      status: 429,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Retry-After": "60",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  let provided = "";
  let turnstileToken = "";
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  try {
    if (ct.includes("application/json")) {
      const body = (await request.json()) as {
        key?: unknown;
        turnstileToken?: unknown;
        "cf-turnstile-response"?: unknown;
      };
      if (typeof body?.key === "string") provided = body.key.trim();
      const tt = body?.turnstileToken ?? body?.["cf-turnstile-response"];
      if (typeof tt === "string") turnstileToken = tt.trim();
    } else {
      const form = new URLSearchParams(await request.text());
      provided = form.get("key")?.trim() ?? "";
      turnstileToken =
        form.get("turnstileToken")?.trim() ||
        form.get("cf-turnstile-response")?.trim() ||
        "";
    }
  } catch {
    provided = "";
  }

  const turnstileSecret = env.GEO_TURNSTILE_SECRET_KEY?.trim() ?? "";
  if (turnstileSecret) {
    let turnstileOk = false;
    try {
      const verifyRes = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            secret: turnstileSecret,
            response: turnstileToken,
            remoteip: request.headers.get("cf-connecting-ip")?.trim() || "",
          }).toString(),
        },
      );
      const verifyBody = (await verifyRes.json()) as { success?: unknown };
      turnstileOk = verifyRes.ok && verifyBody?.success === true;
    } catch {
      turnstileOk = false;
    }
    if (!turnstileOk) {
      return buildGeoBlockedResponse(request, url, blockedCode);
    }
  }

  if (!provided || !(await timingSafeEqualStr(provided, secret))) {
    return buildGeoBlockedResponse(request, url, blockedCode);
  }

  const isHttps = url.protocol === "https:";
  const exp = Math.floor(Date.now() / 1000) + GEO_BYPASS_COOKIE_TTL_SEC;
  const cookieVal = await signBypassCookieValue(secret, exp, await geoClientIpHash(request));
  const setCookie = buildBypassSetCookie(isHttps, cookieVal, GEO_BYPASS_COOKIE_TTL_SEC);

  return new Response(JSON.stringify({ ok: true, expires_at: exp }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Set-Cookie": setCookie,
    },
  });
}

function handleGeoLock(url: URL): Response {
  const isHttps = url.protocol === "https:";
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Set-Cookie": buildBypassSetCookie(isHttps, "", 0),
    },
  });
}

/**
 * Evaluate territorial geo-blocking for an incoming Worker request.
 */
export async function checkEdgeGeoAccess(
  request: Request,
  url: URL,
  env: GeoEnv,
): Promise<GeoCheckResult> {
  const country = extractRequestCountry(request);

  if (url.pathname === GEO_UNLOCK_PATH) {
    return {
      blocked: true,
      bypassed: false,
      country,
      response: await handleGeoUnlock(request, url, env, country),
    };
  }
  if (url.pathname === GEO_LOCK_PATH && request.method === "POST") {
    return {
      blocked: true,
      bypassed: false,
      country,
      response: handleGeoLock(url),
    };
  }

  if (ALWAYS_ALLOWED_PATHS.has(url.pathname)) {
    return { blocked: false, bypassed: false, country };
  }

  const blockedCountries = parseBlockedCountries(env.BLOCKED_COUNTRIES);
  if (blockedCountries.size === 0 || !country || !blockedCountries.has(country)) {
    return { blocked: false, bypassed: false, country };
  }

  if (isBypassIp(request, env.GEO_BYPASS_IPS)) {
    return { blocked: false, bypassed: true, country };
  }

  const bypassSecret = env.GEO_BYPASS_SECRET?.trim() ?? "";
  if (bypassSecret.length >= 32) {
    const cookieVal = readCookie(
      request.headers.get("cookie"),
      geoBypassCookieName(url.protocol === "https:"),
    );
    if (await verifyBypassCookieValue(bypassSecret, cookieVal, request)) {
      return { blocked: false, bypassed: true, country };
    }
  }

  return {
    blocked: true,
    bypassed: false,
    country,
    response: buildGeoBlockedResponse(request, url, country),
  };
}

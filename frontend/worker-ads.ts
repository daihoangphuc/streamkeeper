/**
 * Edge advertising config, dynamic `/ads.txt`, and isolated sandboxed `/bff/ad-frame`
 * renderer for Cloudflare Workers.
 *
 * Security design:
 * - Main SPA keeps its strict SHA-256 script CSP with ZERO third-party ad scripts.
 * - Cookie-based ad networks (Adsterra banners) render exclusively inside `/bff/ad-frame`,
 *   embedded by the SPA via `<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox">`
 *   (deliberately omitting `allow-same-origin` and `allow-top-navigation`).
 * - Ad zone keys & hostnames are read strictly from server-side Worker env vars, never query params,
 *   preventing reflected script injection through `/bff/ad-frame`.
 * - Cookie-free contextual networks (A-ADS) and first-party sponsor cards work without ad cookies
 *   for privacy-first EU/EEA visitors.
 */

export interface AdsEnv {
  ADS_ENABLED?: string;
  /** A-ADS numeric unit ID for responsive/728x90 horizontal banner slots (cookie-free). */
  ADS_AADS_BANNER_ID?: string;
  /** A-ADS numeric unit ID for 300x250 dialog/rectangle slots (cookie-free). */
  ADS_AADS_RECT_ID?: string;
  /** Adsterra invoke script hostname (defaults to www.highperformanceformat.com). */
  ADS_ADSTERRA_HOST?: string;
  /** Adsterra 728x90 leaderboard zone key (desktop horizontal slots). */
  ADS_ADSTERRA_BANNER_KEY?: string;
  /** Adsterra 320x50 mobile banner zone key (mobile horizontal slots). */
  ADS_ADSTERRA_MOBILE_KEY?: string;
  /** Adsterra 300x250 medium rectangle zone key (support/renewal dialog slots). */
  ADS_ADSTERRA_RECT_KEY?: string;
  /** Optional first-party sponsor/affiliate fallback card (zero cookies, zero 3P scripts). */
  ADS_SPONSOR_URL?: string;
  ADS_SPONSOR_TITLE?: string;
  ADS_SPONSOR_DESC?: string;
  ADS_SPONSOR_CTA?: string;
  ADS_SPONSOR_BADGE?: string;
  /** Countdown seconds (0-15) in Free Renewal dialog when an active ad unit is configured. */
  ADS_RENEW_GATE_SECONDS?: string;
  /** Countdown seconds (0-15) in MP4 Export support dialog when an active ad unit is configured. */
  ADS_EXPORT_GATE_SECONDS?: string;
  /** Optional raw `/ads.txt` contents configured directly via Cloudflare Dashboard vars. */
  ADS_TXT?: string;
}

export interface PublicAdSponsorConfig {
  url: string;
  title: string;
  desc: string;
  cta: string;
  badge?: string;
}

export interface PublicAdsConfig {
  enabled: boolean;
  hasCookieProviders: boolean;
  aads?: {
    bannerId?: string;
    rectId?: string;
  };
  adsterra?: {
    hasBanner?: boolean;
    hasMobile?: boolean;
    hasRect?: boolean;
  };
  sponsor?: PublicAdSponsorConfig;
  renewGateSeconds: number;
  exportGateSeconds: number;
}

export type AdFrameFormat = "banner" | "mobile" | "rect";

const AADS_ID_RE = /^\d{4,12}$/;
const ADSTERRA_KEY_RE = /^[a-z0-9_-]{8,96}$/i;
const SAFE_PATH_SEGMENT_RE = /^[a-z0-9._-]{1,96}$/i;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const DEFAULT_ADSTERRA_HOST = "www.highperformanceformat.com";

const ADSTERRA_DIMENSIONS: Record<AdFrameFormat, { width: number; height: number }> = {
  banner: { width: 728, height: 90 },
  mobile: { width: 320, height: 50 },
  rect: { width: 300, height: 250 },
};

function parseOptionalBool(raw: string | undefined): boolean | null {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return null;
  if (norm === "true" || norm === "1" || norm === "yes" || norm === "on") return true;
  if (norm === "false" || norm === "0" || norm === "no" || norm === "off") return false;
  return null;
}

function clampGateSeconds(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(15, Math.round(parsed)));
}

function sanitizeAadsId(raw: string | undefined): string | undefined {
  const val = raw?.trim();
  return val && AADS_ID_RE.test(val) ? val : undefined;
}

function isSafePublicHostname(host: string): boolean {
  const val = host.trim().toLowerCase();
  if (!val || !SAFE_HOSTNAME_RE.test(val)) return false;
  if (
    val === "localhost" ||
    val.endsWith(".localhost") ||
    val.endsWith(".local") ||
    val.endsWith(".internal") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(val)
  ) {
    return false;
  }
  return true;
}

export function sanitizeAdsterraHost(raw: string | undefined): string {
  const val = raw?.trim().toLowerCase();
  if (!val || !isSafePublicHostname(val)) return DEFAULT_ADSTERRA_HOST;
  return val;
}

function parseAdsterraHostSpec(raw: string | undefined): {
  host: string;
  pathPrefix: string | null;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { host: DEFAULT_ADSTERRA_HOST, pathPrefix: null };
  }
  // Reject query/hash/whitespace/backslashes explicitly.
  if (/[?#\s\\]/.test(trimmed)) {
    return { host: DEFAULT_ADSTERRA_HOST, pathPrefix: null };
  }
  const withoutScheme = trimmed
    .replace(/^https:\/\//i, "")
    .replace(/^\/\//, "")
    .replace(/\/+$/, "");
  const [rawHost, ...rawSegs] = withoutScheme.split("/");
  if (!rawHost || !isSafePublicHostname(rawHost)) {
    return { host: DEFAULT_ADSTERRA_HOST, pathPrefix: null };
  }
  const host = rawHost.toLowerCase();
  if (rawSegs.length === 0) {
    return { host, pathPrefix: null };
  }
  const cleanSegs: string[] = [];
  for (const seg of rawSegs) {
    if (!seg || seg === "." || seg === ".." || !SAFE_PATH_SEGMENT_RE.test(seg)) {
      return { host: DEFAULT_ADSTERRA_HOST, pathPrefix: null };
    }
    cleanSegs.push(seg);
  }
  return { host, pathPrefix: `/${cleanSegs.join("/")}` };
}

export interface ResolvedAdsterraUnit {
  key: string;
  host: string;
  invokeUrl: string;
}

/**
 * Resolve an Adsterra banner zone from either:
 * 1) Full HTTPS `<script src="...">` URL (e.g. `https://bicea.org/22/<key>` or
 *    `https://www.highperformanceformat.com/<key>/invoke.js`), OR
 * 2) Bare zone key paired with `ADS_ADSTERRA_HOST` (e.g. `bicea.org/22` ->
 *    `https://bicea.org/22/<key>`, or bare `www.highperformanceformat.com` ->
 *    `https://www.highperformanceformat.com/<key>/invoke.js`).
 */
export function resolveAdsterraUnit(
  rawValue: string | undefined,
  rawHostSpec?: string,
): ResolvedAdsterraUnit | undefined {
  const val = rawValue?.trim();
  if (!val) return undefined;

  if (/^(?:https:\/\/|\/\/)/i.test(val)) {
    const normalizedUrl = val.startsWith("//") ? `https:${val}` : val;
    let parsed: URL;
    try {
      parsed = new URL(normalizedUrl);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== "https:" || parsed.search || parsed.hash || parsed.username) {
      return undefined;
    }
    if (!isSafePublicHostname(parsed.hostname)) {
      return undefined;
    }
    const segs = parsed.pathname.split("/").filter(Boolean);
    if (segs.length === 0) return undefined;
    for (const seg of segs) {
      if (seg === "." || seg === ".." || !SAFE_PATH_SEGMENT_RE.test(seg)) {
        return undefined;
      }
    }
    const last = segs[segs.length - 1]!;
    const rawKey = last.toLowerCase() === "invoke.js" ? segs[segs.length - 2] : last;
    if (!rawKey || !ADSTERRA_KEY_RE.test(rawKey)) {
      return undefined;
    }
    const host = parsed.hostname.toLowerCase();
    return {
      key: rawKey,
      host,
      invokeUrl: `https://${host}/${segs.join("/")}`,
    };
  }

  if (!ADSTERRA_KEY_RE.test(val)) {
    return undefined;
  }

  const { host, pathPrefix } = parseAdsterraHostSpec(rawHostSpec);
  const invokeUrl = pathPrefix
    ? `https://${host}${pathPrefix}/${val}`
    : `https://${host}/${val}/invoke.js`;
  return { key: val, host, invokeUrl };
}

function sanitizeSponsor(env: AdsEnv): PublicAdSponsorConfig | undefined {
  const rawUrl = env.ADS_SPONSOR_URL?.trim();
  const title = env.ADS_SPONSOR_TITLE?.trim().slice(0, 80);
  if (!rawUrl || !title) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const desc = (env.ADS_SPONSOR_DESC?.trim() || "").slice(0, 160);
  const cta = (env.ADS_SPONSOR_CTA?.trim() || "Learn more").slice(0, 32);
  const badge = env.ADS_SPONSOR_BADGE?.trim().slice(0, 24) || undefined;
  return {
    url: parsed.toString(),
    title,
    desc,
    cta,
    ...(badge ? { badge } : {}),
  };
}

/**
 * Resolve sanitized public advertising metadata exposed via `/bff/session`.
 * Returns `null` when ads are disabled or no ad provider/sponsor is configured
 * so unconfigured deployments keep zero runtime overhead and identical session payloads.
 */
export function getPublicAdsConfig(env: AdsEnv): PublicAdsConfig | null {
  const explicitToggle = parseOptionalBool(env.ADS_ENABLED);
  if (explicitToggle === false) {
    return null;
  }

  const aadsBannerId = sanitizeAadsId(env.ADS_AADS_BANNER_ID);
  const aadsRectId = sanitizeAadsId(env.ADS_AADS_RECT_ID);
  const hasAads = Boolean(aadsBannerId || aadsRectId);

  const adsterraBanner = resolveAdsterraUnit(env.ADS_ADSTERRA_BANNER_KEY, env.ADS_ADSTERRA_HOST);
  const adsterraMobile = resolveAdsterraUnit(env.ADS_ADSTERRA_MOBILE_KEY, env.ADS_ADSTERRA_HOST);
  const adsterraRect = resolveAdsterraUnit(env.ADS_ADSTERRA_RECT_KEY, env.ADS_ADSTERRA_HOST);
  const hasAdsterra = Boolean(adsterraBanner || adsterraMobile || adsterraRect);

  const sponsor = sanitizeSponsor(env);

  if (!hasAads && !hasAdsterra && !sponsor) {
    return null;
  }

  const hasGateUnit = Boolean(aadsRectId || adsterraRect || aadsBannerId || sponsor);
  const defaultGate = hasGateUnit ? 5 : 0;

  return {
    enabled: true,
    hasCookieProviders: hasAdsterra,
    ...(hasAads
      ? {
          aads: {
            ...(aadsBannerId ? { bannerId: aadsBannerId } : {}),
            ...(aadsRectId ? { rectId: aadsRectId } : {}),
          },
        }
      : {}),
    ...(hasAdsterra
      ? {
          adsterra: {
            ...(adsterraBanner ? { hasBanner: true } : {}),
            ...(adsterraMobile ? { hasMobile: true } : {}),
            ...(adsterraRect ? { hasRect: true } : {}),
          },
        }
      : {}),
    ...(sponsor ? { sponsor } : {}),
    renewGateSeconds: clampGateSeconds(env.ADS_RENEW_GATE_SECONDS, defaultGate),
    exportGateSeconds: clampGateSeconds(env.ADS_EXPORT_GATE_SECONDS, defaultGate),
  };
}

function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function resolveAdsterraZoneUnit(
  env: AdsEnv,
  format: AdFrameFormat,
): ResolvedAdsterraUnit | undefined {
  if (format === "banner") {
    return resolveAdsterraUnit(env.ADS_ADSTERRA_BANNER_KEY, env.ADS_ADSTERRA_HOST);
  }
  if (format === "mobile") {
    return resolveAdsterraUnit(env.ADS_ADSTERRA_MOBILE_KEY, env.ADS_ADSTERRA_HOST);
  }
  return resolveAdsterraUnit(env.ADS_ADSTERRA_RECT_KEY, env.ADS_ADSTERRA_HOST);
}

/**
 * Render an isolated, nonce-protected HTML document for third-party banner scripts
 * (currently Adsterra) intended exclusively for embedding in a sandboxed same-origin
 * iframe WITHOUT `allow-same-origin` or `allow-top-navigation`.
 */
export function handleAdFrameRequest(request: Request, url: URL, env: AdsEnv): Response {
  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    // Origin-only referrer proves approved domain ownership (https://streamkeeper.dpdns.org/)
    // to ad networks without ever leaking private paths or query parameters.
    "Referrer-Policy": "origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=(), payment=()",
    "X-Robots-Tag": "noindex, nofollow",
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...baseHeaders, Allow: "GET, HEAD", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (parseOptionalBool(env.ADS_ENABLED) === false) {
    return new Response("", { status: 204, headers: baseHeaders });
  }

  const provider = (url.searchParams.get("provider") ?? "").trim().toLowerCase();
  const rawFormat = (url.searchParams.get("format") ?? "").trim().toLowerCase();
  const format: AdFrameFormat | null =
    rawFormat === "banner" || rawFormat === "mobile" || rawFormat === "rect" ? rawFormat : null;

  if (provider !== "adsterra" || !format) {
    return new Response("Not Found", {
      status: 404,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const unit = resolveAdsterraZoneUnit(env, format);
  if (!unit) {
    return new Response("", { status: 204, headers: baseHeaders });
  }

  const { key: zoneKey, host, invokeUrl } = unit;
  const { width, height } = ADSTERRA_DIMENSIONS[format];
  const nonce = generateCspNonce();

  // Ad-frame runs inside an opaque-origin sandbox (no allow-same-origin, no allow-top-navigation)
  // with zero user session/cookies. Avoid `'strict-dynamic'` here so ad loaders that inject
  // parser-inserted creatives via `document.write` render reliably while still enforcing
  // HTTPS-only origins, `frame-ancestors 'self'`, `base-uri 'none'`, and `object-src 'none'`.
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' 'unsafe-inline' https://${host} https:`,
    "style-src 'unsafe-inline' https:",
    "img-src https: data: blob:",
    "font-src https: data:",
    "media-src https: blob:",
    "frame-src https:",
    "connect-src https:",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
  ].join("; ");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="origin">
<style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;display:flex;align-items:center;justify-content:center;}</style>
</head>
<body>
<script nonce="${nonce}">window.atOptions=${JSON.stringify({ key: zoneKey, format: "iframe", height, width, params: {} })};</script>
<script nonce="${nonce}" data-cfasync="false" src="${invokeUrl}"></script>
</body>
</html>`;

  return new Response(request.method === "HEAD" ? null : html, {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
    },
  });
}

/**
 * Serve `/ads.txt` directly from Cloudflare Worker env (`ADS_TXT`) when configured.
 * Returns `null` when unset so the caller can fall back to static assets.
 */
export function handleAdsTxtRequest(request: Request, env: AdsEnv): Response | null {
  const raw = env.ADS_TXT?.trim();
  if (!raw) return null;

  const normalized = raw.replace(/\\n/g, "\n").trimEnd() + "\n";
  return new Response(request.method === "HEAD" ? null : normalized, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    },
  });
}

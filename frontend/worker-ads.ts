/**
 * Edge advertising config, dynamic `/ads.txt`, geo-aware GDPR consent signaling,
 * and isolated `/bff/ad-frame` renderer (supporting optional cross-origin IAB
 * SafeFrame isolation via `ADS_FRAME_ORIGIN`) for Cloudflare Workers.
 *
 * Security design:
 * - Main SPA keeps its strict SHA-256 script CSP with ZERO third-party ad scripts.
 * - Cookie-based ad networks (Adsterra banners & native banners) render exclusively
 *   inside `/bff/ad-frame`.
 * - When `ADS_FRAME_ORIGIN` (e.g. `https://ads.streamkeeper.loc.cc`) is configured:
 *   - Requests arriving on `ADS_FRAME_ORIGIN` are locked down to `/bff/ad-frame` ONLY
 *     (all SPA/API/session endpoints return 404).
 *   - Main SPA HTML dynamically appends ONLY that single origin to `frame-src`.
 *   - `<AdSlot>` verifies strict cross-origin separation before granting
 *     `allow-same-origin` inside its sandbox (IAB SafeFrame model), keeping
 *     `__Host-sk_session` cookies, localStorage, and parent DOM 100% isolated
 *     while allowing ad networks real origin/cookies/viewability telemetry.
 * - Ad zone keys & script URLs are read strictly from server-side Worker env vars,
 *   never query params, preventing reflected script injection through `/bff/ad-frame`.
 */

export interface AdsEnv {
  ADS_ENABLED?: string;
  /** Optional dedicated cross-origin SafeFrame host (e.g. https://ads.streamkeeper.loc.cc). */
  ADS_FRAME_ORIGIN?: string;
  /** Optional comma-separated parent origin allowlist for SafeFrame `frame-ancestors`. */
  ADS_PARENT_ORIGIN?: string;
  /** Optional override forcing GDPR opt-in consent globally ("true") instead of EEA/UK/CH only. */
  ADS_FORCE_CONSENT?: string;
  /** A-ADS numeric unit ID for responsive/728x90 horizontal banner slots (cookie-free). */
  ADS_AADS_BANNER_ID?: string;
  /** A-ADS numeric unit ID for 300x250 dialog/rectangle slots (cookie-free). */
  ADS_AADS_RECT_ID?: string;
  /** Adsterra invoke script hostname / path prefix (e.g. `bicea.org/22`). */
  ADS_ADSTERRA_HOST?: string;
  /** Adsterra 728x90 leaderboard zone key or full HTTPS script URL (desktop horizontal slots). */
  ADS_ADSTERRA_BANNER_KEY?: string;
  /** Adsterra 320x50 mobile banner zone key or full HTTPS script URL (mobile horizontal slots). */
  ADS_ADSTERRA_MOBILE_KEY?: string;
  /** Adsterra 300x250 medium rectangle zone key or full HTTPS script URL (dialog slots). */
  ADS_ADSTERRA_RECT_KEY?: string;
  /** Optional Adsterra Native Banner full HTTPS `<script src="...">` URL (clean grid widget). */
  ADS_ADSTERRA_NATIVE_URL?: string;
  /** Optional explicit container element ID for Adsterra Native Banner (`container-<hash>`). */
  ADS_ADSTERRA_NATIVE_CONTAINER_ID?: string;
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
  /** In-stream video player ad mode: "hybrid" (default) | "vast" | "overlay" | "off". */
  ADS_PLAYER_MODE?: string;
  /** Server-side HTTPS VAST 2.0-4.2 XML tag URL for pre-roll video ads (never leaked to client). */
  ADS_VAST_PREROLL_URL?: string;
  /** Optional separate HTTPS VAST XML tag URL for mid-roll video ads (falls back to pre-roll URL). */
  ADS_VAST_MIDROLL_URL?: string;
  /** Seconds before Skip Ad unlocks (3-15, default 5). */
  ADS_PLAYER_SKIP_SECONDS?: string;
  /** Minimum minutes between pre-roll breaks across video switches (0-120, default 15). */
  ADS_PLAYER_COOLDOWN_MINUTES?: string;
  /** Actual watched minutes between mid-roll breaks on >=20m videos (0=off, 5-60, default 0). */
  ADS_PLAYER_MIDROLL_MINUTES?: string;
  /** Optional raw `/ads.txt` contents configured directly via Cloudflare Dashboard vars. */
  ADS_TXT?: string;
}

export type PlayerAdMode = "off" | "overlay" | "vast" | "hybrid";

export interface PublicPlayerAdsConfig {
  mode: Exclude<PlayerAdMode, "off">;
  hasVastPreroll: boolean;
  hasVastMidroll: boolean;
  skipSeconds: number;
  cooldownMinutes: number;
  midrollMinutes: number;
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
  /** True for EEA/UK/CH (or unknown geo) where GDPR opt-in is required before ad cookies. */
  requiresConsent: boolean;
  /** Optional verified cross-origin SafeFrame origin (e.g. `https://ads.streamkeeper.loc.cc`). */
  frameOrigin?: string;
  /** Optional short-lived HMAC token authorizing geo-bypassed SafeFrame `/bff/ad-frame` loads. */
  frameBypassToken?: string;
  aads?: {
    bannerId?: string;
    rectId?: string;
  };
  adsterra?: {
    hasBanner?: boolean;
    hasMobile?: boolean;
    hasRect?: boolean;
    hasNative?: boolean;
  };
  sponsor?: PublicAdSponsorConfig;
  renewGateSeconds: number;
  exportGateSeconds: number;
  player?: PublicPlayerAdsConfig;
}

export type AdFrameFormat = "banner" | "mobile" | "rect" | "native";
export type AdFrameTheme = "dark" | "light";

const AADS_ID_RE = /^\d{4,12}$/;
const ADSTERRA_KEY_RE = /^[a-z0-9_-]{8,96}$/i;
const SAFE_PATH_SEGMENT_RE = /^[a-z0-9._-]{1,96}$/i;
const SAFE_CONTAINER_ID_RE = /^[a-z][a-z0-9_-]{2,96}$/i;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const DEFAULT_ADSTERRA_HOST = "www.highperformanceformat.com";

/**
 * 27 EU member states + 3 EEA states (IS, LI, NO) + UK (GB) + Switzerland (CH).
 * Visitors in these territories receive explicit GDPR/ePrivacy opt-in before cookie-based ads.
 */
export const GDPR_CONSENT_COUNTRIES = new Set([
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
  "IS",
  "LI",
  "NO",
  "GB",
  "CH",
]);

const ADSTERRA_DIMENSIONS: Record<
  Exclude<AdFrameFormat, "native">,
  { width: number; height: number }
> = {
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

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function isSafePublicHostname(host: string): boolean {
  const val = host.trim().toLowerCase();
  if (!val || !SAFE_HOSTNAME_RE.test(val)) return false;
  if (
    val === "localhost" ||
    val.endsWith(".localhost") ||
    val.endsWith(".local") ||
    val.endsWith(".internal") ||
    val.includes(":") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(val)
  ) {
    return false;
  }
  return true;
}

/**
 * Validate a public HTTPS URL (path + query allowed; no credentials, fragments,
 * localhost, private IPs, or non-HTTPS schemes). Used for VAST tags & media URLs.
 */
export function sanitizePublicHttpsUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s\\]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return undefined;
  }
  if (!isSafePublicHostname(parsed.hostname)) {
    return undefined;
  }
  parsed.hash = "";
  return parsed.toString();
}

export function resolvePlayerAdsConfig(env: AdsEnv): PublicPlayerAdsConfig | undefined {
  if (parseOptionalBool(env.ADS_ENABLED) === false) {
    return undefined;
  }
  const rawMode = (env.ADS_PLAYER_MODE ?? "").trim().toLowerCase();
  if (rawMode === "off" || rawMode === "false" || rawMode === "0" || rawMode === "none") {
    return undefined;
  }

  const hasVastPreroll = Boolean(sanitizePublicHttpsUrl(env.ADS_VAST_PREROLL_URL));
  const hasVastMidroll = Boolean(
    sanitizePublicHttpsUrl(env.ADS_VAST_MIDROLL_URL) || hasVastPreroll,
  );
  const hasVast = hasVastPreroll || Boolean(sanitizePublicHttpsUrl(env.ADS_VAST_MIDROLL_URL));

  const hasOverlayUnit = Boolean(
    sanitizeAadsId(env.ADS_AADS_RECT_ID) ||
    sanitizeAadsId(env.ADS_AADS_BANNER_ID) ||
    resolveAdsterraUnit(env.ADS_ADSTERRA_RECT_KEY, env.ADS_ADSTERRA_HOST) ||
    sanitizeSponsor(env),
  );

  let mode: Exclude<PlayerAdMode, "off">;
  if (rawMode === "vast") {
    if (!hasVast) return undefined;
    mode = "vast";
  } else if (rawMode === "overlay") {
    if (!hasOverlayUnit) return undefined;
    mode = "overlay";
  } else {
    if (!hasVast && !hasOverlayUnit) return undefined;
    mode = hasVast ? "hybrid" : "overlay";
  }

  const rawMidroll = clampInt(env.ADS_PLAYER_MIDROLL_MINUTES, 0, 0, 60);
  return {
    mode,
    hasVastPreroll,
    hasVastMidroll,
    skipSeconds: clampInt(env.ADS_PLAYER_SKIP_SECONDS, 5, 3, 15),
    cooldownMinutes: clampInt(env.ADS_PLAYER_COOLDOWN_MINUTES, 15, 0, 120),
    midrollMinutes: rawMidroll > 0 && rawMidroll < 5 ? 5 : rawMidroll,
  };
}

/**
 * Append `https:` to `media-src` ONLY when server-side VAST video ads are active
 * so third-party MP4/WebM ad creatives play cleanly without weakening static `_headers`
 * for deployments that do not use VAST.
 */
export function appendVastMediaSrcToCsp(cspHeader: string): string {
  if (!cspHeader) return cspHeader;
  return cspHeader.replace(/\bmedia-src\s+([^;]+)/i, (match, sources: string) => {
    const tokens = sources.trim().split(/\s+/);
    if (tokens.includes("https:")) {
      return match;
    }
    return `media-src ${sources.trim()} https:`;
  });
}

/**
 * Validate an HTTPS public origin (no path, query, hash, credentials, or private/IP host).
 * Accepts bare hostnames (`ads.streamkeeper.loc.cc`) or `https://` origins.
 */
export function sanitizePublicOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /[\s\\?#]/.test(trimmed)) return undefined;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    return undefined;
  }
  if (!isSafePublicHostname(parsed.hostname)) {
    return undefined;
  }
  return parsed.origin.toLowerCase();
}

export function sanitizeAdsterraHost(raw: string | undefined): string {
  const val = raw?.trim().toLowerCase();
  if (!val || !isSafePublicHostname(val)) return DEFAULT_ADSTERRA_HOST;
  return val;
}

/**
 * Determine whether GDPR opt-in consent is required for the visitor's Cloudflare country.
 * Fail-safe: unknown/missing country defaults to `true` (opt-in required).
 */
export function requiresAdConsentForCountry(
  country: string | null | undefined,
  forceConsent?: string,
): boolean {
  if (parseOptionalBool(forceConsent) === true) {
    return true;
  }
  const code = country?.trim().toUpperCase();
  if (!code || !/^[A-Z]{2}$/.test(code)) {
    return true;
  }
  return GDPR_CONSENT_COUNTRIES.has(code);
}

/**
 * Resolve explicit or inferred parent origins allowed to embed the cross-origin SafeFrame.
 * If `ADS_PARENT_ORIGIN` is unset and `safeFrameOrigin` uses a dedicated `ads.` / `adframe.` /
 * `safeframe.` subdomain (e.g. `https://ads.streamkeeper.loc.cc`), automatically derives
 * `https://streamkeeper.loc.cc`.
 */
export function resolveSafeFrameAllowedParents(safeFrameOrigin: string, env: AdsEnv): string[] {
  const out = new Set<string>();
  const rawParents = env.ADS_PARENT_ORIGIN?.trim();
  if (rawParents) {
    for (const part of rawParents.split(",")) {
      const origin = sanitizePublicOrigin(part);
      if (origin && origin !== safeFrameOrigin) {
        out.add(origin);
      }
    }
  }
  if (out.size === 0) {
    try {
      const host = new URL(safeFrameOrigin).hostname.toLowerCase();
      for (const prefix of ["ads.", "adframe.", "safeframe."]) {
        if (host.startsWith(prefix)) {
          const parentHost = host.slice(prefix.length);
          if (isSafePublicHostname(parentHost)) {
            out.add(`https://${parentHost}`);
          }
          break;
        }
      }
    } catch {
      /* ignore invalid URL */
    }
  }
  return Array.from(out);
}

/**
 * Append a single verified SafeFrame origin to an HTML response's `frame-src` CSP directive
 * without weakening static `_headers` or introducing wildcards.
 */
export function appendSafeFrameSrcToCsp(cspHeader: string, safeFrameOrigin: string): string {
  const normalized = sanitizePublicOrigin(safeFrameOrigin);
  if (!normalized || !cspHeader) return cspHeader;
  return cspHeader.replace(/\bframe-src\s+([^;]+)/i, (match, sources: string) => {
    const tokens = sources.trim().split(/\s+/);
    if (tokens.includes(normalized)) {
      return match;
    }
    return `frame-src ${sources.trim()} ${normalized}`;
  });
}

function parseAdsterraHostSpec(raw: string | undefined): {
  host: string;
  pathPrefix: string | null;
} {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return { host: DEFAULT_ADSTERRA_HOST, pathPrefix: null };
  }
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

export interface ResolvedAdsterraNativeUnit {
  host: string;
  invokeUrl: string;
  containerId: string;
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

/**
 * Resolve an Adsterra Native Banner snippet:
 * `<script async="async" data-cfasync="false" src="https://<host>/<hash>/invoke.js"></script>`
 * paired with `<div id="container-<hash>"></div>`.
 */
export function resolveAdsterraNativeUnit(
  rawUrl: string | undefined,
  rawContainerId?: string,
): ResolvedAdsterraNativeUnit | undefined {
  const val = rawUrl?.trim();
  if (!val || !/^(?:https:\/\/|\/\/)/i.test(val)) return undefined;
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
  const inferredHash = last.toLowerCase() === "invoke.js" ? segs[segs.length - 2] : last;
  const explicitId = rawContainerId?.trim();
  let containerId: string | undefined;
  if (explicitId) {
    if (!SAFE_CONTAINER_ID_RE.test(explicitId)) return undefined;
    containerId = explicitId;
  } else if (inferredHash && ADSTERRA_KEY_RE.test(inferredHash)) {
    containerId = `container-${inferredHash}`;
  }
  if (!containerId) return undefined;

  const host = parsed.hostname.toLowerCase();
  return {
    host,
    invokeUrl: `https://${host}/${segs.join("/")}`,
    containerId,
  };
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
export function getPublicAdsConfig(
  env: AdsEnv,
  requestCountry?: string | null,
): PublicAdsConfig | null {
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
  const adsterraNative = resolveAdsterraNativeUnit(
    env.ADS_ADSTERRA_NATIVE_URL,
    env.ADS_ADSTERRA_NATIVE_CONTAINER_ID,
  );
  const hasAdsterra = Boolean(adsterraBanner || adsterraMobile || adsterraRect || adsterraNative);

  const sponsor = sanitizeSponsor(env);
  const player = resolvePlayerAdsConfig(env);
  const hasVast = Boolean(player && (player.hasVastPreroll || player.hasVastMidroll));

  if (!hasAads && !hasAdsterra && !sponsor && !hasVast) {
    return null;
  }

  const frameOrigin = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN);
  const hasGateUnit = Boolean(aadsRectId || adsterraRect || aadsBannerId || sponsor);
  const defaultGate = hasGateUnit ? 5 : 0;

  return {
    enabled: true,
    hasCookieProviders: hasAdsterra || hasVast,
    requiresConsent: requiresAdConsentForCountry(requestCountry, env.ADS_FORCE_CONSENT),
    ...(frameOrigin ? { frameOrigin } : {}),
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
            ...(adsterraNative ? { hasNative: true } : {}),
          },
        }
      : {}),
    ...(sponsor ? { sponsor } : {}),
    renewGateSeconds: clampGateSeconds(env.ADS_RENEW_GATE_SECONDS, defaultGate),
    exportGateSeconds: clampGateSeconds(env.ADS_EXPORT_GATE_SECONDS, defaultGate),
    ...(player ? { player } : {}),
  };
}

function resolveAdsterraZoneUnit(
  env: AdsEnv,
  format: Exclude<AdFrameFormat, "native">,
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
 * Lock down a dedicated cross-origin SafeFrame host (e.g. `https://ads.streamkeeper.loc.cc`)
 * so ONLY `/bff/ad-frame` is reachable on that origin; every other route returns 404.
 * Returns `null` for requests on the primary application origin.
 */
export function handleSafeFrameHostLockdown(
  request: Request,
  url: URL,
  env: AdsEnv,
): Response | null {
  const safeFrameOrigin = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN);
  if (!safeFrameOrigin || url.origin.toLowerCase() !== safeFrameOrigin) {
    return null;
  }
  if (url.pathname === "/bff/ad-frame") {
    return handleAdFrameRequest(request, url, env);
  }
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

/**
 * Render an isolated HTML document for third-party banner / native banner scripts (Adsterra).
 *
 * Key production guarantees:
 * 1. Matches parent `color-scheme` (`?theme=dark|light`) via `<meta name="color-scheme">` and
 *    `:root { color-scheme }` so Chromium/Firefox/Safari never paint an opaque white canvas
 *    behind the transparent iframe in dark mode.
 * 2. Avoids combining `'nonce-...'` with `'unsafe-inline'` (per W3C CSP Level 2/3, any nonce
 *    disables `'unsafe-inline'` and blocks Adsterra's `document.write('<script>')` creatives).
 * 3. Sends `Referrer-Policy: origin` so ad networks verify domain ownership without leaking paths.
 * 4. In cross-origin SafeFrame mode (`ADS_FRAME_ORIGIN`), omits `X-Frame-Options` and sets
 *    explicit `frame-ancestors 'self' <parent-origin>` + `Cross-Origin-Resource-Policy: cross-origin`.
 */
export function handleAdFrameRequest(request: Request, url: URL, env: AdsEnv): Response {
  const safeFrameOrigin = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN);
  const isCrossOriginHost = Boolean(
    safeFrameOrigin && url.origin.toLowerCase() === safeFrameOrigin,
  );
  const allowedParents = isCrossOriginHost
    ? resolveSafeFrameAllowedParents(safeFrameOrigin!, env)
    : [];
  const allowCrossOriginFraming = isCrossOriginHost && allowedParents.length > 0;

  const baseHeaders: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // Omit X-Frame-Options when cross-origin SafeFrame allowlist is active (CSP frame-ancestors governs).
    ...(allowCrossOriginFraming ? {} : { "X-Frame-Options": "SAMEORIGIN" }),
    // Origin-only referrer proves approved domain ownership to ad networks without leaking paths.
    "Referrer-Policy": "origin",
    "Cross-Origin-Resource-Policy": allowCrossOriginFraming ? "cross-origin" : "same-origin",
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
    rawFormat === "banner" ||
    rawFormat === "mobile" ||
    rawFormat === "rect" ||
    rawFormat === "native"
      ? rawFormat
      : null;

  if (provider !== "adsterra" || !format) {
    return new Response("Not Found", {
      status: 404,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const rawTheme = (url.searchParams.get("theme") ?? "").trim().toLowerCase();
  const theme: AdFrameTheme = rawTheme === "light" ? "light" : "dark";
  const frameAncestors = allowCrossOriginFraming ? `'self' ${allowedParents.join(" ")}` : "'self'";
  const postMessageTargets = allowCrossOriginFraming ? allowedParents : [url.origin.toLowerCase()];
  const notifyHelperScript = `<script>(function(){var p=${JSON.stringify(postMessageTargets)};window.__skAdNotify=function(s){try{if(window.parent===window)return;var t=p[0];if(document.referrer){var r=new URL(document.referrer).origin.toLowerCase();if(p.indexOf(r)!==-1)t=r;}if(t)window.parent.postMessage({type:"sk-ad-status",status:s},t);}catch(e){}};window.__skAdNotify("frame_ready");})();</script>`;

  if (format === "native") {
    const nativeUnit = resolveAdsterraNativeUnit(
      env.ADS_ADSTERRA_NATIVE_URL,
      env.ADS_ADSTERRA_NATIVE_CONTAINER_ID,
    );
    if (!nativeUnit) {
      return new Response("", { status: 204, headers: baseHeaders });
    }
    const { host, invokeUrl, containerId } = nativeUnit;
    const csp = [
      "default-src 'none'",
      `script-src 'unsafe-inline' 'unsafe-eval' https://${host} https:`,
      "style-src 'unsafe-inline' https:",
      "img-src https: data: blob:",
      "font-src https: data:",
      "media-src https: blob:",
      "frame-src https: blob: data: about:",
      "connect-src https:",
      `frame-ancestors ${frameAncestors}`,
      "base-uri 'none'",
      "object-src 'none'",
      "form-action https:",
    ].join("; ");

    const textColor = theme === "light" ? "#0f172a" : "#e2e8f0";
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="${theme}">
<meta name="referrer" content="origin">
<style>:root{color-scheme:${theme};background:transparent;}html,body{margin:0;padding:0;width:100%;min-height:100%;overflow-x:hidden;background:transparent;color:${textColor};font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;}</style>
</head>
<body>
${notifyHelperScript}
<div id="${containerId}" style="width:100%;max-width:100%;"></div>
<script async="async" data-cfasync="false" src="${invokeUrl}" onload="window.__skAdNotify&&window.__skAdNotify('loaded')" onerror="window.__skAdNotify&&window.__skAdNotify('blocked')"></script>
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

  const unit = resolveAdsterraZoneUnit(env, format);
  if (!unit) {
    return new Response("", { status: 204, headers: baseHeaders });
  }

  const { key: zoneKey, host, invokeUrl } = unit;
  const { width, height } = ADSTERRA_DIMENSIONS[format];

  // Isolated ad-frame document has zero user session cookies, zero API access, and sits
  // inside a sandboxed iframe (opaque same-origin OR cross-origin SafeFrame). Deliberately
  // omits `'nonce-...'` and `'strict-dynamic'` because W3C CSP ignores `'unsafe-inline'`
  // whenever a nonce is present, which blocks Adsterra's `document.write('<script>')` tags.
  const csp = [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' https://${host} https:`,
    "style-src 'unsafe-inline' https:",
    "img-src https: data: blob:",
    "font-src https: data:",
    "media-src https: blob:",
    "frame-src https: blob: data: about:",
    "connect-src https:",
    `frame-ancestors ${frameAncestors}`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action https:",
  ].join("; ");

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="${theme}">
<meta name="referrer" content="origin">
<style>:root{color-scheme:${theme};background:transparent;}html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;display:flex;align-items:center;justify-content:center;}</style>
</head>
<body>
${notifyHelperScript}
<script>var atOptions=${JSON.stringify({ key: zoneKey, format: "iframe", height, width, params: {} })};window.atOptions=atOptions;</script>
<script data-cfasync="false" src="${invokeUrl}" onload="window.__skAdNotify&&window.__skAdNotify('loaded')" onerror="window.__skAdNotify&&window.__skAdNotify('blocked')"></script>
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

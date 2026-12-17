import type { AdConsentChoice } from "@/lib/ad-consent";

export interface PublicAdSponsorConfig {
  url: string;
  title: string;
  desc: string;
  cta?: string;
  badge?: string;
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

export interface PublicAdsConfig {
  enabled: boolean;
  hasCookieProviders: boolean;
  /** True for EEA/UK/CH visitors (GDPR opt-in required); false for non-EEA (CCPA opt-out). */
  requiresConsent: boolean;
  /** Optional dedicated cross-origin SafeFrame origin (e.g. `https://ads.streamkeeper.loc.cc`). */
  frameOrigin?: string;
  /** Optional short-lived HMAC token authorizing geo-bypassed cross-origin SafeFrame loads. */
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

export type AdPlacement =
  | "home_mid"
  | "player_below"
  | "player_instream"
  | "recordings_top"
  | "recordings_bottom"
  | "targets_bottom"
  | "discovery_bottom"
  | "action_gate";

export type AdFrameTheme = "light" | "dark";

export type AdRenderPlan =
  | { kind: "none" }
  | {
      kind: "iframe";
      provider: "aads" | "adsterra";
      src: string;
      width: number;
      height: number;
      cookieBased: boolean;
      responsive?: boolean;
      crossOriginSafeFrame?: boolean;
    }
  | {
      kind: "sponsor";
      sponsor: PublicAdSponsorConfig;
      cookieBased: false;
    };

const AADS_ID_RE = /^\d{4,12}$/;
const FRAME_BYPASS_TOKEN_RE = /^\d{9,12}\.[a-f0-9]{64}$/i;
const SAFE_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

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

export function sanitizeFrameOrigin(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\\?#]/.test(trimmed)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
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

/**
 * Strictly verify that an iframe `src` targets the configured cross-origin SafeFrame
 * origin and is NEVER same-origin with the embedding application (prevents sandbox escape
 * when granting `allow-same-origin` alongside `allow-scripts`).
 */
export function isVerifiedCrossOriginSafeFrame(
  src: string,
  configuredFrameOrigin: string | undefined,
  currentAppOrigin: string,
): boolean {
  const expectedOrigin = sanitizeFrameOrigin(configuredFrameOrigin);
  if (!expectedOrigin || !src || !currentAppOrigin) return false;
  try {
    const baseUrl = new URL(currentAppOrigin);
    if (baseUrl.origin === "null") return false;
    const srcUrl = new URL(src, baseUrl);
    if (srcUrl.protocol !== "https:" || srcUrl.origin === "null") {
      return false;
    }
    const OriginCtor = (
      globalThis as unknown as {
        Origin?: { from(input: URL | string): { isSameOrigin(other: unknown): boolean } };
      }
    ).Origin;
    if (OriginCtor && typeof OriginCtor.from === "function") {
      const srcOrig = OriginCtor.from(srcUrl);
      const expectedOrig = OriginCtor.from(expectedOrigin);
      const appOrig = OriginCtor.from(baseUrl);
      return srcOrig.isSameOrigin(expectedOrig) && !srcOrig.isSameOrigin(appOrig);
    }
    return srcUrl.origin === expectedOrigin && srcUrl.origin !== baseUrl.origin;
  } catch {
    return false;
  }
}

/**
 * Validate a `postMessage` status event coming from our `/bff/ad-frame` iframe.
 * Pins `event.source` to the exact iframe window AND validates `event.origin` against
 * the expected SafeFrame origin (or opaque `"null"` only when same-origin sandboxed).
 */
export function isTrustedAdFrameMessage(
  event: Pick<MessageEvent, "origin" | "source">,
  expectedWindow: Window | null | undefined,
  configuredFrameOrigin: string | undefined,
  currentAppOrigin: string,
  useCrossOriginSafeFrame: boolean,
): boolean {
  if (!expectedWindow || event.source !== expectedWindow) {
    return false;
  }
  if (useCrossOriginSafeFrame) {
    const expected = sanitizeFrameOrigin(configuredFrameOrigin);
    if (!expected || !event.origin || event.origin === "null") {
      return false;
    }
    try {
      const OriginCtor = (
        globalThis as unknown as {
          Origin?: { from(input: URL | string): { isSameOrigin(other: unknown): boolean } };
        }
      ).Origin;
      if (OriginCtor && typeof OriginCtor.from === "function") {
        return OriginCtor.from(event.origin).isSameOrigin(OriginCtor.from(expected));
      }
      return new URL(event.origin).origin === expected;
    } catch {
      return false;
    }
  }
  if (event.origin === "null") {
    return true;
  }
  try {
    return new URL(event.origin).origin === new URL(currentAppOrigin).origin;
  } catch {
    return false;
  }
}

function clampGateSeconds(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(15, Math.round(n)));
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function parsePublicPlayerAdsConfig(raw: unknown): PublicPlayerAdsConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (mode !== "overlay" && mode !== "vast" && mode !== "hybrid") {
    return undefined;
  }
  const hasVastPreroll = obj.hasVastPreroll === true;
  const hasVastMidroll = obj.hasVastMidroll === true;
  if (mode === "vast" && !hasVastPreroll && !hasVastMidroll) {
    return undefined;
  }
  const rawMidroll = clampInt(obj.midrollMinutes, 0, 0, 60);
  return {
    mode,
    hasVastPreroll,
    hasVastMidroll,
    skipSeconds: clampInt(obj.skipSeconds, 5, 3, 15),
    cooldownMinutes: clampInt(obj.cooldownMinutes, 15, 0, 120),
    midrollMinutes: rawMidroll > 0 && rawMidroll < 5 ? 5 : rawMidroll,
  };
}

function sanitizeSponsor(raw: unknown): PublicAdSponsorConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const rawUrl = typeof obj.url === "string" ? obj.url.trim() : "";
  const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 80) : "";
  if (!rawUrl || !title) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  const desc = typeof obj.desc === "string" ? obj.desc.trim().slice(0, 160) : "";
  const cta =
    typeof obj.cta === "string" && obj.cta.trim() ? obj.cta.trim().slice(0, 32) : undefined;
  const badge =
    typeof obj.badge === "string" && obj.badge.trim() ? obj.badge.trim().slice(0, 24) : undefined;
  return {
    url: parsed.toString(),
    title,
    desc,
    ...(cta ? { cta } : {}),
    ...(badge ? { badge } : {}),
  };
}

export function parsePublicAdsConfig(raw: unknown): PublicAdsConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.enabled !== true) return undefined;

  const rawAads =
    obj.aads && typeof obj.aads === "object" ? (obj.aads as Record<string, unknown>) : undefined;
  const aadsBannerId =
    typeof rawAads?.bannerId === "string" && AADS_ID_RE.test(rawAads.bannerId.trim())
      ? rawAads.bannerId.trim()
      : undefined;
  const aadsRectId =
    typeof rawAads?.rectId === "string" && AADS_ID_RE.test(rawAads.rectId.trim())
      ? rawAads.rectId.trim()
      : undefined;
  const hasAads = Boolean(aadsBannerId || aadsRectId);

  const rawAdsterra =
    obj.adsterra && typeof obj.adsterra === "object"
      ? (obj.adsterra as Record<string, unknown>)
      : undefined;
  const hasBanner = rawAdsterra?.hasBanner === true;
  const hasMobile = rawAdsterra?.hasMobile === true;
  const hasRect = rawAdsterra?.hasRect === true;
  const hasNative = rawAdsterra?.hasNative === true;
  const hasAdsterra = hasBanner || hasMobile || hasRect || hasNative;

  const sponsor = sanitizeSponsor(obj.sponsor);
  const player = parsePublicPlayerAdsConfig(obj.player);
  const hasVast = Boolean(player && (player.hasVastPreroll || player.hasVastMidroll));
  if (!hasAads && !hasAdsterra && !sponsor && !hasVast) return undefined;

  const frameOrigin = sanitizeFrameOrigin(obj.frameOrigin);
  const frameBypassToken =
    typeof obj.frameBypassToken === "string" && FRAME_BYPASS_TOKEN_RE.test(obj.frameBypassToken)
      ? obj.frameBypassToken
      : undefined;
  // Fail-safe GDPR default: require consent unless Edge explicitly confirms non-EEA (`false`).
  const requiresConsent = obj.requiresConsent !== false;

  return {
    enabled: true,
    hasCookieProviders: Boolean(obj.hasCookieProviders) && (hasAdsterra || hasVast),
    requiresConsent,
    ...(frameOrigin ? { frameOrigin } : {}),
    ...(frameOrigin && frameBypassToken ? { frameBypassToken } : {}),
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
            ...(hasBanner ? { hasBanner: true } : {}),
            ...(hasMobile ? { hasMobile: true } : {}),
            ...(hasRect ? { hasRect: true } : {}),
            ...(hasNative ? { hasNative: true } : {}),
          },
        }
      : {}),
    ...(sponsor ? { sponsor } : {}),
    renewGateSeconds: clampGateSeconds(obj.renewGateSeconds, 5),
    exportGateSeconds: clampGateSeconds(obj.exportGateSeconds, 5),
    ...(player ? { player } : {}),
  };
}

export function buildBuildTimeAdsConfig(
  env: Record<string, string | undefined>,
): PublicAdsConfig | undefined {
  const toggle = (env.VITE_ADS_ENABLED ?? "").trim().toLowerCase();
  if (toggle === "false" || toggle === "0" || toggle === "off") return undefined;

  const bannerId = (env.VITE_ADS_AADS_BANNER_ID ?? "").trim();
  const rectId = (env.VITE_ADS_AADS_RECT_ID ?? "").trim();
  const validBanner = AADS_ID_RE.test(bannerId) ? bannerId : undefined;
  const validRect = AADS_ID_RE.test(rectId) ? rectId : undefined;
  const sponsor = sanitizeSponsor({
    url: env.VITE_ADS_SPONSOR_URL,
    title: env.VITE_ADS_SPONSOR_TITLE,
    desc: env.VITE_ADS_SPONSOR_DESC,
    cta: env.VITE_ADS_SPONSOR_CTA,
    badge: env.VITE_ADS_SPONSOR_BADGE,
  });

  if (!validBanner && !validRect && !sponsor) return undefined;
  const hasGate = Boolean(validRect || validBanner || sponsor);
  const defaultGate = hasGate ? 5 : 0;

  return {
    enabled: true,
    hasCookieProviders: false,
    requiresConsent: true,
    ...(validBanner || validRect
      ? {
          aads: {
            ...(validBanner ? { bannerId: validBanner } : {}),
            ...(validRect ? { rectId: validRect } : {}),
          },
        }
      : {}),
    ...(sponsor ? { sponsor } : {}),
    renewGateSeconds: clampGateSeconds(env.VITE_ADS_RENEW_GATE_SECONDS, defaultGate),
    exportGateSeconds: clampGateSeconds(env.VITE_ADS_EXPORT_GATE_SECONDS, defaultGate),
  };
}

/**
 * Resolve the exact creative plan for a slot given operator config, geo-aware consent,
 * viewport class, and active UI theme.
 *
 * Revenue & Privacy waterfall:
 * - EEA/UK/CH visitors (`requiresConsent === true`): require explicit `consent === "all"`
 *   for cookie-based Adsterra; otherwise fall back to cookie-free A-ADS or sponsor card.
 * - Non-EEA visitors (`requiresConsent === false`): serve Adsterra immediately unless the
 *   visitor explicitly opted out (`consent === "contextual"`) via footer Ad preferences.
 * - `recordings_bottom` renders ONLY a distinct Native Banner (when configured) so we never
 *   mount duplicate identical Banner zone keys on the same `/recordings` page.
 */
export function resolveAdRenderPlan(
  placement: AdPlacement,
  config: PublicAdsConfig | null | undefined,
  consent: AdConsentChoice,
  isMobile: boolean,
  theme: AdFrameTheme = "dark",
): AdRenderPlan {
  if (!config || !config.enabled) {
    return { kind: "none" };
  }

  const allowCookieAds =
    config.requiresConsent === false ? consent !== "contextual" : consent === "all";
  const isRect = placement === "action_gate" || placement === "player_instream";
  const safeTheme: AdFrameTheme = theme === "light" ? "light" : "dark";
  const frameBase = config.frameOrigin ? `${config.frameOrigin}/bff/ad-frame` : "/bff/ad-frame";
  const crossOriginSafeFrame = Boolean(config.frameOrigin);

  const buildAdsterraPlan = (
    format: "banner" | "mobile" | "rect" | "native",
    width: number,
    height: number,
    responsive = false,
  ): AdRenderPlan => {
    const gbQuery =
      crossOriginSafeFrame && config.frameBypassToken
        ? `&gb=${encodeURIComponent(config.frameBypassToken)}`
        : "";
    return {
      kind: "iframe",
      provider: "adsterra",
      src: `${frameBase}?provider=adsterra&format=${format}&theme=${safeTheme}${gbQuery}`,
      width,
      height,
      cookieBased: true,
      ...(responsive ? { responsive: true } : {}),
      ...(crossOriginSafeFrame ? { crossOriginSafeFrame: true } : {}),
    };
  };

  if (placement === "recordings_bottom") {
    if (allowCookieAds && config.adsterra?.hasNative) {
      return buildAdsterraPlan("native", 728, 250, true);
    }
    return { kind: "none" };
  }

  if (allowCookieAds && config.adsterra) {
    if (isRect && config.adsterra.hasRect) {
      return buildAdsterraPlan("rect", 300, 250);
    }
    if (!isRect) {
      // Below the video player, on Home mid-page, and on Discovery, Native Banner blends cleanly
      // as a 4-card dark-matched grid and yields 2-3x higher eCPM than static display banners.
      if (
        (placement === "player_below" ||
          placement === "home_mid" ||
          placement === "discovery_bottom") &&
        config.adsterra.hasNative
      ) {
        return buildAdsterraPlan("native", 728, 250, true);
      }
      if (isMobile && config.adsterra.hasMobile) {
        return buildAdsterraPlan("mobile", 320, 50);
      }
      if (!isMobile && config.adsterra.hasBanner) {
        return buildAdsterraPlan("banner", 728, 90);
      }
      if (config.adsterra.hasNative) {
        return buildAdsterraPlan("native", 728, 250, true);
      }
      if (isMobile && config.adsterra.hasRect) {
        return buildAdsterraPlan("rect", 300, 250);
      }
    }
  }

  if (config.aads) {
    if (isRect) {
      const unitId = config.aads.rectId ?? config.aads.bannerId;
      if (unitId) {
        const size = config.aads.rectId ? "300x250" : "320x50";
        const [width, height] = config.aads.rectId ? [300, 250] : [320, 50];
        return {
          kind: "iframe",
          provider: "aads",
          src: `https://ad.a-ads.com/${unitId}?size=${size}`,
          width,
          height,
          cookieBased: false,
        };
      }
    } else {
      const unitId = config.aads.bannerId ?? config.aads.rectId;
      if (unitId) {
        const useRectFallback = !config.aads.bannerId;
        const size = useRectFallback ? "300x250" : isMobile ? "320x50" : "728x90";
        const [width, height] = useRectFallback ? [300, 250] : isMobile ? [320, 50] : [728, 90];
        return {
          kind: "iframe",
          provider: "aads",
          src: `https://ad.a-ads.com/${unitId}?size=${size}`,
          width,
          height,
          cookieBased: false,
        };
      }
    }
  }

  if (config.sponsor) {
    return {
      kind: "sponsor",
      sponsor: config.sponsor,
      cookieBased: false,
    };
  }

  return { kind: "none" };
}

const EXPORT_GATE_COOLDOWN_MS = 5 * 60 * 1000;
let lastExportGateCompletedAt = 0;

export function hasRecentExportGatePass(): boolean {
  return (
    lastExportGateCompletedAt > 0 &&
    Date.now() - lastExportGateCompletedAt < EXPORT_GATE_COOLDOWN_MS
  );
}

export function markExportGatePassed(): void {
  lastExportGateCompletedAt = Date.now();
}

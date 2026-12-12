import type { AdConsentChoice } from "@/lib/ad-consent";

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

export type AdPlacement =
  "player_below" | "recordings_bottom" | "targets_bottom" | "discovery_bottom" | "action_gate";

export type AdRenderPlan =
  | { kind: "none" }
  | {
      kind: "iframe";
      provider: "aads" | "adsterra";
      src: string;
      width: number;
      height: number;
      cookieBased: boolean;
    }
  | {
      kind: "sponsor";
      sponsor: PublicAdSponsorConfig;
      cookieBased: false;
    };

const AADS_ID_RE = /^\d{4,12}$/;

function clampGateSeconds(raw: unknown, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(15, Math.round(n)));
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
    typeof obj.cta === "string" && obj.cta.trim() ? obj.cta.trim().slice(0, 32) : "Learn more";
  const badge =
    typeof obj.badge === "string" && obj.badge.trim() ? obj.badge.trim().slice(0, 24) : undefined;
  return {
    url: parsed.toString(),
    title,
    desc,
    cta,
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
  const hasAdsterra = hasBanner || hasMobile || hasRect;

  const sponsor = sanitizeSponsor(obj.sponsor);
  if (!hasAads && !hasAdsterra && !sponsor) return undefined;

  return {
    enabled: true,
    hasCookieProviders: Boolean(obj.hasCookieProviders) && hasAdsterra,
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
          },
        }
      : {}),
    ...(sponsor ? { sponsor } : {}),
    renewGateSeconds: clampGateSeconds(obj.renewGateSeconds, 5),
    exportGateSeconds: clampGateSeconds(obj.exportGateSeconds, 5),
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
 * Resolve the exact creative plan for a slot given operator config, EU consent state,
 * and viewport class.
 *
 * Revenue & GDPR waterfall:
 * - When `consent === "all"` and Adsterra is configured for the format, render the
 *   higher-CPM Adsterra unit inside our isolated opaque-origin `/bff/ad-frame`.
 * - Otherwise (consent unset/contextual, or Adsterra not configured for this format),
 *   render cookie-free A-ADS (works immediately for EU users with zero ad cookies).
 * - If no network unit matches, render the first-party sponsor/affiliate card if set.
 */
export function resolveAdRenderPlan(
  placement: AdPlacement,
  config: PublicAdsConfig | null | undefined,
  consent: AdConsentChoice,
  isMobile: boolean,
): AdRenderPlan {
  if (!config || !config.enabled) {
    return { kind: "none" };
  }

  const allowCookieAds = consent === "all";
  const isRect = placement === "action_gate";

  if (allowCookieAds && config.adsterra) {
    if (isRect && config.adsterra.hasRect) {
      return {
        kind: "iframe",
        provider: "adsterra",
        src: "/bff/ad-frame?provider=adsterra&format=rect",
        width: 300,
        height: 250,
        cookieBased: true,
      };
    }
    if (!isRect) {
      if (isMobile && config.adsterra.hasMobile) {
        return {
          kind: "iframe",
          provider: "adsterra",
          src: "/bff/ad-frame?provider=adsterra&format=mobile",
          width: 320,
          height: 50,
          cookieBased: true,
        };
      }
      if (!isMobile && config.adsterra.hasBanner) {
        return {
          kind: "iframe",
          provider: "adsterra",
          src: "/bff/ad-frame?provider=adsterra&format=banner",
          width: 728,
          height: 90,
          cookieBased: true,
        };
      }
      if (isMobile && config.adsterra.hasRect) {
        return {
          kind: "iframe",
          provider: "adsterra",
          src: "/bff/ad-frame?provider=adsterra&format=rect",
          width: 300,
          height: 250,
          cookieBased: true,
        };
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

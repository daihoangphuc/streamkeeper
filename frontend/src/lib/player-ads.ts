/**
 * Pure client-side helpers for YouTube-style In-Stream Video Ads (Pre-roll & Mid-roll):
 * - Frequency capping (per-session cooldown across recordings)
 * - GDPR/CCPA consent gating & Paid/Admin ad-free bypass
 * - Safe `/bff/vast` fetching with bounded timeout (2.8s)
 * - Deduplicated 1x1 VAST tracking beacon delivery (`no-referrer`)
 */
import type { AdConsentChoice } from "@/lib/ad-consent";
import { type PublicAdsConfig, resolveAdRenderPlan } from "@/lib/ads-config";

export type PlayerAdSlot = "preroll" | "midroll";

export interface VastTrackingEvents {
  start: string[];
  firstQuartile: string[];
  midpoint: string[];
  thirdQuartile: string[];
  complete: string[];
  skip: string[];
  mute: string[];
  unmute: string[];
  click: string[];
}

export interface VastCreative {
  mediaUrl: string;
  mediaType: "video/mp4" | "video/webm";
  width: number | null;
  height: number | null;
  durationSeconds: number | null;
  skipOffsetSeconds: number | null;
  adTitle: string | null;
  clickThroughUrl: string | null;
  impressions: string[];
  tracking: VastTrackingEvents;
}

export interface PlayerAdDecision {
  eligible: boolean;
  tryVast: boolean;
  allowOverlayFallback: boolean;
  skipSeconds: number;
}

const SESSION_AD_KEY = "streamkeeper.player.ad.lastAt.v1";
const VAST_CLIENT_TIMEOUT_MS = 2_800;
const MAX_MIDROLLS_PER_VIDEO = 4;
const MIN_REMAINING_SECONDS_FOR_MIDROLL = 90;
const MIN_VIDEO_DURATION_FOR_MIDROLL = 1200; // 20 minutes

let memoryLastAdAtMs = 0;

export function allowCookieAdsForVisitor(
  config: PublicAdsConfig | null | undefined,
  consent: AdConsentChoice,
): boolean {
  if (!config || !config.enabled) return false;
  return config.requiresConsent === false ? consent !== "contextual" : consent === "all";
}

export function readLastPlayerAdAt(storage?: Pick<Storage, "getItem"> | null): number {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : null);
    const raw = store?.getItem(SESSION_AD_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.max(parsed, memoryLastAdAtMs);
      }
    }
  } catch {
    /* private mode / blocked sessionStorage */
  }
  return memoryLastAdAtMs;
}

export function markPlayerAdShown(
  nowMs: number = Date.now(),
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const safeNow = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  memoryLastAdAtMs = safeNow;
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : null);
    store?.setItem(SESSION_AD_KEY, String(safeNow));
  } catch {
    /* ignore storage restrictions */
  }
}

export function resetPlayerAdCooldownForTests(): void {
  memoryLastAdAtMs = 0;
}

export function evaluatePlayerAdBreak(opts: {
  slot: PlayerAdSlot;
  adsConfig: PublicAdsConfig | null | undefined;
  consent: AdConsentChoice;
  isAdFreeUser: boolean;
  nowMs?: number;
  lastAdAtMs?: number;
  durationSeconds?: number;
  currentTimeSeconds?: number;
  watchedSecondsSinceLastAd?: number;
  midrollsShown?: number;
}): PlayerAdDecision {
  const deny: PlayerAdDecision = {
    eligible: false,
    tryVast: false,
    allowOverlayFallback: false,
    skipSeconds: 5,
  };

  if (opts.isAdFreeUser || !opts.adsConfig?.enabled || !opts.adsConfig.player) {
    return deny;
  }

  const playerCfg = opts.adsConfig.player;
  const nowMs = opts.nowMs ?? Date.now();
  const lastAdAtMs = opts.lastAdAtMs ?? readLastPlayerAdAt();

  if (opts.slot === "preroll") {
    const cooldownMs = Math.max(0, playerCfg.cooldownMinutes) * 60_000;
    if (cooldownMs > 0 && lastAdAtMs > 0 && nowMs - lastAdAtMs < cooldownMs) {
      return deny;
    }
  } else {
    // Mid-roll rules: only on long recordings (>= 20m) after real continuous watch time
    // and never within the final 90s of the recording.
    const midrollMin = playerCfg.midrollMinutes;
    if (midrollMin <= 0) return deny;
    if ((opts.midrollsShown ?? 0) >= MAX_MIDROLLS_PER_VIDEO) return deny;
    const dur = opts.durationSeconds ?? 0;
    const cur = opts.currentTimeSeconds ?? 0;
    const watched = opts.watchedSecondsSinceLastAd ?? 0;
    const intervalSec = midrollMin * 60;
    const minDurationSec = Math.max(intervalSec + 180, MIN_VIDEO_DURATION_FOR_MIDROLL);
    if (!Number.isFinite(dur) || dur < minDurationSec) return deny;
    if (dur - cur < MIN_REMAINING_SECONDS_FOR_MIDROLL) return deny;
    if (watched < intervalSec) return deny;
  }

  const cookieAllowed = allowCookieAdsForVisitor(opts.adsConfig, opts.consent);
  const slotHasVast =
    opts.slot === "midroll"
      ? playerCfg.hasVastMidroll || playerCfg.hasVastPreroll
      : playerCfg.hasVastPreroll;

  const tryVast =
    (playerCfg.mode === "vast" || playerCfg.mode === "hybrid") && slotHasVast && cookieAllowed;

  const overlayPlan = resolveAdRenderPlan(
    "player_instream",
    opts.adsConfig,
    opts.consent,
    false,
    "dark",
  );
  const allowOverlayFallback =
    (playerCfg.mode === "overlay" || playerCfg.mode === "hybrid") && overlayPlan.kind !== "none";

  if (!tryVast && !allowOverlayFallback) {
    return deny;
  }

  return {
    eligible: true,
    tryVast,
    allowOverlayFallback,
    skipSeconds: Math.max(3, Math.min(15, Math.round(playerCfg.skipSeconds))),
  };
}

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function sanitizeUrlArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isSafeHttpsUrl).slice(0, 10);
}

export function parseVastCreativePayload(raw: unknown): VastCreative | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!isSafeHttpsUrl(obj.mediaUrl)) return null;
  const mediaType = obj.mediaType;
  if (mediaType !== "video/mp4" && mediaType !== "video/webm") return null;

  const rawTracking =
    obj.tracking && typeof obj.tracking === "object"
      ? (obj.tracking as Record<string, unknown>)
      : {};

  return {
    mediaUrl: obj.mediaUrl,
    mediaType,
    width: typeof obj.width === "number" && obj.width > 0 ? obj.width : null,
    height: typeof obj.height === "number" && obj.height > 0 ? obj.height : null,
    durationSeconds:
      typeof obj.durationSeconds === "number" && obj.durationSeconds > 0
        ? obj.durationSeconds
        : null,
    skipOffsetSeconds:
      typeof obj.skipOffsetSeconds === "number" && obj.skipOffsetSeconds >= 0
        ? obj.skipOffsetSeconds
        : null,
    adTitle: typeof obj.adTitle === "string" && obj.adTitle.trim() ? obj.adTitle.trim() : null,
    clickThroughUrl: isSafeHttpsUrl(obj.clickThroughUrl) ? obj.clickThroughUrl : null,
    impressions: sanitizeUrlArray(obj.impressions),
    tracking: {
      start: sanitizeUrlArray(rawTracking.start),
      firstQuartile: sanitizeUrlArray(rawTracking.firstQuartile),
      midpoint: sanitizeUrlArray(rawTracking.midpoint),
      thirdQuartile: sanitizeUrlArray(rawTracking.thirdQuartile),
      complete: sanitizeUrlArray(rawTracking.complete),
      skip: sanitizeUrlArray(rawTracking.skip),
      mute: sanitizeUrlArray(rawTracking.mute),
      unmute: sanitizeUrlArray(rawTracking.unmute),
      click: sanitizeUrlArray(rawTracking.click),
    },
  };
}

export async function fetchVastCreative(
  slot: PlayerAdSlot,
  externalSignal?: AbortSignal,
): Promise<VastCreative | null> {
  if (typeof fetch !== "function") return null;
  const controller = new AbortController();
  const timeoutId =
    typeof window !== "undefined"
      ? window.setTimeout(() => controller.abort(), VAST_CLIENT_TIMEOUT_MS)
      : setTimeout(() => controller.abort(), VAST_CLIENT_TIMEOUT_MS);

  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const res = await fetch(`/bff/vast?slot=${slot}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      creative?: unknown;
    } | null;
    if (!body?.ok || !body.creative) return null;
    return parseVastCreativePayload(body.creative);
  } catch {
    return null;
  } finally {
    if (typeof window !== "undefined") {
      window.clearTimeout(timeoutId as number);
    } else {
      clearTimeout(timeoutId);
    }
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Fire VAST 1x1 tracking pixels without CORS preflights or referrer leakage.
 * Fits strict `img-src 'self' data: blob: https:` CSP cleanly.
 */
export function fireVastBeacons(urls: readonly string[]): void {
  if (typeof Image === "undefined" || urls.length === 0) return;
  for (const url of urls) {
    if (!isSafeHttpsUrl(url)) continue;
    try {
      const img = new Image(1, 1);
      img.referrerPolicy = "no-referrer";
      img.src = url;
    } catch {
      /* ignore individual beacon failures */
    }
  }
}

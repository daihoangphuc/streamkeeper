/**
 * Authenticated Admin-only Ad Revenue & Monetization Telemetry Edge Proxy.
 *
 * Route: `GET /bff/admin/ad-revenue?days=7|14|30|90&domain_id=<id>&refresh=1`
 *
 * Security design:
 * - Strictly requires a valid Admin session verified against upstream `/api/v1/users/me`
 *   (`is_admin === true`). Unauthenticated callers get 401; non-admin users get 403.
 * - `ADS_ADSTERRA_API_TOKEN` stays 100% server-side in Cloudflare Worker Secrets and is
 *   never returned in any JSON payload or error message.
 * - Caches Adsterra upstream stats in-isolate for 3 minutes (bypassable via `refresh=1`)
 *   to respect Adsterra Publisher API rate limits while staying responsive.
 */
import {
  type AdsEnv,
  getPublicAdsConfig,
  resolveAdsterraNativeUnit,
  resolveAdsterraUnit,
  sanitizePublicOrigin,
} from "./worker-ads";
import { type BffEnv, prepareBffApiProxy } from "./worker-bff";

export interface AdsRevenueEnv extends AdsEnv, BffEnv {
  /** Cloudflare Worker Secret: Adsterra Publisher API v3 token (`X-API-Key`). */
  ADS_ADSTERRA_API_TOKEN?: string;
  /** Optional default Adsterra domain_id filter (e.g. `6274101`). */
  ADS_ADSTERRA_DOMAIN_ID?: string;
  /** Optional payout target threshold in USD (defaults to 25 for PayPal via Hyperwallet). */
  ADS_PAYOUT_THRESHOLD_USD?: string;
  /** Optional Google Search Console HTML verification tag token. */
  SEO_GOOGLE_VERIFICATION?: string;
  /** Optional IndexNow key for instant Bing/Naver/Yandex URL submission. */
  SEO_INDEXNOW_KEY?: string;
}

export interface AdRevenueDomainItem {
  id: number;
  title: string;
}

export interface AdRevenueDayItem {
  date: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface AdRevenuePlacementItem {
  id: number;
  title: string;
  domainId: number | null;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface AdRevenueCountryItem {
  country: string;
  impressions: number;
  clicks: number;
  ctr: number;
  cpm: number;
  revenue: number;
}

export interface AdStackHealthSnapshot {
  adsEnabled: boolean;
  safeFrameOrigin: string | null;
  adsTxtConfigured: boolean;
  geoConsentMode: "eea_only" | "global";
  units: {
    banner: boolean;
    mobile: boolean;
    rect: boolean;
    native: boolean;
    aadsBanner: boolean;
    aadsRect: boolean;
  };
  sponsor: {
    configured: boolean;
    host?: string;
    title?: string;
    badge?: string;
    url?: string;
  };
  gateSeconds: {
    renew: number;
    export: number;
  };
  playerAds?: {
    mode: "off" | "overlay" | "vast" | "hybrid";
    hasVastPreroll: boolean;
    hasVastMidroll: boolean;
    skipSeconds: number;
    cooldownMinutes: number;
    midrollMinutes: number;
  };
  seo?: {
    indexNowConfigured: boolean;
    googleVerificationConfigured: boolean;
  };
}

export interface AdminAdRevenuePayload {
  adsterraConnected: boolean;
  adsterraError?: string;
  cached: boolean;
  fetchedAt: string;
  days: number;
  startDate: string;
  finishDate: string;
  selectedDomainId: number | null;
  payoutThresholdUsd: number;
  domains: AdRevenueDomainItem[];
  summary: {
    totalRevenue: number;
    totalImpressions: number;
    totalClicks: number;
    avgCtr: number;
    avgCpm: number;
    todayRevenue: number;
    todayImpressions: number;
    yesterdayRevenue: number;
    dailyAvgRevenue: number;
    estimatedMonthlyRevenue: number;
    payoutProgressPct: number;
    bestDay: AdRevenueDayItem | null;
  };
  daily: AdRevenueDayItem[];
  byPlacement: AdRevenuePlacementItem[];
  byCountry: AdRevenueCountryItem[];
  stackHealth: AdStackHealthSnapshot;
}

const ADSTERRA_API_BASE = "https://api3.adsterratools.com/publisher";
const ALLOWED_DAY_WINDOWS = new Set([7, 14, 30, 90]);
const CACHE_TTL_MS = 3 * 60 * 1000;
const CACHE_MAX_ENTRIES = 16;

type CachedStatsBundle = {
  expiresAt: number;
  fetchedAt: string;
  domains: AdRevenueDomainItem[];
  daily: AdRevenueDayItem[];
  byPlacement: AdRevenuePlacementItem[];
  byCountry: AdRevenueCountryItem[];
};

const statsCache = new Map<string, CachedStatsBundle>();

export function resetAdRevenueCache(): void {
  statsCache.clear();
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      ...extraHeaders,
    },
  });
}

function toFiniteNumber(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/[$,%]/g, "");
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function roundTo(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function formatUtcDate(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function buildDateRange(
  days: number,
  now = new Date(),
): {
  startDate: string;
  finishDate: string;
  allDates: string[];
} {
  const endUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const allDates: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(endUtc.getTime() - i * 86_400_000);
    allDates.push(formatUtcDate(d));
  }
  return {
    startDate: allDates[0]!,
    finishDate: allDates[allDates.length - 1]!,
    allDates,
  };
}

function clampDays(raw: string | null): number {
  const n = Number(raw);
  if (Number.isInteger(n) && ALLOWED_DAY_WINDOWS.has(n)) return n;
  return 30;
}

function parseOptionalDomainId(raw: string | null | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === "all") return null;
  if (!/^\d{1,12}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parsePayoutThreshold(raw: string | undefined): number {
  const n = Number(raw?.trim());
  if (!Number.isFinite(n) || n < 5 || n > 10_000) return 25;
  return roundTo(n, 2);
}

function extractItemsArray(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
  }
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    const list = obj.items ?? obj.data ?? obj.domains ?? obj.placements;
    if (Array.isArray(list)) {
      return list.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"));
    }
  }
  return [];
}

function buildAdStackHealth(env: AdsRevenueEnv): AdStackHealthSnapshot {
  const pub = getPublicAdsConfig(env, "US");
  const safeFrameOrigin = sanitizePublicOrigin(env.ADS_FRAME_ORIGIN) ?? null;
  const hasBanner = Boolean(
    resolveAdsterraUnit(env.ADS_ADSTERRA_BANNER_KEY, env.ADS_ADSTERRA_HOST),
  );
  const hasMobile = Boolean(
    resolveAdsterraUnit(env.ADS_ADSTERRA_MOBILE_KEY, env.ADS_ADSTERRA_HOST),
  );
  const hasRect = Boolean(resolveAdsterraUnit(env.ADS_ADSTERRA_RECT_KEY, env.ADS_ADSTERRA_HOST));
  const hasNative = Boolean(
    resolveAdsterraNativeUnit(env.ADS_ADSTERRA_NATIVE_URL, env.ADS_ADSTERRA_NATIVE_CONTAINER_ID),
  );
  const sponsor = pub?.sponsor;
  let sponsorHost: string | undefined;
  if (sponsor?.url) {
    try {
      sponsorHost = new URL(sponsor.url).hostname.toLowerCase();
    } catch {
      sponsorHost = undefined;
    }
  }
  const forceConsent = (env.ADS_FORCE_CONSENT ?? "").trim().toLowerCase();
  const geoConsentMode =
    forceConsent === "true" || forceConsent === "1" || forceConsent === "yes"
      ? "global"
      : "eea_only";

  return {
    adsEnabled: Boolean(pub?.enabled),
    safeFrameOrigin,
    adsTxtConfigured: Boolean(env.ADS_TXT?.trim()),
    geoConsentMode,
    units: {
      banner: hasBanner,
      mobile: hasMobile,
      rect: hasRect,
      native: hasNative,
      aadsBanner: Boolean(pub?.aads?.bannerId),
      aadsRect: Boolean(pub?.aads?.rectId),
    },
    sponsor: sponsor
      ? {
          configured: true,
          ...(sponsorHost ? { host: sponsorHost } : {}),
          title: sponsor.title,
          ...(sponsor.badge ? { badge: sponsor.badge } : {}),
          url: sponsor.url,
        }
      : { configured: false },
    gateSeconds: {
      renew: pub?.renewGateSeconds ?? 0,
      export: pub?.exportGateSeconds ?? 0,
    },
    playerAds: pub?.player
      ? {
          mode: pub.player.mode,
          hasVastPreroll: pub.player.hasVastPreroll,
          hasVastMidroll: pub.player.hasVastMidroll,
          skipSeconds: pub.player.skipSeconds,
          cooldownMinutes: pub.player.cooldownMinutes,
          midrollMinutes: pub.player.midrollMinutes,
        }
      : {
          mode: "off",
          hasVastPreroll: false,
          hasVastMidroll: false,
          skipSeconds: 0,
          cooldownMinutes: 0,
          midrollMinutes: 0,
        },
    seo: {
      indexNowConfigured: /^[A-Za-z0-9-]{8,128}$/.test((env.SEO_INDEXNOW_KEY ?? "").trim()),
      googleVerificationConfigured: /^[A-Za-z0-9._-]{8,128}$/.test(
        (env.SEO_GOOGLE_VERIFICATION ?? "").trim(),
      ),
    },
  };
}

function summarizeDaily(
  daily: AdRevenueDayItem[],
  days: number,
  payoutThresholdUsd: number,
): AdminAdRevenuePayload["summary"] {
  let totalRevenue = 0;
  let totalImpressions = 0;
  let totalClicks = 0;
  let bestDay: AdRevenueDayItem | null = null;

  for (const d of daily) {
    totalRevenue += d.revenue;
    totalImpressions += d.impressions;
    totalClicks += d.clicks;
    if (
      d.impressions > 0 &&
      (!bestDay ||
        d.revenue > bestDay.revenue ||
        (d.revenue === bestDay.revenue && d.impressions > bestDay.impressions))
    ) {
      bestDay = d;
    }
  }

  const today = daily[daily.length - 1];
  const yesterday = daily.length >= 2 ? daily[daily.length - 2] : undefined;
  const avgCtr = totalImpressions > 0 ? (totalClicks / totalImpressions) * 100 : 0;
  const avgCpm = totalImpressions > 0 ? (totalRevenue / totalImpressions) * 1000 : 0;
  const dailyAvgRevenue = days > 0 ? totalRevenue / days : 0;
  const estimatedMonthlyRevenue = dailyAvgRevenue * 30;
  const payoutProgressPct =
    payoutThresholdUsd > 0 ? Math.min(100, (totalRevenue / payoutThresholdUsd) * 100) : 0;

  return {
    totalRevenue: roundTo(totalRevenue, 4),
    totalImpressions: Math.round(totalImpressions),
    totalClicks: Math.round(totalClicks),
    avgCtr: roundTo(avgCtr, 2),
    avgCpm: roundTo(avgCpm, 3),
    todayRevenue: roundTo(today?.revenue ?? 0, 4),
    todayImpressions: Math.round(today?.impressions ?? 0),
    yesterdayRevenue: roundTo(yesterday?.revenue ?? 0, 4),
    dailyAvgRevenue: roundTo(dailyAvgRevenue, 4),
    estimatedMonthlyRevenue: roundTo(estimatedMonthlyRevenue, 2),
    payoutProgressPct: roundTo(payoutProgressPct, 1),
    bestDay,
  };
}

async function fetchAdsterraJson(pathWithQuery: string, apiToken: string): Promise<unknown> {
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(10_000)
      : undefined;
  const res = await fetch(`${ADSTERRA_API_BASE}${pathWithQuery}`, {
    method: "GET",
    headers: {
      Accept: "application/json",
      "X-API-Key": apiToken,
    },
    redirect: "manual",
    signal,
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("AUTH_REJECTED");
  }
  if (res.status === 429) {
    throw new Error("RATE_LIMITED");
  }
  if (!res.ok) {
    throw new Error(`UPSTREAM_HTTP_${res.status}`);
  }
  return res.json();
}

function describeAdsterraError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === "AUTH_REJECTED") {
    return "Adsterra API token was rejected (HTTP 401/403). Generate a fresh token in Adsterra → API and update ADS_ADSTERRA_API_TOKEN.";
  }
  if (msg === "RATE_LIMITED") {
    return "Adsterra API rate limit reached (HTTP 429). Cached data will refresh automatically in a few minutes.";
  }
  return `Unable to reach Adsterra Publisher API (${msg}).`;
}

export async function verifyAdminCaller(
  request: Request,
  url: URL,
  env: AdsRevenueEnv,
  origin: URL | null,
  originGeoBypassToken?: string | null,
): Promise<Response | null> {
  if (!origin) {
    return jsonResponse(503, { detail: "Worker ORIGIN_URL is not configured" });
  }
  const proxyAuth = await prepareBffApiProxy(request, url, env);
  if (proxyAuth.errorResponse) {
    return proxyAuth.errorResponse;
  }
  const authHeader = proxyAuth.headers.get("authorization");
  if (!authHeader) {
    return jsonResponse(401, { detail: "Authentication required" });
  }

  const upstreamHeaders = new Headers({
    Accept: "application/json",
    Authorization: authHeader,
  });
  const sessMeta = proxyAuth.headers.get("x-sk-session-meta");
  if (sessMeta) upstreamHeaders.set("X-SK-Session-Meta", sessMeta);
  if (originGeoBypassToken) upstreamHeaders.set("X-SK-Geo-Bypass", originGeoBypassToken);
  // Origin geo middleware fails closed without a country assertion.
  const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  const country =
    typeof cfCountry === "string" && /^[A-Za-z]{2}$/.test(cfCountry.trim())
      ? cfCountry.trim().toUpperCase()
      : request.headers.get("cf-ipcountry")?.trim().toUpperCase();
  if (country && /^[A-Z]{2}$/.test(country)) upstreamHeaders.set("CF-IPCountry", country);
  const clientIp = request.headers.get("cf-connecting-ip")?.trim();
  if (clientIp) {
    upstreamHeaders.set("CF-Connecting-IP", clientIp);
    upstreamHeaders.set("X-Real-IP", clientIp);
    upstreamHeaders.set("X-Forwarded-For", clientIp);
  }

  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(10_000)
      : undefined;
  let meRes: Response;
  try {
    meRes = await fetch(new URL("/api/v1/users/me", origin), {
      method: "GET",
      headers: upstreamHeaders,
      redirect: "manual",
      signal,
    });
  } catch {
    return jsonResponse(502, { detail: "Unable to verify admin session with origin" });
  }

  if (meRes.status === 401) {
    return jsonResponse(401, { detail: "Session expired or invalid" });
  }
  if (!meRes.ok) {
    return jsonResponse(502, { detail: `Origin user check failed (${meRes.status})` });
  }

  let profile: { is_admin?: unknown } | null = null;
  try {
    profile = (await meRes.json()) as { is_admin?: unknown };
  } catch {
    return jsonResponse(502, { detail: "Invalid origin profile response" });
  }

  if (profile?.is_admin !== true) {
    return jsonResponse(403, { detail: "Admin access required" });
  }

  return null;
}

export async function handleAdminAdRevenueRequest(
  request: Request,
  url: URL,
  env: AdsRevenueEnv,
  origin: URL | null,
  originGeoBypassToken?: string | null,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(405, { detail: "Method Not Allowed" }, { Allow: "GET, HEAD" });
  }

  const authError = await verifyAdminCaller(request, url, env, origin, originGeoBypassToken);
  if (authError) {
    return authError;
  }

  const days = clampDays(url.searchParams.get("days"));
  const explicitDomainParam = url.searchParams.get("domain_id");
  const selectedDomainId =
    explicitDomainParam !== null
      ? parseOptionalDomainId(explicitDomainParam)
      : parseOptionalDomainId(env.ADS_ADSTERRA_DOMAIN_ID);
  const forceRefresh = url.searchParams.get("refresh") === "1";
  const payoutThresholdUsd = parsePayoutThreshold(env.ADS_PAYOUT_THRESHOLD_USD);
  const { startDate, finishDate, allDates } = buildDateRange(days);
  const stackHealth = buildAdStackHealth(env);

  const emptyDaily: AdRevenueDayItem[] = allDates.map((date) => ({
    date,
    impressions: 0,
    clicks: 0,
    ctr: 0,
    cpm: 0,
    revenue: 0,
  }));

  const apiToken = env.ADS_ADSTERRA_API_TOKEN?.trim() ?? "";
  if (!apiToken) {
    const payload: AdminAdRevenuePayload = {
      adsterraConnected: false,
      cached: false,
      fetchedAt: new Date().toISOString(),
      days,
      startDate,
      finishDate,
      selectedDomainId,
      payoutThresholdUsd,
      domains: [],
      summary: summarizeDaily(emptyDaily, days, payoutThresholdUsd),
      daily: emptyDaily,
      byPlacement: [],
      byCountry: [],
      stackHealth,
    };
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: jsonResponse(200, {}).headers })
      : jsonResponse(200, payload);
  }

  const cacheKey = `${days}:${selectedDomainId ?? "all"}:${startDate}:${finishDate}`;
  const nowMs = Date.now();
  const cached = !forceRefresh ? statsCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > nowMs) {
    const payload: AdminAdRevenuePayload = {
      adsterraConnected: true,
      cached: true,
      fetchedAt: cached.fetchedAt,
      days,
      startDate,
      finishDate,
      selectedDomainId,
      payoutThresholdUsd,
      domains: cached.domains,
      summary: summarizeDaily(cached.daily, days, payoutThresholdUsd),
      daily: cached.daily,
      byPlacement: cached.byPlacement,
      byCountry: cached.byCountry,
      stackHealth,
    };
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: jsonResponse(200, {}).headers })
      : jsonResponse(200, payload);
  }

  const domainFilterQuery = selectedDomainId ? `&domain_id=${selectedDomainId}` : "";
  const baseStatsQuery = `?start_date=${startDate}&finish_date=${finishDate}${domainFilterQuery}`;

  try {
    const [domainsRaw, placementsRaw, dailyRaw, byPlacementRaw, byCountryRaw] = await Promise.all([
      fetchAdsterraJson("/domains.json", apiToken),
      fetchAdsterraJson("/placements.json", apiToken),
      fetchAdsterraJson(`/stats.json${baseStatsQuery}&group_by=date`, apiToken),
      fetchAdsterraJson(`/stats.json${baseStatsQuery}&group_by=placement`, apiToken),
      fetchAdsterraJson(`/stats.json${baseStatsQuery}&group_by=country`, apiToken),
    ]);

    const domains: AdRevenueDomainItem[] = extractItemsArray(domainsRaw)
      .map((item) => ({
        id: Math.round(toFiniteNumber(item.id ?? item.domain_id)),
        title: String(item.title ?? item.domain ?? "").trim(),
      }))
      .filter((d) => d.id > 0 && d.title.length > 0)
      .sort((a, b) => a.title.localeCompare(b.title));

    const placementMeta = new Map<number, { title: string; domainId: number | null }>();
    for (const item of extractItemsArray(placementsRaw)) {
      const id = Math.round(toFiniteNumber(item.id ?? item.placement_id));
      if (id <= 0) continue;
      const title = String(item.title ?? item.alias ?? `Placement #${id}`).trim();
      const domainId = Math.round(toFiniteNumber(item.domain_id));
      placementMeta.set(id, { title, domainId: domainId > 0 ? domainId : null });
    }

    const dailyMap = new Map<string, AdRevenueDayItem>();
    for (const d of emptyDaily) {
      dailyMap.set(d.date, { ...d });
    }
    for (const row of extractItemsArray(dailyRaw)) {
      const dateStr = String(row.date ?? "")
        .trim()
        .slice(0, 10);
      const bucket = dailyMap.get(dateStr);
      if (!bucket) continue;
      const imp = toFiniteNumber(row.impression ?? row.impressions);
      const clicks = toFiniteNumber(row.clicks);
      const rev = toFiniteNumber(row.revenue);
      bucket.impressions += Math.round(imp);
      bucket.clicks += Math.round(clicks);
      bucket.revenue = roundTo(bucket.revenue + rev, 4);
      bucket.ctr =
        bucket.impressions > 0 ? roundTo((bucket.clicks / bucket.impressions) * 100, 2) : 0;
      bucket.cpm =
        bucket.impressions > 0 ? roundTo((bucket.revenue / bucket.impressions) * 1000, 3) : 0;
    }
    const daily = allDates.map((date) => dailyMap.get(date)!);

    const placementAgg = new Map<number, AdRevenuePlacementItem>();
    for (const row of extractItemsArray(byPlacementRaw)) {
      const id = Math.round(toFiniteNumber(row.placement ?? row.placement_id ?? row.id));
      if (id <= 0) continue;
      const meta = placementMeta.get(id);
      const existing = placementAgg.get(id) ?? {
        id,
        title: meta?.title ?? String(row.title ?? `Placement #${id}`),
        domainId:
          meta?.domainId ??
          (toFiniteNumber(row.domain_id) > 0 ? Math.round(toFiniteNumber(row.domain_id)) : null),
        impressions: 0,
        clicks: 0,
        ctr: 0,
        cpm: 0,
        revenue: 0,
      };
      existing.impressions += Math.round(toFiniteNumber(row.impression ?? row.impressions));
      existing.clicks += Math.round(toFiniteNumber(row.clicks));
      existing.revenue = roundTo(existing.revenue + toFiniteNumber(row.revenue), 4);
      existing.ctr =
        existing.impressions > 0 ? roundTo((existing.clicks / existing.impressions) * 100, 2) : 0;
      existing.cpm =
        existing.impressions > 0 ? roundTo((existing.revenue / existing.impressions) * 1000, 3) : 0;
      placementAgg.set(id, existing);
    }
    const byPlacement = Array.from(placementAgg.values()).sort(
      (a, b) => b.revenue - a.revenue || b.impressions - a.impressions,
    );

    const countryAgg = new Map<string, AdRevenueCountryItem>();
    for (const row of extractItemsArray(byCountryRaw)) {
      const code = String(row.country ?? "")
        .trim()
        .toUpperCase();
      if (!code) continue;
      const existing = countryAgg.get(code) ?? {
        country: code,
        impressions: 0,
        clicks: 0,
        ctr: 0,
        cpm: 0,
        revenue: 0,
      };
      existing.impressions += Math.round(toFiniteNumber(row.impression ?? row.impressions));
      existing.clicks += Math.round(toFiniteNumber(row.clicks));
      existing.revenue = roundTo(existing.revenue + toFiniteNumber(row.revenue), 4);
      existing.ctr =
        existing.impressions > 0 ? roundTo((existing.clicks / existing.impressions) * 100, 2) : 0;
      existing.cpm =
        existing.impressions > 0 ? roundTo((existing.revenue / existing.impressions) * 1000, 3) : 0;
      countryAgg.set(code, existing);
    }
    const byCountry = Array.from(countryAgg.values())
      .sort((a, b) => b.revenue - a.revenue || b.impressions - a.impressions)
      .slice(0, 15);

    const fetchedAt = new Date().toISOString();
    if (statsCache.size >= CACHE_MAX_ENTRIES && !statsCache.has(cacheKey)) {
      const oldest = statsCache.keys().next().value;
      if (oldest !== undefined) statsCache.delete(oldest);
    }
    statsCache.set(cacheKey, {
      expiresAt: nowMs + CACHE_TTL_MS,
      fetchedAt,
      domains,
      daily,
      byPlacement,
      byCountry,
    });

    const payload: AdminAdRevenuePayload = {
      adsterraConnected: true,
      cached: false,
      fetchedAt,
      days,
      startDate,
      finishDate,
      selectedDomainId,
      payoutThresholdUsd,
      domains,
      summary: summarizeDaily(daily, days, payoutThresholdUsd),
      daily,
      byPlacement,
      byCountry,
      stackHealth,
    };
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: jsonResponse(200, {}).headers })
      : jsonResponse(200, payload);
  } catch (err) {
    const payload: AdminAdRevenuePayload = {
      adsterraConnected: true,
      adsterraError: describeAdsterraError(err),
      cached: false,
      fetchedAt: new Date().toISOString(),
      days,
      startDate,
      finishDate,
      selectedDomainId,
      payoutThresholdUsd,
      domains: [],
      summary: summarizeDaily(emptyDaily, days, payoutThresholdUsd),
      daily: emptyDaily,
      byPlacement: [],
      byCountry: [],
      stackHealth,
    };
    return request.method === "HEAD"
      ? new Response(null, { status: 200, headers: jsonResponse(200, {}).headers })
      : jsonResponse(200, payload);
  }
}

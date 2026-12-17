import { ApiError } from "@/lib/api-client";
import { getEffectiveAuthToken } from "@/lib/auth-token";

export type AdRevenueWindowDays = 7 | 14 | 30 | 90;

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

export interface IndexNowPingResponse {
  ok: boolean;
  status: number;
  submittedCount: number;
  detail: string;
}

export interface AdminAdRevenueResponse {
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

export async function getAdminAdRevenue(opts: {
  days: AdRevenueWindowDays;
  domainId?: number | null;
  refresh?: boolean;
}): Promise<AdminAdRevenueResponse> {
  const params = new URLSearchParams({ days: String(opts.days) });
  if (opts.domainId === null) {
    params.set("domain_id", "all");
  } else if (typeof opts.domainId === "number" && opts.domainId > 0) {
    params.set("domain_id", String(opts.domainId));
  }
  if (opts.refresh) {
    params.set("refresh", "1");
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  const bearer = await getEffectiveAuthToken();
  if (bearer) {
    headers.Authorization = `Bearer ${bearer}`;
  }

  const reqUrl = `/bff/admin/ad-revenue?${params.toString()}`;
  const res = await fetch(reqUrl, {
    method: "GET",
    headers,
    credentials: "same-origin",
    cache: "no-store",
  });

  const ct = res.headers.get("content-type") ?? "";
  const body = ct.includes("application/json")
    ? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
    : null;

  if (!res.ok || !body) {
    const detail =
      typeof body?.detail === "string" && body.detail.trim()
        ? body.detail.trim()
        : `HTTP ${res.status}`;
    throw new ApiError({
      kind: "http",
      status: res.status,
      message: detail,
      detail,
      method: "GET",
      url: reqUrl,
    });
  }

  return body as unknown as AdminAdRevenueResponse;
}

export async function triggerAdminIndexNow(): Promise<IndexNowPingResponse> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Requested-With": "StreamKeeper",
  };
  const bearer = await getEffectiveAuthToken();
  if (bearer) {
    headers.Authorization = `Bearer ${bearer}`;
  }

  const reqUrl = "/bff/admin/seo/indexnow";
  const res = await fetch(reqUrl, {
    method: "POST",
    headers,
    credentials: "same-origin",
    cache: "no-store",
  });

  const ct = res.headers.get("content-type") ?? "";
  const body = ct.includes("application/json")
    ? ((await res.json().catch(() => null)) as Record<string, unknown> | null)
    : null;

  if (!res.ok || !body) {
    const detail =
      typeof body?.detail === "string" && body.detail.trim()
        ? body.detail.trim()
        : `HTTP ${res.status}`;
    throw new ApiError({
      kind: "http",
      status: res.status,
      message: detail,
      detail,
      method: "POST",
      url: reqUrl,
    });
  }

  return body as unknown as IndexNowPingResponse;
}

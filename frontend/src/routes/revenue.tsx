import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  CheckCircle2,
  DollarSign,
  ExternalLink,
  Eye,
  Globe,
  KeyRound,
  Layers,
  RefreshCw,
  Send,
  ShieldCheck,
  TrendingUp,
  Wallet,
} from "lucide-react";
import { useRef, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { LoadError } from "@/components/load-error";
import { Kpi, PanelHeader } from "@/components/overview/kpi";
import { AdRevenueTrend } from "@/components/revenue/ad-revenue-trend";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  type AdRevenueWindowDays,
  type AdminAdRevenueResponse,
  getAdminAdRevenue,
  triggerAdminIndexNow,
} from "@/lib/repositories/ad-revenue";

const DAY_OPTIONS: ReadonlyArray<AdRevenueWindowDays> = [7, 14, 30, 90];

function fmtUsd(value: number, minDecimals = 2, maxDecimals = 2): string {
  const safe = Number.isFinite(value) ? value : 0;
  return `$${safe.toLocaleString("en-US", {
    minimumFractionDigits: minDecimals,
    maximumFractionDigits: maxDecimals,
  })}`;
}

function fmtUsdSmart(value: number): string {
  if (value > 0 && value < 0.01) return fmtUsd(value, 4, 4);
  return fmtUsd(value, 2, 2);
}

function RevenueGuard() {
  return (
    <AdminGuard>
      <AdRevenuePage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/revenue")({
  head: () => ({
    meta: [{ title: "Ad Revenue — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: RevenueGuard,
});

function StackStatusRow({ label, ok, detail }: { label: string; ok: boolean; detail: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        {ok ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" aria-hidden="true" />
        )}
        <span className="truncate font-medium text-foreground">{label}</span>
      </div>
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{detail}</span>
    </div>
  );
}

function AdRevenuePage() {
  const [days, setDays] = useState<AdRevenueWindowDays>(30);
  const [domainFilter, setDomainFilter] = useState<string>("default");
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const forceRefreshRef = useRef(false);
  const [indexNowBusy, setIndexNowBusy] = useState(false);

  async function handlePingIndexNow() {
    setIndexNowBusy(true);
    try {
      const res = await triggerAdminIndexNow();
      toast.success(res.detail);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "IndexNow submission failed");
    } finally {
      setIndexNowBusy(false);
    }
  }

  const domainIdArg =
    domainFilter === "default" ? undefined : domainFilter === "all" ? null : Number(domainFilter);

  const query = useQuery<AdminAdRevenueResponse, Error>({
    queryKey: ["admin-ad-revenue", days, domainFilter],
    queryFn: () => {
      const refresh = forceRefreshRef.current;
      forceRefreshRef.current = false;
      return getAdminAdRevenue({
        days,
        domainId: domainIdArg,
        refresh,
      });
    },
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  function handleManualRefresh() {
    forceRefreshRef.current = true;
    setManualRefreshing(true);
    void query.refetch().finally(() => setManualRefreshing(false));
  }

  const data = query.data;
  const initialLoading = query.isPending && !data;
  const summary = data?.summary;
  const stack = data?.stackHealth;
  const maxPlacementRev = Math.max(
    0.0001,
    ...(data?.byPlacement.map((p) => p.revenue) ?? [0.0001]),
  );
  const maxPlacementImp = Math.max(1, ...(data?.byPlacement.map((p) => p.impressions) ?? [1]));
  const maxCountryRev = Math.max(0.0001, ...(data?.byCountry.map((c) => c.revenue) ?? [0.0001]));
  const maxCountryImp = Math.max(1, ...(data?.byCountry.map((c) => c.impressions) ?? [1]));

  const activeUnitsCount = stack
    ? [stack.units.banner, stack.units.mobile, stack.units.rect, stack.units.native].filter(Boolean)
        .length
    : 0;

  return (
    <>
      <Topbar
        title="Ad Revenue"
        subtitle={
          data
            ? `${data.startDate} → ${data.finishDate} · ${data.adsterraConnected ? (data.cached ? "Cached (3m)" : "Live sync") : "Setup required"}`
            : "Monetization analytics & ad stack health"
        }
        actions={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <SegmentedControl
              ariaLabel="Date range"
              tone="coral"
              value={String(days) as `${AdRevenueWindowDays}`}
              onChange={(next) => setDays(Number(next) as AdRevenueWindowDays)}
              options={DAY_OPTIONS.map((d) => ({
                value: String(d) as `${AdRevenueWindowDays}`,
                label: `${d}d`,
              }))}
              className="font-mono"
            />

            {data && data.domains.length > 0 ? (
              <Select
                value={
                  domainFilter === "default"
                    ? data.selectedDomainId
                      ? String(data.selectedDomainId)
                      : "all"
                    : domainFilter
                }
                onValueChange={(v) => setDomainFilter(v)}
              >
                <SelectTrigger
                  aria-label="Filter Adsterra domain"
                  className="w-full text-xs sm:w-52"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All domains ({data.domains.length})</SelectItem>
                  {data.domains.map((dom) => (
                    <SelectItem key={dom.id} value={String(dom.id)}>
                      {dom.title}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : null}

            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={manualRefreshing}
              onClick={handleManualRefresh}
              className="gap-1.5"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${manualRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              Refresh
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {query.error ? (
          <div className="panel">
            <LoadError error={query.error} onRetry={() => void query.refetch()} />
          </div>
        ) : null}

        {/* Adsterra API Setup Prompt when ADS_ADSTERRA_API_TOKEN is not yet configured */}
        {data && !data.adsterraConnected ? (
          <section className="card-featured rounded-2xl p-5">
            <div className="flex flex-col justify-between gap-4 lg:flex-row lg:items-center">
              <div className="space-y-1.5">
                <div className="inline-flex items-center gap-2 font-display text-sm font-semibold text-foreground">
                  <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
                  Connect Adsterra Publisher API for Live Revenue Sync
                </div>
                <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground">
                  Your ad units are already live on Cloudflare Edge. To stream real-time earnings,
                  impressions, eCPM, unit breakdown, and top countries directly into this Admin
                  console:
                </p>
                <ol className="list-decimal space-y-1 ps-5 text-xs text-muted-foreground">
                  <li>
                    Open{" "}
                    <a
                      href="https://publishers.adsterra.com/api-token"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-medium text-primary underline underline-offset-2"
                    >
                      Adsterra Dashboard → API
                    </a>{" "}
                    and click <strong className="text-foreground">Generate New Token</strong>.
                  </li>
                  <li>
                    In Cloudflare Dashboard →{" "}
                    <code className="font-mono">streamkeeper-console</code> → Variables and Secrets,
                    add Secret{" "}
                    <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-foreground">
                      ADS_ADSTERRA_API_TOKEN
                    </code>
                    .
                  </li>
                  <li>Click Refresh above — stats update automatically with zero code deploy.</li>
                </ol>
              </div>
              <Button asChild size="sm" className="shrink-0 gap-1.5 self-start lg:self-center">
                <a
                  href="https://publishers.adsterra.com/api-token"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open Adsterra API
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </Button>
            </div>
          </section>
        ) : null}

        {data?.adsterraError ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-xs text-foreground"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
            <div>
              <div className="font-semibold">Adsterra API sync notice</div>
              <p className="mt-0.5 text-muted-foreground">{data.adsterraError}</p>
            </div>
          </div>
        ) : null}

        {/* Row 1: 4 Executive KPI Cards */}
        <section aria-label="Ad revenue summary" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Kpi
            featured
            icon={<DollarSign className="h-4 w-4" aria-hidden="true" />}
            label={`Adsterra Revenue (${days}d)`}
            value={initialLoading || !summary ? "—" : fmtUsdSmart(summary.totalRevenue)}
            accent="success"
            note={
              summary
                ? `Today: ${fmtUsdSmart(summary.todayRevenue)} · Yesterday: ${fmtUsdSmart(summary.yesterdayRevenue)}`
                : "Loading…"
            }
          />
          <Kpi
            icon={<Eye className="h-4 w-4" aria-hidden="true" />}
            label={`Impressions (${days}d)`}
            value={
              initialLoading || !summary ? "—" : summary.totalImpressions.toLocaleString("en-US")
            }
            accent="signal"
            note={
              summary
                ? `Today: ${summary.todayImpressions.toLocaleString("en-US")} · Avg/day: ${Math.round(summary.totalImpressions / Math.max(1, days)).toLocaleString("en-US")}`
                : "Loading…"
            }
          />
          <Kpi
            icon={<TrendingUp className="h-4 w-4" aria-hidden="true" />}
            label="Average eCPM"
            value={initialLoading || !summary ? "—" : fmtUsd(summary.avgCpm, 2, 3)}
            accent="live"
            note={
              summary
                ? `CTR: ${summary.avgCtr.toFixed(2)}% · Clicks: ${summary.totalClicks.toLocaleString("en-US")}`
                : "Loading…"
            }
          />
          <Kpi
            icon={<Wallet className="h-4 w-4" aria-hidden="true" />}
            label={`PayPal Target ($${data?.payoutThresholdUsd ?? 25})`}
            value={initialLoading || !summary ? "—" : `${summary.payoutProgressPct.toFixed(1)}%`}
            accent="record"
            note={
              summary && data
                ? `${fmtUsdSmart(summary.totalRevenue)} / $${data.payoutThresholdUsd} · NET15 (1st & 16th)`
                : "NET15 auto-payout"
            }
          />
        </section>

        {/* Row 2: Daily Revenue Trend (2/3) + Live Monetization Stack Health (1/3) */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow={`${days} days · UTC`}
              title="Daily Revenue & Impressions"
              action={
                <div className="flex items-center gap-3 data-label">
                  <span className="flex items-center gap-1.5">
                    <span className="h-2.5 w-2.5 rounded-sm bg-chart-1" />
                    revenue ($)
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-chart-2" />
                    impressions
                  </span>
                </div>
              }
            />
            <div className="p-4 sm:p-5">
              {initialLoading || !data ? (
                <div className="sk-shimmer h-64 rounded bg-surface-2" />
              ) : (
                <AdRevenueTrend days={data.daily} summary={data.summary} />
              )}
            </div>
          </section>

          <section className="panel flex flex-col">
            <PanelHeader
              eyebrow="Cloudflare Edge"
              title="Monetization Stack"
              action={
                stack ? (
                  <Badge variant={stack.adsEnabled ? "success" : "secondary"}>
                    {stack.adsEnabled ? "Active" : "Paused"}
                  </Badge>
                ) : null
              }
            />
            <div className="flex flex-1 flex-col justify-between gap-4 p-4 sm:p-5">
              {stack ? (
                <div className="divide-y divide-border-subtle">
                  <StackStatusRow
                    label="SafeFrame Isolation"
                    ok={Boolean(stack.safeFrameOrigin)}
                    detail={
                      stack.safeFrameOrigin
                        ? stack.safeFrameOrigin.replace(/^https:\/\//, "")
                        : "Same-origin"
                    }
                  />
                  <StackStatusRow
                    label="Adsterra Units"
                    ok={activeUnitsCount >= 4}
                    detail={`${activeUnitsCount}/4 (${stack.units.native ? "Native ON" : "No Native"})`}
                  />
                  <StackStatusRow
                    label="EU / AdBlock Affiliate"
                    ok={stack.sponsor.configured}
                    detail={
                      stack.sponsor.configured ? stack.sponsor.host || "Configured" : "Not set"
                    }
                  />
                  <StackStatusRow
                    label="Geo GDPR Consent"
                    ok
                    detail={stack.geoConsentMode === "eea_only" ? "EEA/UK opt-in" : "Global opt-in"}
                  />
                  <StackStatusRow
                    label="Action Gate Timers"
                    ok
                    detail={`Renew ${stack.gateSeconds.renew}s · MP4 ${stack.gateSeconds.export}s`}
                  />
                  <StackStatusRow
                    label="In-Stream Video Ads"
                    ok={Boolean(stack.playerAds && stack.playerAds.mode !== "off")}
                    detail={
                      stack.playerAds && stack.playerAds.mode !== "off"
                        ? `${stack.playerAds.mode.toUpperCase()} · Skip ${stack.playerAds.skipSeconds}s · ${stack.playerAds.cooldownMinutes}m cap${stack.playerAds.midrollMinutes > 0 ? ` · Mid ${stack.playerAds.midrollMinutes}m` : ""}`
                        : "Off"
                    }
                  />
                  <StackStatusRow
                    label="Adsterra Live API"
                    ok={Boolean(data?.adsterraConnected && !data?.adsterraError)}
                    detail={data?.adsterraConnected ? "Connected" : "Token unset"}
                  />
                  <StackStatusRow
                    label="International SEO"
                    ok={Boolean(
                      stack.seo?.googleVerificationConfigured && stack.seo?.indexNowConfigured,
                    )}
                    detail={`GSC ${stack.seo?.googleVerificationConfigured ? "ON" : "—"} · IndexNow ${stack.seo?.indexNowConfigured ? "ON" : "—"}`}
                  />
                </div>
              ) : (
                <div className="sk-shimmer h-40 rounded bg-surface-2" />
              )}

              {/* PayPal Payout Progress Bar */}
              {data ? (
                <div className="space-y-1.5 rounded-xl border border-border-subtle bg-surface-2/60 p-3.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-foreground">PayPal Payout Threshold</span>
                    <span className="font-mono tabular-nums text-muted-foreground">
                      {fmtUsdSmart(data.summary.totalRevenue)} / ${data.payoutThresholdUsd}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label="PayPal payout threshold progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(data.summary.payoutProgressPct)}
                    className="h-2 w-full overflow-hidden rounded-full bg-background"
                  >
                    <div
                      style={{
                        width: `${Math.min(100, Math.max(0, data.summary.payoutProgressPct))}%`,
                      }}
                      className="h-full rounded-full bg-gradient-to-r from-cobalt via-primary-fill/85 to-primary-fill transition-[width] duration-300"
                    />
                  </div>
                </div>
              ) : null}

              {/* Partner Portals */}
              <div className="space-y-1.5 border-t border-border-subtle pt-3">
                <div className="data-label">Partner Portals</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-1">
                  <Button asChild size="sm" variant="outline" className="justify-between text-xs">
                    <a
                      href="https://publishers.adsterra.com/stats"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                        Adsterra Statistics & Payouts
                      </span>
                      <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </a>
                  </Button>
                  <Button asChild size="sm" variant="outline" className="justify-between text-xs">
                    <a
                      href="https://klap.getrewardful.com/"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <DollarSign className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                        Klap Affiliate (30% Recurring)
                      </span>
                      <ExternalLink className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                    </a>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={indexNowBusy || !stack?.seo?.indexNowConfigured}
                    onClick={() => void handlePingIndexNow()}
                    title={
                      stack?.seo?.indexNowConfigured
                        ? "Push all 11 localized URLs + legal pages to Bing, Naver, Yandex & Seznam"
                        : "Set SEO_INDEXNOW_KEY in Cloudflare Worker variables to enable instant IndexNow pings"
                    }
                    className="justify-between text-xs"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Send className="h-3.5 w-3.5 text-signal" aria-hidden="true" />
                      {indexNowBusy ? "Submitting to IndexNow…" : "Ping IndexNow (11 Locales)"}
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {stack?.seo?.indexNowConfigured ? "Ready" : "Key unset"}
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          </section>
        </div>

        {/* Row 3: Placement Breakdown + Top Countries Breakdown */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <section className="panel overflow-hidden">
            <PanelHeader
              eyebrow="Format Performance"
              title="Revenue by Ad Unit"
              action={
                <span className="inline-flex items-center gap-1 data-label">
                  <Layers className="h-3 w-3" aria-hidden="true" />
                  {data?.byPlacement.length ?? 0} units
                </span>
              }
            />
            <div className="p-4 sm:p-5">
              {initialLoading ? (
                <div className="sk-shimmer h-40 rounded bg-surface-2" />
              ) : !data || data.byPlacement.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {data?.adsterraConnected
                    ? "No placement impressions yet in this window."
                    : "Connect ADS_ADSTERRA_API_TOKEN to compare Native Banner vs Display Banner eCPM."}
                </p>
              ) : (
                <div className="space-y-3.5">
                  {data.byPlacement.map((p) => {
                    const barPct =
                      p.revenue > 0
                        ? Math.max(4, (p.revenue / maxPlacementRev) * 100)
                        : Math.max(4, (p.impressions / maxPlacementImp) * 100);
                    return (
                      <div key={p.id} className="space-y-1.5">
                        <div className="flex items-baseline justify-between gap-2 text-xs">
                          <span className="truncate font-medium text-foreground">{p.title}</span>
                          <span className="shrink-0 font-mono font-semibold tabular-nums text-success">
                            {fmtUsdSmart(p.revenue)}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
                          <div
                            style={{ width: `${Math.min(100, barPct)}%` }}
                            className="h-full rounded-full bg-gradient-to-r from-primary-fill/65 to-primary-fill"
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
                          <span>{p.impressions.toLocaleString("en-US")} impr</span>
                          <span>
                            {p.clicks.toLocaleString("en-US")} clicks ({p.ctr.toFixed(2)}%)
                          </span>
                          <span>eCPM {fmtUsd(p.cpm, 2, 3)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          <section className="panel overflow-hidden">
            <PanelHeader
              eyebrow="GEO Optimization"
              title="Top Countries by Revenue"
              action={
                <span className="inline-flex items-center gap-1 data-label">
                  <Globe className="h-3 w-3" aria-hidden="true" />
                  Top {data?.byCountry.length ?? 0}
                </span>
              }
            />
            <div className="p-4 sm:p-5">
              {initialLoading ? (
                <div className="sk-shimmer h-40 rounded bg-surface-2" />
              ) : !data || data.byCountry.length === 0 ? (
                <p className="py-8 text-center text-xs text-muted-foreground">
                  {data?.adsterraConnected
                    ? "No country traffic recorded yet in this window."
                    : "Connect ADS_ADSTERRA_API_TOKEN to see Tier-1 vs Tier-2 GEO eCPM breakdown."}
                </p>
              ) : (
                <div className="space-y-3">
                  {data.byCountry.map((c) => {
                    const barPct =
                      c.revenue > 0
                        ? Math.max(4, (c.revenue / maxCountryRev) * 100)
                        : Math.max(4, (c.impressions / maxCountryImp) * 100);
                    return (
                      <div key={c.country} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex items-center gap-2">
                            <span className="inline-flex w-8 justify-center rounded-md border border-cobalt-border bg-cobalt-soft px-1.5 py-0.5 font-mono text-[10px] font-semibold text-cobalt-text">
                              {c.country}
                            </span>
                            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                              {c.impressions.toLocaleString("en-US")} impr · eCPM{" "}
                              {fmtUsd(c.cpm, 2, 3)}
                            </span>
                          </div>
                          <span className="shrink-0 font-mono font-semibold tabular-nums text-success">
                            {fmtUsdSmart(c.revenue)}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
                          <div
                            style={{ width: `${Math.min(100, barPct)}%` }}
                            className="h-full rounded-full bg-gradient-to-r from-cobalt to-chart-2"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}

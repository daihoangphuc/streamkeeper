import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowUpRight,
  Ban,
  CreditCard,
  DollarSign,
  Film,
  HardDrive,
  Radio,
  TrendingUp,
  Users as UsersIcon,
} from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { Topbar } from "@/components/app-shell";
import { AdminGuard } from "@/components/admin-guard";
import {
  AdminRefundDialog,
  type AdminRefundTarget,
} from "@/components/billing/admin-refund-dialog";
import { ApiHealthChip } from "@/components/health-status";
import { LoadError } from "@/components/load-error";
import { ArchiveTrend, TREND_DAYS, TrendLegend } from "@/components/overview/archive-trend";
import { ByTarget } from "@/components/overview/by-target";
import { Kpi, PanelHeader } from "@/components/overview/kpi";
import { OverviewLatestRecordings } from "@/components/overview/overview-latest-recordings";
import { OverviewLivePanels } from "@/components/overview/overview-live-panels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useLiveOverrides } from "@/hooks/use-live-events";
import { api, describeApiError } from "@/lib/api-client";
import type { ArchiveStorageOut, RecordingOut, SessionOut, TargetOut } from "@/lib/api-types";
import { fmtBytes, fmtDuration } from "@/lib/format";
import { useLang, useT } from "@/lib/i18n";
import { patchBillingOrderRefundedInCache, type OverviewLiveData } from "@/lib/live-cache-patch";
import { qk, useRepoQuery, useTargets } from "@/lib/queries";
import { useCurrentUser } from "@/lib/use-current-user";
import { indexBy } from "@/lib/recording-display";
import {
  getAdminBillingSummary,
  refundAdminBillingOrder,
  type AdminBillingOrderDto,
  type AdminBillingSummaryResponse,
  type AdminRefundPayload,
} from "@/lib/repositories/billing";
import { recordingsRepository } from "@/lib/repositories/recordings";

function DashboardGuard() {
  return (
    <AdminGuard>
      <DashboardPage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/dashboard")({
  head: () => ({
    meta: [
      { title: "Overview — StreamKeeper" },
      {
        name: "description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
      { property: "og:title", content: "Overview — StreamKeeper" },
      {
        property: "og:description",
        content: "Live signal, active recordings, and archive throughput at a glance.",
      },
    ],
  }),
  component: DashboardGuard,
});

/** Number of records for "latest" panels — NOT used for storage KPIs. */
const OVERVIEW_RECORDINGS_LIMIT = 50;

/** JS getTimezoneOffset() at each local midnight: oldest day → tomorrow. */
function viewerDayOffsets(days: number): number[] {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const offsets: number[] = [];
  for (let i = days - 1; i >= -1; i -= 1) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    offsets.push(d.getTimezoneOffset());
  }
  return offsets;
}

function fmtUsdCents(cents: number): string {
  const dollars = (cents || 0) / 100;
  return `$${dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const ORDER_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

function fmtOrderShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return ORDER_DATE_FMT.format(d);
}

const EMPTY_TARGETS: TargetOut[] = [];
const EMPTY_SESSIONS: SessionOut[] = [];
const EMPTY_RECORDINGS: RecordingOut[] = [];

/**
 * Isolated subscriber for live-status SSE overrides so live/offline frames
 * only update the two live KPI cards instead of re-rendering charts, billing
 * tables, or recent recordings.
 */
const LiveStatusKpis = memo(function LiveStatusKpis({
  targets,
  liveData,
  initialLoading,
}: {
  targets: TargetOut[];
  liveData: OverviewLiveData | null;
  initialLoading: boolean;
}) {
  const tr = useT();
  const liveOverrides = useLiveOverrides();

  const { liveCount, recordingCount } = useMemo(() => {
    const liveTargetsCount = targets.filter((t) => liveOverrides[t.id] ?? t.is_live).length;
    const hasOverrides = Object.keys(liveOverrides).length > 0;
    const nextLiveCount = hasOverrides
      ? liveTargetsCount
      : (liveData?.liveCount ?? liveTargetsCount);
    const nextRecordingCount =
      liveData?.recordingCount ??
      (liveData?.sessions ?? EMPTY_SESSIONS).filter((s) => s.status === "recording").length;
    return { liveCount: nextLiveCount, recordingCount: nextRecordingCount };
  }, [targets, liveData, liveOverrides]);

  return (
    <>
      <Kpi
        featured
        icon={<Radio className="h-4 w-4" aria-hidden="true" />}
        label={tr("overview.liveNow")}
        value={initialLoading ? "—" : String(liveCount)}
        accent="live"
        note={tr("overview.liveNow.note").replace("{n}", String(targets.length))}
        hint={tr("overview.liveNow.hint")}
        link={{ to: "/targets", search: { status: "live" } }}
      />
      <Kpi
        icon={<Activity className="h-4 w-4" aria-hidden="true" />}
        label={tr("overview.recording")}
        value={initialLoading ? "—" : String(recordingCount)}
        accent="record"
        note={tr("overview.recording.note")
          .replace("{n}", String(targets.length))
          .replace("{l}", String(liveCount))}
        hint={tr("overview.recording.hint")}
        link={{ to: "/targets", search: { status: "live" } }}
      />
    </>
  );
});

const BillingKpisSection = memo(function BillingKpisSection({
  initialLoading,
  billingSummary,
}: {
  initialLoading: boolean;
  billingSummary: AdminBillingSummaryResponse | null;
}) {
  if (!initialLoading && !billingSummary) return null;
  const recentOrdersCount = billingSummary?.recent_orders?.length ?? 0;
  const billingUsers = billingSummary?.users;
  return (
    <section
      aria-label="Revenue and subscriptions"
      className="grid grid-cols-2 gap-3 lg:grid-cols-4"
    >
      <Kpi
        featured
        icon={<DollarSign className="h-4 w-4" aria-hidden="true" />}
        label="Net Revenue (USD)"
        value={billingSummary ? fmtUsdCents(billingSummary.net_revenue_usd_cents) : "—"}
        accent="success"
        note={
          billingSummary
            ? `30d: ${fmtUsdCents(billingSummary.revenue_30d_usd_cents)} · Refunded: ${fmtUsdCents(billingSummary.refunded_usd_cents)}`
            : "…"
        }
        link={recentOrdersCount > 0 ? { hash: "recent-transactions" } : { to: "/revenue" }}
      />
      <Kpi
        icon={<TrendingUp className="h-4 w-4" aria-hidden="true" />}
        label="Estimated MRR"
        value={billingSummary ? `${fmtUsdCents(billingSummary.mrr_estimate_usd_cents)}/mo` : "—"}
        accent="signal"
        note={
          billingUsers
            ? `${billingUsers.pro_users} Pro · ${billingUsers.studio_users} active Studio`
            : "…"
        }
        link={
          billingUsers && billingUsers.pro_users > 0
            ? { to: "/users", search: { plan: "pro" } }
            : billingUsers && billingUsers.studio_users > 0
              ? { to: "/users", search: { plan: "studio" } }
              : { to: "/users" }
        }
      />
      <Kpi
        icon={<UsersIcon className="h-4 w-4" aria-hidden="true" />}
        label="Total Users"
        value={billingUsers ? String(billingUsers.total_users) : "—"}
        accent="live"
        note={
          billingUsers
            ? `${billingUsers.free_users} Free · ${billingUsers.pro_users + billingUsers.studio_users} Paid · ${billingUsers.admin_users} Admin`
            : "…"
        }
        link={{ to: "/users" }}
      />
      <Kpi
        icon={<CreditCard className="h-4 w-4" aria-hidden="true" />}
        label="Payment Orders"
        value={billingSummary ? String(billingSummary.paid_orders_count ?? 0) : "—"}
        accent="record"
        note={
          billingSummary
            ? `${billingSummary.pending_orders_count ?? 0} pending · ${billingSummary.refunded_orders_count ?? 0} refunded · ${billingSummary.cancelled_orders_count ?? 0} cancelled`
            : "…"
        }
        link={recentOrdersCount > 0 ? { hash: "recent-transactions" } : { to: "/users" }}
      />
    </section>
  );
});

const RecentTransactionsSection = memo(function RecentTransactionsSection({
  orders,
  onSelectRefund,
}: {
  orders: AdminBillingOrderDto[];
  onSelectRefund: (ord: AdminBillingOrderDto) => void;
}) {
  if (orders.length === 0) return null;
  return (
    <section id="recent-transactions" className="panel scroll-mt-20 overflow-hidden">
      <PanelHeader
        eyebrow="Polar.sh Billing"
        title={`Recent Transactions (${orders.length})`}
        action={
          <Button asChild size="xs" variant="outline">
            <Link to="/users">Manage users</Link>
          </Button>
        }
      />
      <div className="scroll-x">
        <table className="w-full min-w-[680px] text-left text-xs">
          <caption className="sr-only">Recent billing orders</caption>
          <thead>
            <tr className="border-b border-border-subtle bg-surface-2/80 text-[11px] text-muted-foreground">
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Order
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Customer
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Plan
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Amount
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Status
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 font-semibold">
                Date
              </th>
              <th scope="col" className="whitespace-nowrap px-4 py-3 text-right font-semibold">
                Action
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {orders.slice(0, 10).map((ord) => (
              <tr key={ord.id} className="transition-colors hover:bg-surface-2/55">
                <td className="px-4 py-3 font-mono font-semibold text-foreground">
                  {ord.order_code}
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Link
                      to="/users/$id"
                      params={{ id: ord.user_id }}
                      title={`Inspect ${ord.user_email}`}
                      className="group inline-flex max-w-[220px] items-center gap-1 font-medium text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="truncate">{ord.user_email}</span>
                      <ArrowUpRight
                        className="h-3 w-3 shrink-0 opacity-50 transition-opacity group-hover:opacity-100"
                        aria-hidden="true"
                      />
                    </Link>
                    {ord.risk_flags.map((flag) => (
                      <Badge
                        key={flag}
                        variant="outline"
                        className="border-destructive/40 bg-destructive/10 px-1.5 py-0 text-[10px] text-destructive"
                      >
                        {flag === "suspended"
                          ? "Suspended"
                          : flag === "multiple_refunds"
                            ? "Multi-refund"
                            : "Checkout spam"}
                      </Badge>
                    ))}
                  </div>
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-mono uppercase text-muted-foreground">
                  {ord.plan_tier === "pro" || ord.plan_tier === "studio" ? (
                    <Link
                      to="/users"
                      search={{ plan: ord.plan_tier }}
                      className="underline-offset-2 transition-colors hover:text-foreground hover:underline"
                    >
                      {ord.plan_tier} ({ord.duration_days}d)
                    </Link>
                  ) : (
                    <>
                      {ord.plan_tier} ({ord.duration_days}d)
                    </>
                  )}
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-mono font-semibold tabular-nums text-foreground">
                  {(ord.currency || "USD").toUpperCase() === "USD"
                    ? fmtUsdCents(ord.amount_cents || ord.amount_vnd)
                    : `${ord.amount_vnd.toLocaleString("en-US")} ${(ord.currency || "USD").toUpperCase()}`}
                </td>
                <td className="whitespace-nowrap px-4 py-3">
                  <span
                    className={
                      ord.status === "paid"
                        ? "inline-flex rounded-full border border-status-live-border bg-status-live-soft px-2.5 py-0.5 text-[11px] font-semibold text-status-live-text"
                        : ord.status === "refunded"
                          ? "inline-flex rounded-full border border-destructive/30 bg-destructive/12 px-2.5 py-0.5 text-[11px] font-semibold text-destructive"
                          : ord.status === "pending"
                            ? "inline-flex rounded-full border border-warn/30 bg-warn/12 px-2.5 py-0.5 text-[11px] font-semibold text-warn"
                            : "inline-flex rounded-full border border-border-subtle bg-surface-2 px-2.5 py-0.5 text-[11px] text-muted-foreground"
                    }
                  >
                    {ord.status === "paid"
                      ? "Paid"
                      : ord.status === "refunded"
                        ? "Refunded"
                        : ord.status === "pending"
                          ? "Pending"
                          : ord.status === "cancelled"
                            ? "Cancelled"
                            : "Expired"}
                  </span>
                </td>
                <td className="whitespace-nowrap px-4 py-3 font-mono tabular-nums text-muted-foreground">
                  {fmtOrderShortDate(ord.paid_at || ord.created_at)}
                </td>
                <td className="whitespace-nowrap px-4 py-3 text-right">
                  {ord.status === "paid" ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="border-destructive/35 text-destructive hover:bg-destructive/10"
                      onClick={() => onSelectRefund(ord)}
                    >
                      <Ban className="h-3 w-3" aria-hidden="true" />
                      Refund / Revoke
                    </Button>
                  ) : (
                    <span className="text-muted-foreground/60">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
});

function DashboardPage() {
  const tr = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [refundOrder, setRefundOrder] = useState<AdminBillingOrderDto | null>(null);

  // Owner/admin thấy toàn hệ thống; thành viên thường chỉ thấy target của mình.
  // Dashboard nằm sau AdminGuard nên `isAdmin` luôn đã loaded khi đến đây (cùng
  // query key với AdminGuard, không gọi lại mạng). Dùng isAdmin (không chỉ role)
  // để cả tài khoản trong ADMIN_EMAILS cũng nhận scope=all như backend.
  const { isAdmin } = useCurrentUser();
  const overviewScope = isAdmin ? ("all" as const) : ("mine" as const);

  // Split overview into independent granular queries so live SSE updates,
  // recording deletions, storage aggregates, and billing mutations only
  // update their own panel instead of re-fetching and re-rendering the page.
  const targetsQuery = useTargets(overviewScope);

  const liveQuery = useRepoQuery<OverviewLiveData>(qk.overviewLive(), async () => {
    const [sessions, snapshot] = await Promise.all([
      api
        .get<SessionOut[]>("/api/v1/sessions", { query: { limit: 50, scope: overviewScope } })
        .then((res) => res.data)
        .catch(() => [] as SessionOut[]),
      api
        .get<{ live_count: number; recording_count: number }>("/api/v1/overview/snapshot", {
          query: { scope: overviewScope },
        })
        .then((res) => res.data),
    ]);
    return {
      sessions,
      liveCount: snapshot.live_count,
      recordingCount: snapshot.recording_count,
    };
  });

  const recordingsQuery = useRepoQuery<RecordingOut[]>(
    qk.overviewRecordings(OVERVIEW_RECORDINGS_LIMIT),
    () =>
      recordingsRepository.list({
        limit: OVERVIEW_RECORDINGS_LIMIT,
        scope: overviewScope,
      }),
  );

  const storageQuery = useRepoQuery<ArchiveStorageOut | null>(qk.overviewStorage(TREND_DAYS), () =>
    api
      .get<ArchiveStorageOut>("/api/v1/overview/storage", {
        query: {
          days: TREND_DAYS,
          tz_offsets_minutes: viewerDayOffsets(TREND_DAYS),
          scope: overviewScope,
        },
      })
      .then((res) => res.data)
      .catch(() => null),
  );

  const billingQuery = useRepoQuery<AdminBillingSummaryResponse | null>(qk.overviewBilling(), () =>
    getAdminBillingSummary().catch(() => null),
  );

  const refundMutation = useMutation({
    mutationFn: ({ orderCode, payload }: { orderCode: string; payload: AdminRefundPayload }) =>
      refundAdminBillingOrder(orderCode, payload),
    onSuccess: (res, variables) => {
      setRefundOrder(null);
      toast.success(res.message);
      patchBillingOrderRefundedInCache(queryClient, variables.orderCode);
      void queryClient.invalidateQueries({ queryKey: qk.overviewBilling() });
      void queryClient.invalidateQueries({ queryKey: qk.users() });
      void queryClient.invalidateQueries({ queryKey: qk.targets() });
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const targets = targetsQuery.data ?? EMPTY_TARGETS;
  const sessions = liveQuery.data?.sessions ?? EMPTY_SESSIONS;
  const recordings = recordingsQuery.data ?? EMPTY_RECORDINGS;
  const storageStats = storageQuery.data ?? null;
  const billingSummary = billingQuery.data ?? null;

  const primaryError = targetsQuery.error ?? liveQuery.error ?? recordingsQuery.error;
  const { refetch: refetchTargets } = targetsQuery;
  const { refetch: refetchLive } = liveQuery;
  const { refetch: refetchRecordings } = recordingsQuery;
  const { refetch: refetchStorage } = storageQuery;
  const { refetch: refetchBilling } = billingQuery;
  const refetchPrimary = useCallback(() => {
    refetchTargets();
    refetchLive();
    refetchRecordings();
    refetchStorage();
    refetchBilling();
  }, [refetchTargets, refetchLive, refetchRecordings, refetchStorage, refetchBilling]);

  const pausedCount = useMemo(() => targets.filter((t) => t.status === "paused").length, [targets]);
  const targetById = useMemo(() => indexBy(targets, (t) => t.id), [targets]);

  const { activeSessions, sessionByTarget } = useMemo(() => {
    const nextActive = sessions.filter(
      (s) => s.status === "recording" || s.status === "pending" || s.status === "claimed",
    );
    return {
      activeSessions: nextActive,
      sessionByTarget: indexBy(nextActive, (s) => s.target_id),
    };
  }, [sessions]);

  const targetByRecording = useMemo(() => {
    const sessById = indexBy(sessions, (s) => s.id);
    const map = new Map<string, TargetOut>();
    for (const r of recordings) {
      const tid = r.target_id ?? sessById.get(r.session_id)?.target_id;
      const target = tid ? targetById.get(tid) : undefined;
      if (target) map.set(r.id, target);
    }
    return map;
  }, [recordings, sessions, targetById]);

  const refundTarget: AdminRefundTarget | null = refundOrder
    ? {
        userEmail: refundOrder.user_email,
        orderCode: refundOrder.order_code,
        planTier: refundOrder.plan_tier,
        amountLabel:
          (refundOrder.currency || "USD").toUpperCase() === "USD"
            ? fmtUsdCents(refundOrder.amount_cents || refundOrder.amount_vnd)
            : `${refundOrder.amount_vnd.toLocaleString("en-US")} ${(refundOrder.currency || "USD").toUpperCase()}`,
        hasPaidOrder: refundOrder.status === "paid",
      }
    : null;

  const handleSelectRange = useCallback(
    ({ from, to }: { from: string; to: string }) => {
      void navigate({ to: "/recordings", search: { from, to } });
    },
    [navigate],
  );

  const liveInitialLoading = targetsQuery.initialLoading && liveQuery.initialLoading;

  return (
    <>
      <Topbar
        title={tr("app.overview")}
        subtitle={primaryError ? tr("common.error") : tr("overview.subtitle")}
        actions={
          <>
            <ApiHealthChip />
            <Button asChild size="sm" variant="outline">
              <Link to="/revenue">
                <DollarSign className="h-3.5 w-3.5" aria-hidden="true" /> Ad Revenue
              </Link>
            </Button>
            <Button asChild size="sm">
              <Link to="/targets">
                <Radio className="h-3.5 w-3.5" aria-hidden="true" /> {tr("overview.addTarget")}
              </Link>
            </Button>
          </>
        }
      />

      <div className="page-container">
        {primaryError ? (
          <div className="panel">
            <LoadError error={primaryError} onRetry={refetchPrimary} />
          </div>
        ) : null}

        <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <LiveStatusKpis
            targets={targets}
            liveData={liveQuery.data}
            initialLoading={liveInitialLoading}
          />
          <Kpi
            icon={<HardDrive className="h-4 w-4" aria-hidden="true" />}
            label={tr("overview.archive")}
            value={
              storageQuery.initialLoading || !storageStats
                ? "—"
                : fmtBytes(storageStats.storage_bytes)
            }
            accent="signal"
            note={
              storageQuery.initialLoading
                ? "…"
                : !storageStats
                  ? tr("overview.trend.unavailable")
                  : tr("overview.archiveNote")
                      .replace("{n}", String(storageStats.storage_count))
                      .replace("{d}", fmtDuration(storageStats.storage_duration_seconds))
            }
            hint={tr("overview.archive.hint")}
            link={{ to: "/recordings" }}
          />
          <Kpi
            icon={<Film className="h-4 w-4" aria-hidden="true" />}
            label={tr("overview.pausedTargets")}
            value={targetsQuery.initialLoading ? "—" : String(pausedCount)}
            accent="success"
            note={tr("overview.pausedTargets.note")}
            link={{ to: "/targets", search: { status: "paused" } }}
          />
        </section>

        {/* Revenue, Subscriptions & User Metrics (Admin) */}
        <BillingKpisSection
          initialLoading={billingQuery.initialLoading}
          billingSummary={billingSummary}
        />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <section className="panel lg:col-span-2">
            <PanelHeader
              eyebrow={`${TREND_DAYS} days`}
              title={tr("overview.trend.title")}
              action={<TrendLegend lang={lang} />}
            />
            <div className="p-4 sm:p-5">
              {storageQuery.initialLoading ? (
                <div className="sk-shimmer h-56 rounded bg-surface-2" />
              ) : !storageStats ? (
                <div className="py-12 text-center text-xs text-muted-foreground">
                  {tr("overview.trend.unavailable")}
                </div>
              ) : (
                <ArchiveTrend days={storageStats.days} onSelectRange={handleSelectRange} />
              )}
            </div>
          </section>

          <section className="panel">
            <PanelHeader
              eyebrow="All-time"
              title={tr("overview.trend.byTarget").replace(
                "{n}",
                String(storageStats?.storage_count ?? recordings.length),
              )}
              action={
                <Link
                  to="/recordings"
                  className="text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  All recordings
                </Link>
              }
            />
            <div className="space-y-3 p-4 sm:p-5">
              {storageQuery.initialLoading && recordingsQuery.initialLoading ? (
                Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="sk-shimmer h-8 rounded bg-surface-2" />
                ))
              ) : (
                <ByTarget
                  recordings={recordings}
                  targetByRecording={targetByRecording}
                  topTargets={storageStats?.top_targets}
                  targets={targets}
                />
              )}
            </div>
          </section>
        </div>

        {/* Recent Billing Transactions & Refund Controls */}
        <RecentTransactionsSection
          orders={billingSummary?.recent_orders ?? []}
          onSelectRefund={setRefundOrder}
        />

        <div className="cv-section">
          <OverviewLivePanels
            initialLoading={liveInitialLoading}
            targets={targets}
            sessionByTarget={sessionByTarget}
            activeSessions={activeSessions}
            targetById={targetById}
          />
        </div>

        <div className="cv-section">
          <OverviewLatestRecordings
            initialLoading={recordingsQuery.initialLoading}
            recordings={recordings}
            targetByRecording={targetByRecording}
          />
        </div>
      </div>

      <AdminRefundDialog
        target={refundTarget}
        open={Boolean(refundOrder)}
        onOpenChange={(open) => !open && setRefundOrder(null)}
        lang={lang}
        loading={refundMutation.isPending}
        onSubmit={(payload) => {
          if (!refundOrder) return;
          refundMutation.mutate({ orderCode: refundOrder.order_code, payload });
        }}
      />
    </>
  );
}

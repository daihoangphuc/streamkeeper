import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  CreditCard,
  Crown,
  ExternalLink,
  Loader2,
  Radio,
  ShieldCheck,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { PublicPageShell } from "@/components/public-page-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, describeApiError } from "@/lib/api-error";
import { fmtDate } from "@/lib/format";
import {
  getIntlLocale,
  getLang,
  interpolate,
  translate,
  useLang,
  useLocaleBundle,
} from "@/lib/i18n";
import { enPricing, PRICING_LOADERS, type PricingCopy } from "@/lib/i18n/pricing/index";
import { getLocalizedLandingPath } from "@/lib/seo-locales";
import { qk } from "@/lib/queries";
import {
  cancelBillingOrder,
  createBillingOrder,
  createBillingPortalSession,
  getBillingOrder,
  getBillingPlans,
  listMyBillingOrders,
  type BillingCycle,
  type BillingPlanId,
  type PaidPlanId,
  type PaymentOrderDto,
} from "@/lib/repositories/billing";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

type PricingSearch = {
  cycle?: BillingCycle;
  checkout?: string;
  order?: string;
};

const VALID_CYCLES: readonly BillingCycle[] = ["monthly", "quarterly", "yearly"];

function notifyToast(kind: "success" | "error" | "info", message: string) {
  void import("sonner").then(({ toast }) => toast[kind](message));
}

function isSafeBillingRedirectUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return parsed.toString();
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function formatPlanName(tier: string, copy: PricingCopy): string {
  const norm = tier.toLowerCase();
  if (norm === "studio") return copy.tiers.studio.name;
  if (norm === "pro") return copy.tiers.pro.name;
  if (norm === "unlimited") return translate("plan.unlimited");
  if (norm === "expired") return copy.expiredBadge;
  return copy.tiers.free.name;
}

function formatOrderStatus(status: string, copy: PricingCopy): string {
  switch (status) {
    case "paid":
      return copy.orderStatus.paid;
    case "pending":
      return copy.orderStatus.pending;
    case "expired":
      return copy.orderStatus.expired;
    case "refunded":
      return copy.orderStatus.refunded;
    case "cancelled":
      return copy.orderStatus.cancelled;
    default:
      return status;
  }
}

export const Route = createFileRoute("/pricing")({
  validateSearch: (search: Record<string, unknown>): PricingSearch => {
    const out: PricingSearch = {};
    if (
      typeof search.cycle === "string" &&
      (VALID_CYCLES as readonly string[]).includes(search.cycle) &&
      search.cycle !== "monthly"
    ) {
      out.cycle = search.cycle as BillingCycle;
    }
    if (typeof search.checkout === "string" && search.checkout.trim()) {
      out.checkout = search.checkout.trim();
    }
    if (typeof search.order === "string" && search.order.trim()) {
      out.order = search.order.trim().toUpperCase();
    }
    return out;
  },
  head: () => ({
    meta: [
      { title: "Pricing — StreamKeeper" },
      {
        name: "description",
        content:
          "Transparent USD plans powered by Polar for automated 24/7 livestream recording and MP4 archival.",
      },
      { property: "og:title", content: "Pricing — StreamKeeper" },
      {
        property: "og:description",
        content:
          "Transparent USD plans powered by Polar for automated 24/7 livestream recording and MP4 archival.",
      },
    ],
  }),
  component: PricingPage,
});

const FALLBACK_PRICES_USD_CENTS: Record<BillingPlanId, Record<BillingCycle, number>> = {
  free: { monthly: 0, quarterly: 0, yearly: 0 },
  pro: { monthly: 599, quarterly: 1499, yearly: 4999 },
  studio: { monthly: 1499, quarterly: 3799, yearly: 12999 },
};

function formatUsdCents(cents: number): string {
  if (cents <= 0) return "$0";
  const dollars = cents / 100;
  const locale = getIntlLocale(getLang());
  return Number.isInteger(dollars)
    ? `$${dollars.toLocaleString(locale)}`
    : `$${dollars.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatOrderAmount(order: PaymentOrderDto): string {
  const currency = (order.currency || "USD").toUpperCase();
  if (currency !== "USD") {
    return `${new Intl.NumberFormat(getIntlLocale(getLang())).format(order.amount_vnd)} ${currency}`;
  }
  return formatUsdCents(order.amount_cents || order.amount_vnd);
}

function getMonthlyEquivalentCents(cents: number, cycle: BillingCycle): number {
  if (cents <= 0) return 0;
  if (cycle === "quarterly") return Math.round(cents / 3);
  if (cycle === "yearly") return Math.round(cents / 12);
  return cents;
}

function PricingPage() {
  const lang = useLang();
  const copy = useLocaleBundle("pricing", PRICING_LOADERS, enPricing);
  const navigate = useNavigate();
  const routeNavigate = Route.useNavigate();
  const routeSearch = Route.useSearch();
  const queryClient = useQueryClient();
  const isAuthenticated = usePublicAuthState();
  const currentUser = useCurrentUser({ enabled: isAuthenticated });
  const { canAccessPricingPage, isAdminPreview, billingMode, visibilityResolved } =
    useBillingVisibility();

  const [cycle, setCycle] = useState<BillingCycle>(routeSearch.cycle ?? "monthly");
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const paidToastCodeRef = useRef<string | null>(null);

  useEffect(() => {
    if (!visibilityResolved || canAccessPricingPage) return;
    const homePath = getLocalizedLandingPath(lang);
    void navigate({ to: (isAuthenticated ? "/targets" : homePath) as "/", replace: true });
  }, [visibilityResolved, canAccessPricingPage, isAuthenticated, lang, navigate]);

  const returningOrderCode =
    routeSearch.checkout === "success" && routeSearch.order ? routeSearch.order : null;

  const plansQuery = useQuery({
    queryKey: ["billing", "plans"],
    queryFn: ({ signal }) => getBillingPlans(signal),
    enabled: canAccessPricingPage,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const myOrdersQuery = useQuery({
    queryKey: ["billing", "orders", "me"],
    queryFn: ({ signal }) => listMyBillingOrders(signal),
    enabled: canAccessPricingPage && isAuthenticated,
    staleTime: 30_000,
    retry: 1,
  });

  const returnOrderQuery = useQuery({
    queryKey: ["billing", "order", returningOrderCode],
    queryFn: ({ signal }) => getBillingOrder(returningOrderCode!, signal),
    enabled: Boolean(canAccessPricingPage && isAuthenticated && returningOrderCode),
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 2500 : false),
    refetchIntervalInBackground: false,
    retry: 1,
  });

  useEffect(() => {
    const order = returnOrderQuery.data;
    if (!order || order.status !== "paid") return;
    if (paidToastCodeRef.current === order.order_code) return;
    paidToastCodeRef.current = order.order_code;
    notifyToast(
      "success",
      interpolate(copy.toastPaidConfirmed, { plan: formatPlanName(order.plan_tier, copy) }),
    );
    void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
    void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
  }, [returnOrderQuery.data, queryClient, copy]);

  const openPortalMutation = useMutation({
    mutationFn: () => createBillingPortalSession(),
    onSuccess: (res) => {
      const safeUrl = isSafeBillingRedirectUrl(res.portal_url);
      if (safeUrl) {
        window.location.assign(safeUrl);
        return;
      }
      notifyToast("error", copy.toastPortalError);
    },
    onError: (err) => {
      notifyToast("error", describeApiError(err).message);
    },
  });

  const cancelOrderMutation = useMutation({
    mutationFn: (orderCode: string) => cancelBillingOrder(orderCode),
    onSuccess: (order) => {
      void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
      notifyToast("success", interpolate(copy.toastOrderCancelled, { code: order.order_code }));
    },
    onError: (err) => {
      notifyToast("error", describeApiError(err).message);
    },
  });

  const createOrderMutation = useMutation({
    mutationFn: (planTier: PaidPlanId) =>
      createBillingOrder({
        plan_tier: planTier,
        billing_cycle: cycle,
        provider: "polar",
      }),
    onSuccess: (order) => {
      void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
      const safeUrl = isSafeBillingRedirectUrl(order.checkout_url);
      if (safeUrl) {
        window.location.assign(safeUrl);
        return;
      }
      notifyToast("error", copy.toastCheckoutError);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        openPortalMutation.mutate();
        return;
      }
      notifyToast("error", describeApiError(err).message);
    },
  });

  const priceMap: Record<BillingPlanId, Record<BillingCycle, number>> = {
    free: FALLBACK_PRICES_USD_CENTS.free,
    pro: FALLBACK_PRICES_USD_CENTS.pro,
    studio: FALLBACK_PRICES_USD_CENTS.studio,
  };
  if (plansQuery.data?.plans) {
    for (const p of plansQuery.data.plans) {
      if (p.id in priceMap && p.prices_usd_cents) {
        priceMap[p.id] = p.prices_usd_cents;
      }
    }
  }

  const activePlanTier = isAuthenticated ? currentUser.planTier : null;
  const isAdminAccount = Boolean(
    isAuthenticated && (currentUser.isAdmin || currentUser.planTier === "unlimited"),
  );
  const isSuspendedAccount = Boolean(isAuthenticated && currentUser.isSuspended && !isAdminAccount);
  const polarConfigured = plansQuery.data ? plansQuery.data.polar_configured : true;
  const isPaidPlanActive = Boolean(
    isAuthenticated &&
    !isAdminAccount &&
    (currentUser.planTier === "pro" || currentUser.planTier === "studio") &&
    (!currentUser.planExpiresAt || new Date(currentUser.planExpiresAt).getTime() > Date.now()),
  );
  const hasPaidPolarOrder = Boolean(
    myOrdersQuery.data?.some((o) => o.provider === "polar" && o.status === "paid"),
  );
  const hasActivePolarSubscription = isPaidPlanActive && hasPaidPolarOrder;

  function handleSelectPlan(planId: BillingPlanId) {
    if (isAdminAccount) {
      if (planId === "free") {
        void navigate({ to: "/dashboard" });
      }
      return;
    }
    if (isSuspendedAccount) {
      notifyToast("error", copy.toastSuspendedError);
      return;
    }
    if (planId === "free") {
      void navigate({ to: isAuthenticated ? "/targets" : "/login" });
      return;
    }
    if (!isAuthenticated) {
      void navigate({ to: "/login", search: { redirect: "/pricing" } });
      return;
    }
    if (hasActivePolarSubscription) {
      openPortalMutation.mutate();
      return;
    }
    createOrderMutation.mutate(planId);
  }

  const cycles: ReadonlyArray<{
    id: BillingCycle;
    label: string;
    badge?: string;
  }> = [
    { id: "monthly", label: copy.cycles.monthly },
    { id: "quarterly", label: copy.cycles.quarterly, badge: "-17%" },
    { id: "yearly", label: copy.cycles.yearly, badge: "-30%" },
  ];

  const tiers: ReadonlyArray<{
    id: BillingPlanId;
    name: string;
    tagline: string;
    badge?: string;
    highlight?: boolean;
    icon: typeof Zap;
    features: readonly string[];
  }> = [
    {
      id: "free",
      name: copy.tiers.free.name,
      tagline: copy.tiers.free.tagline,
      badge: copy.tiers.free.badge,
      icon: Zap,
      features: copy.tiers.free.features,
    },
    {
      id: "pro",
      name: copy.tiers.pro.name,
      tagline: copy.tiers.pro.tagline,
      badge: copy.tiers.pro.badge,
      highlight: true,
      icon: Radio,
      features: copy.tiers.pro.features,
    },
    {
      id: "studio",
      name: copy.tiers.studio.name,
      tagline: copy.tiers.studio.tagline,
      icon: Crown,
      features: copy.tiers.studio.features,
    },
  ];

  const cycleSuffix =
    cycle === "monthly"
      ? copy.cycleSuffix.monthly
      : cycle === "quarterly"
        ? copy.cycleSuffix.quarterly
        : copy.cycleSuffix.yearly;

  if (!canAccessPricingPage) {
    if (!visibilityResolved) {
      return (
        <PublicPageShell>
          <div className="min-h-[40vh]" />
        </PublicPageShell>
      );
    }
    return null;
  }

  return (
    <PublicPageShell>
      <div className="space-y-12 sm:space-y-14">
        {isAdminPreview ? (
          <section
            role="status"
            className="panel flex flex-col justify-between gap-3 border-warn/40 bg-warn/10 p-4 sm:flex-row sm:items-center sm:p-5"
          >
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-warn" aria-hidden="true" />
              <div className="space-y-0.5">
                <div className="text-sm font-semibold text-foreground">
                  Admin Preview — Pricing & checkout are hidden from regular users
                </div>
                <p className="text-xs text-muted-foreground">
                  {billingMode === "beta"
                    ? "Running in BILLING_MODE=beta: only allowlisted BILLING_BETA_EMAILS see this page. Guests and regular users are redirected automatically."
                    : "Running in BILLING_MODE=hidden: guests and regular users do not see Pricing links and are automatically redirected if they visit this URL directly."}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void navigate({ to: "/dashboard" })}
              className="shrink-0"
            >
              Back to Console
            </Button>
          </section>
        ) : null}

        {/* Polar Checkout Return Banner */}
        {returningOrderCode && isAuthenticated ? (
          <section
            role="status"
            aria-live="polite"
            className={cn(
              "panel flex flex-col justify-between gap-4 p-4 sm:flex-row sm:items-center sm:p-5",
              returnOrderQuery.data?.status === "paid"
                ? "border-success/40 bg-success/10"
                : "border-primary/35 bg-primary/8",
            )}
          >
            <div className="flex items-start gap-3">
              {returnOrderQuery.data?.status === "paid" ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <Loader2
                  className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-primary"
                  aria-hidden="true"
                />
              )}
              <div className="space-y-1">
                <div className="text-sm font-semibold text-foreground">
                  {returnOrderQuery.data?.status === "paid"
                    ? interpolate(copy.returnPaidTitle, {
                        plan: formatPlanName(returnOrderQuery.data.plan_tier, copy),
                      })
                    : interpolate(copy.returnPendingTitle, { code: returningOrderCode })}
                </div>
                <p className="text-xs text-muted-foreground">
                  {returnOrderQuery.data?.status === "paid"
                    ? copy.returnPaidDesc
                    : copy.returnPendingDesc}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {returnOrderQuery.data?.status === "paid" ? (
                <Button type="button" size="sm" onClick={() => void navigate({ to: "/targets" })}>
                  {copy.goToChannels}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  void routeNavigate({ search: {}, replace: true, resetScroll: false })
                }
              >
                {copy.dismiss}
              </Button>
            </div>
          </section>
        ) : null}

        {/* Header + Billing cycle switcher */}
        <section className="flex flex-col justify-between gap-6 border-b border-border-subtle pb-8 lg:flex-row lg:items-end">
          <div className="max-w-2xl space-y-3">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-coral-border bg-coral-soft px-3 py-1 text-xs font-semibold text-coral-text">
              {copy.headerEyebrow}
            </div>
            <h1 className="font-display text-3xl font-bold tracking-[-0.03em] text-foreground sm:text-4xl">
              {copy.headerTitle}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              {copy.headerDesc}
            </p>
          </div>

          <div
            role="group"
            aria-label={copy.chooseCycleAria}
            className="inline-flex w-fit shrink-0 flex-wrap items-center gap-1 rounded-xl border border-border-subtle bg-surface-2/85 p-1 shadow-(--shadow-control)"
          >
            {cycles.map((item) => {
              const active = cycle === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setCycle(item.id);
                    void routeNavigate({
                      search: item.id === "monthly" ? {} : { cycle: item.id },
                      replace: true,
                    });
                  }}
                  className={cn(
                    "inline-flex min-h-9 items-center gap-1.5 rounded-[11px] px-3.5 py-1.5 text-xs font-semibold transition-colors sm:min-h-8 sm:text-sm",
                    active
                      ? "bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary)"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{item.label}</span>
                  {item.badge ? (
                    <span
                      dir="ltr"
                      className={cn(
                        "rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
                        active
                          ? "bg-primary-fill-foreground/15 text-primary-fill-foreground"
                          : "border border-status-live-border bg-status-live-soft text-status-live-text",
                      )}
                    >
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </section>

        <MobileCurvedSheet className="space-y-10">
          {/* Real Current Plan Status Bar */}
          {isAuthenticated && currentUser.user ? (
            <section
              aria-label={copy.statusSectionAria}
              className="panel flex flex-col justify-between gap-4 bg-surface-2/40 p-4 sm:p-5 lg:flex-row lg:items-center"
            >
              <div className="grid flex-1 grid-cols-2 gap-4 sm:grid-cols-4">
                <div>
                  <div className="text-[11px] text-muted-foreground">{copy.activePlanLabel}</div>
                  <div className="mt-1 flex items-center gap-2">
                    <Badge
                      variant="secondary"
                      className={cn(
                        "rounded px-2.5 py-0.5 text-xs font-semibold",
                        currentUser.isPlanExpired
                          ? "bg-destructive/15 text-destructive"
                          : "text-primary",
                      )}
                    >
                      {currentUser.isPlanExpired
                        ? copy.expiredBadge
                        : currentUser.isTrial && currentUser.trialDaysRemaining
                          ? interpolate(copy.trialDaysLeft, {
                              days: currentUser.trialDaysRemaining,
                            })
                          : formatPlanName(currentUser.planTier, copy)}
                    </Badge>
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">{copy.channelQuotaLabel}</div>
                  <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                    <bdi dir="ltr">
                      {currentUser.targetsUsed} /{" "}
                      {currentUser.isUnlimited ? "∞" : currentUser.maxTargets}
                    </bdi>
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">{copy.mp4ExportLabel}</div>
                  <div
                    className={cn(
                      "mt-1 text-sm font-semibold",
                      currentUser.canExportMp4 ? "text-success" : "text-muted-foreground",
                    )}
                  >
                    {currentUser.canExportMp4 ? copy.unlocked : copy.locked}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">
                    {copy.planExpirationLabel}
                  </div>
                  <div
                    className={cn(
                      "mt-1 font-mono text-sm font-medium tabular-nums",
                      currentUser.isPlanExpired ? "text-destructive" : "text-foreground",
                    )}
                  >
                    {currentUser.planExpiresAt
                      ? fmtDate(currentUser.planExpiresAt)
                      : currentUser.isUnlimited
                        ? "∞"
                        : "—"}
                  </div>
                </div>
              </div>
              {isAdminAccount ? (
                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void navigate({ to: "/dashboard" })}
                    className="w-full lg:w-auto"
                  >
                    <ShieldCheck className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                    {copy.adminConsoleBtn}
                  </Button>
                </div>
              ) : hasActivePolarSubscription ? (
                <div className="shrink-0">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={openPortalMutation.isPending}
                    onClick={() => openPortalMutation.mutate()}
                    className="w-full lg:w-auto"
                  >
                    {openPortalMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {copy.manageSwitchPlanBtn}
                  </Button>
                </div>
              ) : null}
            </section>
          ) : null}

          {isSuspendedAccount ? (
            <section
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive"
            >
              {interpolate(copy.suspendedBanner, {
                reason: currentUser.suspendedReason ? ` (${currentUser.suspendedReason})` : "",
              })}
            </section>
          ) : null}

          {/* Pricing Panels */}
          <section aria-label={copy.plansSectionAria} className="space-y-5">
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-stretch">
              {tiers.map((tier) => {
                const Icon = tier.icon;
                const totalCents = priceMap[tier.id][cycle];
                const monthlyEqCents = getMonthlyEquivalentCents(totalCents, cycle);
                const isCurrent = activePlanTier === tier.id;
                const isCreating =
                  (createOrderMutation.isPending && createOrderMutation.variables === tier.id) ||
                  (openPortalMutation.isPending &&
                    hasActivePolarSubscription &&
                    tier.id !== "free");

                return (
                  <div
                    key={tier.id}
                    className={cn(
                      "flex flex-col p-6 transition-colors duration-150",
                      tier.highlight ? "card-featured" : "panel hover:border-border-hover",
                    )}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <span
                          className={cn(
                            "grid h-10 w-10 place-items-center rounded-xl border",
                            tier.highlight
                              ? "border-coral-border bg-coral-soft text-coral-text"
                              : "border-cobalt-border bg-cobalt-soft text-cobalt-text",
                          )}
                        >
                          <Icon className="h-4.5 w-4.5" aria-hidden="true" />
                        </span>
                        <div>
                          <h2 className="font-display text-lg font-bold tracking-[-0.02em]">
                            {tier.name}
                          </h2>
                          {isCurrent ? (
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-status-live-text">
                              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                              {copy.currentPlanLabel}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {tier.badge ? (
                        <Badge variant="coral" className="rounded-full px-2.5 py-0.5 text-[11px]">
                          {tier.badge}
                        </Badge>
                      ) : null}
                    </div>

                    <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                      {tier.tagline}
                    </p>

                    <div className="mt-5 border-b border-border pb-5">
                      <div className="flex items-baseline gap-1.5">
                        <span
                          dir="ltr"
                          className="font-display text-3xl font-bold tracking-tight tabular-nums sm:text-4xl"
                        >
                          {formatUsdCents(totalCents)}
                        </span>
                        {totalCents > 0 ? (
                          <span className="text-sm text-muted-foreground">{cycleSuffix}</span>
                        ) : (
                          <span className="text-sm text-muted-foreground">
                            {copy.cycleSuffix.trial7d}
                          </span>
                        )}
                      </div>
                      <p className="mt-1.5 min-h-[1.25rem] text-xs text-muted-foreground">
                        {totalCents === 0
                          ? copy.trialSubnote
                          : cycle === "monthly"
                            ? copy.monthlySubnote
                            : interpolate(copy.equivMonthlySubnote, {
                                price: formatUsdCents(monthlyEqCents),
                              })}
                      </p>
                    </div>

                    <ul className="mt-5 flex-1 space-y-2.5 text-sm">
                      {tier.features.map((feat) => (
                        <li key={feat} className="flex items-start gap-2.5 text-foreground/90">
                          <Check
                            className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                          <span className="leading-snug">{feat}</span>
                        </li>
                      ))}
                    </ul>

                    <div className="mt-6 pt-2">
                      <Button
                        type="button"
                        variant={tier.highlight && !isAdminAccount ? "default" : "outline"}
                        className="h-10 w-full font-semibold"
                        disabled={
                          isCreating ||
                          (isAdminAccount && tier.id !== "free") ||
                          (isSuspendedAccount && tier.id !== "free") ||
                          (isAuthenticated &&
                            !isAdminAccount &&
                            currentUser.isPlanExpired &&
                            tier.id === "free")
                        }
                        onClick={() => handleSelectPlan(tier.id)}
                      >
                        {isCreating ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                            {hasActivePolarSubscription ? copy.openingPortal : copy.openingCheckout}
                          </>
                        ) : isAdminAccount ? (
                          tier.id === "free" ? (
                            copy.openAdminConsole
                          ) : (
                            <>
                              <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                              {copy.includedInAdmin}
                            </>
                          )
                        ) : tier.id === "free" ? (
                          isAuthenticated ? (
                            currentUser.isPlanExpired ? (
                              copy.trialEndedBtn
                            ) : (
                              copy.goToChannels
                            )
                          ) : (
                            copy.startTrialBtn
                          )
                        ) : hasActivePolarSubscription ? (
                          isCurrent ? (
                            interpolate(copy.managePlanBtn, { plan: tier.name })
                          ) : (
                            interpolate(copy.switchToPlanBtn, { plan: tier.name })
                          )
                        ) : isCurrent ? (
                          interpolate(copy.renewPlanBtn, { plan: tier.name })
                        ) : (
                          interpolate(copy.upgradeToPlanBtn, { plan: tier.name })
                        )}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Payment security strip + Enterprise / Custom Quota note */}
            <div className="panel flex flex-col justify-between gap-4 bg-surface-2/40 p-4 sm:flex-row sm:items-center sm:px-6 sm:py-4">
              <div className="flex items-start gap-3">
                <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <div className="space-y-0.5 text-xs">
                  <p className="font-semibold text-foreground">{copy.customQuotaTitle}</p>
                  <p className="text-muted-foreground">{copy.customQuotaDesc}</p>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-medium text-foreground">
                  <CreditCard className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                  {copy.paymentMethodsBadge}
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-medium text-foreground">
                  <ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                  {copy.securedByPolarBadge}
                </span>
              </div>
            </div>

            {!polarConfigured && (!isAdminPreview || isAdminAccount) ? (
              <div
                role="status"
                className="rounded-lg border border-warn/35 bg-warn/10 px-4 py-3 text-xs text-warn"
              >
                {isAdminAccount
                  ? "Polar.sh checkout is awaiting administrator product configuration (POLAR_ACCESS_TOKEN & POLAR_PRODUCT_*)."
                  : copy.checkoutUnavailableUser}
              </div>
            ) : null}
          </section>

          {/* Recent Billing Orders */}
          {isAuthenticated && myOrdersQuery.data && myOrdersQuery.data.length > 0 ? (
            <section className="cv-section space-y-4">
              <div className="space-y-1">
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {copy.recentOrdersTitle}
                </h2>
                <p className="text-sm text-muted-foreground">{copy.recentOrdersDesc}</p>
              </div>

              <div className="panel overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[560px] text-start text-sm">
                    <caption className="sr-only">{copy.recentOrdersCaption}</caption>
                    <thead>
                      <tr className="border-b border-border bg-surface-2/60">
                        <th
                          scope="col"
                          className="px-5 py-3 text-start font-semibold text-foreground"
                        >
                          {copy.colOrderCode}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-semibold text-foreground"
                        >
                          {copy.colPlan}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-semibold text-foreground"
                        >
                          {copy.colAmount}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-start font-semibold text-foreground"
                        >
                          {copy.colStatus}
                        </th>
                        <th
                          scope="col"
                          className="px-4 py-3 text-end font-semibold text-foreground"
                        >
                          {copy.colAction}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {myOrdersQuery.data.slice(0, 8).map((order) => (
                        <tr key={order.id} className="hover:bg-muted/30">
                          <td
                            translate="no"
                            className="px-5 py-3 text-start font-mono text-xs font-semibold text-foreground"
                          >
                            <bdi dir="ltr">{order.order_code}</bdi>
                          </td>
                          <td className="px-4 py-3 text-xs text-muted-foreground">
                            {formatPlanName(order.plan_tier, copy)} (
                            {interpolate(copy.daysUnit, { days: order.duration_days })})
                          </td>
                          <td className="px-4 py-3 text-start font-mono text-xs font-semibold tabular-nums text-foreground">
                            <bdi dir="ltr">{formatOrderAmount(order)}</bdi>
                          </td>
                          <td className="px-4 py-3">
                            <span
                              className={cn(
                                "inline-flex rounded px-2 py-0.5 text-[11px] font-semibold",
                                order.status === "paid"
                                  ? "bg-success/15 text-success"
                                  : order.status === "pending"
                                    ? "bg-warn/15 text-warn"
                                    : "bg-muted text-muted-foreground",
                              )}
                            >
                              {formatOrderStatus(order.status, copy)}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-end">
                            {order.status === "pending" ? (
                              <div className="inline-flex items-center justify-end gap-2">
                                {!isAdminAccount &&
                                !isSuspendedAccount &&
                                !hasActivePolarSubscription &&
                                order.checkout_url ? (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => window.location.assign(order.checkout_url!)}
                                  >
                                    {copy.resumeCheckout}
                                    <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                  </Button>
                                ) : null}
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="text-muted-foreground hover:text-destructive"
                                  disabled={
                                    cancelOrderMutation.isPending &&
                                    cancelOrderMutation.variables === order.order_code
                                  }
                                  onClick={() => cancelOrderMutation.mutate(order.order_code)}
                                >
                                  {cancelOrderMutation.isPending &&
                                  cancelOrderMutation.variables === order.order_code ? (
                                    <Loader2
                                      className="h-3.5 w-3.5 animate-spin"
                                      aria-hidden="true"
                                    />
                                  ) : null}
                                  {copy.cancelOrder}
                                </Button>
                              </div>
                            ) : (
                              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                                {fmtDate(order.paid_at || order.created_at)}
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>
          ) : null}

          {/* Feature Comparison Table */}
          <section className="cv-section-lg space-y-4">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-bold tracking-[-0.025em] sm:text-2xl">
                {copy.comparisonTitle}
              </h2>
              <p className="text-sm text-muted-foreground">{copy.comparisonDesc}</p>
            </div>

            <div className="panel overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[540px] text-start text-sm">
                  <caption className="sr-only">{copy.comparisonCaption}</caption>
                  <thead>
                    <tr className="border-b border-border-subtle bg-surface-2/80">
                      <th
                        scope="col"
                        className="px-5 py-3.5 text-start font-semibold text-foreground"
                      >
                        {copy.colFeature}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3.5 text-center font-semibold text-foreground"
                      >
                        {copy.colFreeTrial}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3.5 text-center font-semibold text-primary"
                      >
                        {copy.tiers.pro.name}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3.5 text-center font-semibold text-foreground"
                      >
                        {copy.tiers.studio.name}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/70">
                    {copy.comparisonRows.map((row) => (
                      <tr key={row.label} className="transition-colors hover:bg-muted/30">
                        <th
                          scope="row"
                          className="px-5 py-3.5 text-start font-medium text-foreground"
                        >
                          {row.label}
                        </th>
                        {(["free", "pro", "studio"] as const).map((col) => {
                          const val = row[col];
                          return (
                            <td key={col} className="px-4 py-3.5 text-center">
                              {typeof val === "boolean" ? (
                                val ? (
                                  <>
                                    <Check
                                      className="mx-auto h-4 w-4 text-success"
                                      aria-hidden="true"
                                    />
                                    <span className="sr-only">{copy.includedSr}</span>
                                  </>
                                ) : (
                                  <>
                                    <X
                                      className="mx-auto h-4 w-4 text-muted-foreground/45"
                                      aria-hidden="true"
                                    />
                                    <span className="sr-only">{copy.notIncludedSr}</span>
                                  </>
                                )
                              ) : (
                                <span
                                  className={cn(
                                    "font-mono text-xs font-medium",
                                    col === "pro" ? "text-primary" : "text-muted-foreground",
                                  )}
                                >
                                  {val}
                                </span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* FAQ */}
          <section className="cv-section-lg space-y-4">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-bold tracking-[-0.025em] sm:text-2xl">
                {copy.faqTitle}
              </h2>
              <p className="text-sm text-muted-foreground">{copy.faqDesc}</p>
            </div>

            <div className="panel divide-y divide-border-subtle overflow-hidden">
              {copy.faqs.map((item, idx) => {
                const isOpen = openFaq === idx;
                const triggerId = `faq-trigger-${idx}`;
                const panelId = `faq-panel-${idx}`;
                return (
                  <div key={item.q}>
                    <button
                      id={triggerId}
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => setOpenFaq(isOpen ? null : idx)}
                      className="flex w-full items-center justify-between gap-4 px-5 py-4 text-start text-sm font-semibold text-foreground transition-colors hover:bg-muted/40 sm:px-6"
                    >
                      <span>{item.q}</span>
                      <ChevronDown
                        className={cn(
                          "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200",
                          isOpen && "rotate-180 text-primary",
                        )}
                        aria-hidden="true"
                      />
                    </button>
                    <div
                      id={panelId}
                      role="region"
                      aria-labelledby={triggerId}
                      className={cn(
                        "grid transition-[grid-template-rows,opacity] duration-200 ease-smooth",
                        isOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
                      )}
                    >
                      <div className="overflow-hidden" aria-hidden={!isOpen}>
                        <div className="px-5 pb-4 text-sm leading-relaxed text-muted-foreground sm:px-6">
                          {item.a}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </MobileCurvedSheet>
      </div>
    </PublicPageShell>
  );
}

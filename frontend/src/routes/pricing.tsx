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
import { useEffect, useMemo, useRef, useState } from "react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ApiError, describeApiError } from "@/lib/api-error";
import { useLang } from "@/lib/i18n";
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
const DATE_FMT_VI = new Intl.DateTimeFormat("vi-VN");
const DATE_FMT_EN = new Intl.DateTimeFormat("en-US");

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

function fmtOrderDate(iso: string, vi: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return (vi ? DATE_FMT_VI : DATE_FMT_EN).format(d);
}

function formatPlanName(tier: string): string {
  const norm = tier.toLowerCase();
  if (norm === "studio") return "Studio";
  if (norm === "pro") return "Pro";
  if (norm === "unlimited") return "Unlimited";
  if (norm === "expired") return "Expired";
  return "Free Trial";
}

function formatOrderStatus(status: string, vi: boolean): string {
  switch (status) {
    case "paid":
      return vi ? "Đã thanh toán" : "Paid";
    case "pending":
      return vi ? "Chờ thanh toán" : "Pending";
    case "expired":
      return vi ? "Hết hạn" : "Expired";
    case "refunded":
      return vi ? "Đã hoàn tiền" : "Refunded";
    case "cancelled":
      return vi ? "Đã huỷ" : "Cancelled";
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
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

function formatVndLegacy(amount: number): string {
  if (amount <= 0) return "0đ";
  return `${new Intl.NumberFormat("vi-VN").format(amount)}đ`;
}

function formatOrderAmount(order: PaymentOrderDto): string {
  if ((order.currency || "").toUpperCase() === "VND") {
    return formatVndLegacy(order.amount_vnd);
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
  const vi = lang === "vi";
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
    void navigate({ to: isAuthenticated ? "/targets" : "/", replace: true });
  }, [visibilityResolved, canAccessPricingPage, isAuthenticated, navigate]);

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
      vi
        ? `Thanh toán thành công! Gói ${formatPlanName(order.plan_tier)} của bạn đã được kích hoạt.`
        : `Payment confirmed! Your ${formatPlanName(order.plan_tier)} plan is now active.`,
    );
    void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
    void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
  }, [returnOrderQuery.data, queryClient, vi]);

  const openPortalMutation = useMutation({
    mutationFn: () => createBillingPortalSession(),
    onSuccess: (res) => {
      const safeUrl = isSafeBillingRedirectUrl(res.portal_url);
      if (safeUrl) {
        window.location.assign(safeUrl);
        return;
      }
      notifyToast(
        "error",
        vi
          ? "Không nhận được liên kết Polar Customer Portal. Vui lòng thử lại sau."
          : "Could not open Polar Customer Portal. Please try again shortly.",
      );
    },
    onError: (err) => {
      notifyToast("error", describeApiError(err).message);
    },
  });

  const cancelOrderMutation = useMutation({
    mutationFn: (orderCode: string) => cancelBillingOrder(orderCode),
    onSuccess: (order) => {
      void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
      notifyToast(
        "success",
        vi ? `Đã huỷ đơn ${order.order_code}.` : `Cancelled pending order ${order.order_code}.`,
      );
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
      notifyToast(
        "error",
        vi
          ? "Không nhận được liên kết thanh toán Polar. Vui lòng thử lại sau."
          : "Checkout link was not returned by Polar. Please try again shortly.",
      );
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
      notifyToast(
        "error",
        vi
          ? "Tài khoản của bạn đang bị tạm ngưng nên không thể mua hoặc nâng cấp gói."
          : "Your account is currently suspended and cannot purchase or upgrade plans.",
      );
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
    { id: "monthly", label: vi ? "1 tháng" : "Monthly" },
    { id: "quarterly", label: vi ? "3 tháng" : "Quarterly", badge: "-17%" },
    { id: "yearly", label: vi ? "1 năm" : "Yearly", badge: "-30%" },
  ];

  const tiers: ReadonlyArray<{
    id: BillingPlanId;
    name: string;
    tagline: string;
    badge?: string;
    highlight?: boolean;
    icon: typeof Zap;
    features: string[];
  }> = [
    {
      id: "free",
      name: vi ? "Dùng thử 7 ngày" : "7-Day Free Trial",
      tagline: vi
        ? "Trải nghiệm ghi hình livestream tự động 24/7 trong 7 ngày miễn phí, không cần thẻ."
        : "Try automated 24/7 livestream recording free for 7 days, no card required.",
      badge: vi ? "7 ngày" : "7 days",
      icon: Zap,
      features: vi
        ? [
            "Dùng thử đầy đủ 7 ngày kể từ khi đăng ký",
            "Tối đa 2 kênh theo dõi tự động",
            "Ghi hình 24/7 chất lượng gốc",
            "Xem lại trực tuyến mượt mà trên trình duyệt",
            "Đăng nhập nhanh bằng Google, không cần thẻ",
          ]
        : [
            "Full 7-day trial starting from sign-up",
            "Up to 2 automated monitored channels",
            "24/7 original-quality recording",
            "Smooth online browser playback",
            "Instant Google sign-in, no card required",
          ],
    },
    {
      id: "pro",
      name: "Pro",
      tagline: vi
        ? "Cân bằng hoàn hảo cho Creator, Reviewer và Editor cần tải MP4."
        : "Ideal for Creators, Reviewers, and Editors who download MP4s.",
      badge: vi ? "Phổ biến nhất" : "Most popular",
      highlight: true,
      icon: Radio,
      features: vi
        ? [
            "Tối đa 10 kênh theo dõi đồng thời",
            "Xuất và tải video MP4 không giới hạn",
            "Ưu tiên ghi hình chất lượng gốc 1080p60",
            "Lưu trữ đám mây tự động hoàn toàn",
            "Hóa đơn tự động & thanh toán toàn cầu qua Polar",
          ]
        : [
            "Up to 10 concurrent monitored channels",
            "Unlimited MP4 downloads",
            "Prioritized 1080p60 original-quality capture",
            "Automatic cloud storage",
            "Global checkout & tax invoices via Polar",
          ],
    },
    {
      id: "studio",
      name: "Studio",
      tagline: vi
        ? "Dành cho Agency, Team biên tập và kho lưu trữ quy mô lớn ổn định."
        : "Built for Agencies, MCN teams, and reliable high-volume archives.",
      icon: Crown,
      features: vi
        ? [
            "Tối đa 35 kênh theo dõi đồng thời (hạn mức bảo vệ ổn định)",
            "Toàn bộ quyền lợi của gói Pro",
            "Ưu tiên hàng đợi xuất & tải file MP4 nhanh",
            "Không gian dữ liệu tách biệt, riêng tư theo tài khoản",
            "Hỗ trợ kỹ thuật ưu tiên từ quản trị viên",
          ]
        : [
            "Up to 35 concurrent monitored channels (dedicated stability cap)",
            "Everything included in Pro",
            "High-priority MP4 download queue",
            "Dedicated private account isolation",
            "Priority administrator technical support",
          ],
    },
  ];

  const comparisonRows = useMemo<
    ReadonlyArray<{
      label: string;
      free: string | boolean;
      pro: string | boolean;
      studio: string | boolean;
    }>
  >(
    () => [
      {
        label: vi ? "Thời hạn sử dụng" : "Plan duration",
        free: vi ? "7 ngày dùng thử" : "7-day trial",
        pro: vi ? "Theo chu kỳ đăng ký" : "Active subscription",
        studio: vi ? "Theo chu kỳ đăng ký" : "Active subscription",
      },
      {
        label: vi ? "Số kênh theo dõi tự động" : "Monitored channels",
        free: vi ? "2 kênh" : "2 channels",
        pro: vi ? "10 kênh" : "10 channels",
        studio: vi ? "35 kênh" : "35 channels",
      },
      {
        label: vi ? "Chất lượng ghi hình" : "Capture quality",
        free: vi ? "Bản gốc (HD/FHD)" : "Original (HD/FHD)",
        pro: vi ? "Bản gốc 1080p60" : "Original 1080p60",
        studio: vi ? "Bản gốc 1080p60" : "Original 1080p60",
      },
      {
        label: vi ? "Xem lại trực tuyến trên trình duyệt" : "Online browser playback",
        free: true,
        pro: true,
        studio: true,
      },
      {
        label: vi ? "Xuất và tải file MP4" : "MP4 export and download",
        free: false,
        pro: true,
        studio: true,
      },
      {
        label: vi ? "Lưu trữ đám mây tự động" : "Automatic cloud archiving",
        free: true,
        pro: true,
        studio: true,
      },
      {
        label: vi ? "Ưu tiên hàng đợi ghi & xuất MP4" : "Priority recording & MP4 queue",
        free: false,
        pro: true,
        studio: true,
      },
      {
        label: vi ? "Hỗ trợ ưu tiên" : "Priority support",
        free: false,
        pro: false,
        studio: true,
      },
    ],
    [vi],
  );

  const faqs = useMemo<ReadonlyArray<{ q: string; a: string }>>(
    () =>
      vi
        ? [
            {
              q: "Hỗ trợ những phương thức thanh toán nào?",
              a: "Mọi giao dịch nâng cấp được xử lý an toàn qua Polar.sh (Merchant of Record toàn cầu) bằng USD — hỗ trợ thẻ Visa, Mastercard, Apple Pay, Google Pay cùng hóa đơn thuế tự động cho cả khách Việt Nam và quốc tế.",
            },
            {
              q: "Gói sẽ được kích hoạt trong bao lâu sau khi thanh toán?",
              a: "Ngay lập tức. Hệ thống xác nhận giao dịch tự động ngay sau khi Polar hoàn tất thanh toán và kích hoạt đầy đủ quyền lợi trên tài khoản của bạn mà không cần chờ duyệt thủ công.",
            },
            {
              q: "Tại sao gói Studio giới hạn 35 kênh thay vì không giới hạn?",
              a: "Giới hạn 35 kênh giúp đảm bảo tốc độ bắt live, băng thông ghi 1080p60 và chất lượng ổn định 24/7 cho mọi người dùng mà không bị quá tải máy chủ. Nếu Agency/Team cần theo dõi trên 35 kênh, bạn có thể liên hệ để mở hạn mức riêng.",
            },
            {
              q: "Khi hết 7 ngày dùng thử hoặc gói Pro / Studio hết hạn thì sao?",
              a: "Hệ thống tự động tạm dừng theo dõi và ghi hình mới để tiết kiệm tài nguyên, nhưng toàn bộ bản ghi đã lưu vẫn giữ nguyên để bạn xem lại trực tuyến trong thời hạn lưu trữ. Chỉ cần nâng cấp hoặc gia hạn để bật lại ghi hình ngay lập tức.",
            },
          ]
        : [
            {
              q: "Which payment methods are supported?",
              a: "All upgrades are securely processed in USD through Polar.sh (our global Merchant of Record), supporting Visa, Mastercard, Apple Pay, Google Pay, and automatic global tax invoices worldwide.",
            },
            {
              q: "How fast is my plan activated after checkout?",
              a: "Instantly. Payments confirmed by Polar are verified automatically and activate your upgraded plan entitlements right away without manual approval.",
            },
            {
              q: "Why does Studio cap at 35 channels instead of Unlimited?",
              a: "A clear 35-channel cap guarantees consistent 24/7 live detection, 1080p60 capture throughput, and fast MP4 exports for every workspace. Agencies requiring higher volume can request a custom quota override.",
            },
            {
              q: "What happens when my 7-day trial or paid plan expires?",
              a: "Automated channel monitoring and new recordings pause automatically, while your existing recordings remain viewable online within the retention window. Upgrade or renew anytime to resume recording.",
            },
          ],
    [vi],
  );

  const cycleSuffix =
    cycle === "monthly"
      ? vi
        ? "/tháng"
        : "/mo"
      : cycle === "quarterly"
        ? vi
          ? "/3 tháng"
          : "/3 mo"
        : vi
          ? "/năm"
          : "/yr";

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
                  {vi
                    ? "Chế độ xem trước Admin — Tính năng thanh toán đang ẩn với người dùng"
                    : "Admin Preview — Pricing & checkout are hidden from regular users"}
                </div>
                <p className="text-xs text-muted-foreground">
                  {billingMode === "beta"
                    ? vi
                      ? "Hệ thống đang chạy BILLING_MODE=beta: chỉ email trong BILLING_BETA_EMAILS thấy trang này. Khách và người dùng thường sẽ tự động chuyển hướng."
                      : "Running in BILLING_MODE=beta: only allowlisted BILLING_BETA_EMAILS see this page. Guests and regular users are redirected automatically."
                    : vi
                      ? "Hệ thống đang chạy BILLING_MODE=hidden: khách và người dùng thường không thấy nút Bảng giá và sẽ tự động chuyển hướng nếu vào trực tiếp URL này."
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
              {vi ? "Về bảng điều khiển" : "Back to Console"}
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
                    ? vi
                      ? `Nâng cấp gói ${formatPlanName(returnOrderQuery.data.plan_tier)} thành công!`
                      : `Upgraded to ${formatPlanName(returnOrderQuery.data.plan_tier)}!`
                    : vi
                      ? `Đang xác nhận thanh toán cho đơn ${returningOrderCode}…`
                      : `Confirming your Polar payment for order ${returningOrderCode}…`}
                </div>
                <p className="text-xs text-muted-foreground">
                  {returnOrderQuery.data?.status === "paid"
                    ? vi
                      ? "Quyền lợi mới đã được kích hoạt ngay trên tài khoản của bạn."
                      : "Your upgraded channel quota and MP4 export access are active now."
                    : vi
                      ? "Hệ thống đang đồng bộ giao dịch từ Polar. Trang sẽ tự động cập nhật sau vài giây."
                      : "Syncing your confirmed checkout from Polar. This banner will update automatically in a few seconds."}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {returnOrderQuery.data?.status === "paid" ? (
                <Button type="button" size="sm" onClick={() => void navigate({ to: "/targets" })}>
                  {vi ? "Vào quản lý kênh" : "Go to Channels"}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void routeNavigate({ search: {}, replace: true })}
              >
                {vi ? "Đóng" : "Dismiss"}
              </Button>
            </div>
          </section>
        ) : null}

        {/* Header + Billing cycle switcher */}
        <section className="flex flex-col justify-between gap-6 border-b border-border pb-8 lg:flex-row lg:items-end">
          <div className="max-w-2xl space-y-2.5">
            <p className="text-xs font-medium text-primary">
              {vi ? "Bảng giá minh bạch · Thanh toán toàn cầu" : "Transparent global USD pricing"}
            </p>
            <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl lg:text-4xl">
              {vi
                ? "Ghi hình livestream 24/7, trả phí đúng nhu cầu"
                : "Automated 24/7 livestream archiving at fair pricing"}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              {vi
                ? "Bắt đầu với 7 ngày dùng thử miễn phí không cần thẻ. Nâng cấp lên Pro hoặc Studio bất cứ lúc nào để ghi hình liên tục nhiều kênh hơn và tải video MP4 không giới hạn — thanh toán an toàn qua Polar."
                : "Start with a 7-day free trial — no card required. Upgrade to Pro or Studio anytime for continuous recording, higher channel quotas, and unlimited MP4 downloads via Polar."}
            </p>
          </div>

          <div
            role="group"
            aria-label={vi ? "Chọn chu kỳ thanh toán" : "Choose billing cycle"}
            className="inline-flex w-fit shrink-0 flex-wrap items-center gap-1 rounded-lg border border-border bg-surface p-1"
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
                    "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors sm:text-sm",
                    active
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{item.label}</span>
                  {item.badge ? (
                    <span
                      className={cn(
                        "rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none",
                        active
                          ? "bg-primary-foreground/20 text-primary-foreground"
                          : "bg-success/15 text-success",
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

        {/* Real Current Plan Status Bar */}
        {isAuthenticated && currentUser.user ? (
          <section
            aria-label={vi ? "Trạng thái gói hiện tại" : "Current subscription status"}
            className="panel flex flex-col justify-between gap-4 bg-surface-2/40 p-4 sm:p-5 lg:flex-row lg:items-center"
          >
            <div className="grid flex-1 grid-cols-2 gap-4 sm:grid-cols-4">
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Gói đang sử dụng" : "Active plan"}
                </div>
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
                      ? vi
                        ? "Đã hết hạn"
                        : "Expired"
                      : currentUser.isTrial && currentUser.trialDaysRemaining
                        ? vi
                          ? `Dùng thử · còn ${currentUser.trialDaysRemaining} ngày`
                          : `Free Trial · ${currentUser.trialDaysRemaining}d left`
                        : formatPlanName(currentUser.planTier)}
                  </Badge>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Hạn mức kênh" : "Channel quota"}
                </div>
                <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                  {currentUser.targetsUsed} /{" "}
                  {currentUser.isUnlimited ? "∞" : currentUser.maxTargets}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Xuất & tải MP4" : "MP4 export"}
                </div>
                <div
                  className={cn(
                    "mt-1 text-sm font-semibold",
                    currentUser.canExportMp4 ? "text-success" : "text-muted-foreground",
                  )}
                >
                  {currentUser.canExportMp4
                    ? vi
                      ? "Đã mở khóa"
                      : "Unlocked"
                    : vi
                      ? "Chưa mở khóa"
                      : "Locked"}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Hạn sử dụng gói" : "Plan expiration"}
                </div>
                <div
                  className={cn(
                    "mt-1 font-mono text-sm font-medium tabular-nums",
                    currentUser.isPlanExpired ? "text-destructive" : "text-foreground",
                  )}
                >
                  {currentUser.planExpiresAt
                    ? fmtOrderDate(currentUser.planExpiresAt, vi)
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
                  {vi ? "Bảng điều khiển Admin" : "Admin Console"}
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
                  {vi ? "Quản lý / Đổi gói" : "Manage / Switch Plan"}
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
            {vi
              ? `Tài khoản của bạn đang bị tạm ngưng${currentUser.suspendedReason ? ` (${currentUser.suspendedReason})` : ""}. Chức năng nâng cấp gói tạm thời bị vô hiệu hóa.`
              : `Your account is suspended${currentUser.suspendedReason ? ` (${currentUser.suspendedReason})` : ""}. Plan upgrades are disabled.`}
          </section>
        ) : null}

        {/* Pricing Panels */}
        <section aria-label={vi ? "Các gói dịch vụ" : "Subscription plans"} className="space-y-5">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-stretch">
            {tiers.map((tier) => {
              const Icon = tier.icon;
              const totalCents = priceMap[tier.id][cycle];
              const monthlyEqCents = getMonthlyEquivalentCents(totalCents, cycle);
              const isCurrent = activePlanTier === tier.id;
              const isCreating =
                (createOrderMutation.isPending && createOrderMutation.variables === tier.id) ||
                (openPortalMutation.isPending && hasActivePolarSubscription && tier.id !== "free");

              return (
                <div
                  key={tier.id}
                  className={cn(
                    "panel flex flex-col p-6",
                    tier.highlight && "border-t-2 border-t-primary",
                  )}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <span
                        className={cn(
                          "grid h-9 w-9 place-items-center rounded-md",
                          tier.highlight
                            ? "bg-primary/15 text-primary"
                            : "bg-muted text-foreground",
                        )}
                      >
                        <Icon className="h-4 w-4" aria-hidden="true" />
                      </span>
                      <div>
                        <h2 className="text-lg font-bold tracking-tight">{tier.name}</h2>
                        {isCurrent ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-success">
                            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                            {vi ? "Gói hiện tại" : "Current plan"}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {tier.badge ? (
                      <Badge
                        variant="secondary"
                        className="rounded px-2 py-0.5 text-[11px] text-primary"
                      >
                        {tier.badge}
                      </Badge>
                    ) : null}
                  </div>

                  <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                    {tier.tagline}
                  </p>

                  <div className="mt-5 border-b border-border pb-5">
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-display text-3xl font-bold tracking-tight tabular-nums sm:text-4xl">
                        {formatUsdCents(totalCents)}
                      </span>
                      {totalCents > 0 ? (
                        <span className="text-sm text-muted-foreground">{cycleSuffix}</span>
                      ) : (
                        <span className="text-sm text-muted-foreground">
                          {vi ? "/ 7 ngày" : "/ 7 days"}
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 min-h-[1.25rem] text-xs text-muted-foreground">
                      {totalCents === 0
                        ? vi
                          ? "Dùng thử 7 ngày miễn phí, không cần thẻ"
                          : "7-day free trial, no card required"
                        : cycle === "monthly"
                          ? vi
                            ? "Thanh toán USD linh hoạt · Hủy bất cứ lúc nào"
                            : "Flexible monthly USD billing · Cancel anytime"
                          : vi
                            ? `Chỉ tương đương ~${formatUsdCents(monthlyEqCents)}/tháng`
                            : `Equivalent to ~${formatUsdCents(monthlyEqCents)}/mo`}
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
                          {hasActivePolarSubscription
                            ? vi
                              ? "Đang mở Polar Portal…"
                              : "Opening Polar Portal…"
                            : vi
                              ? "Đang chuyển đến Polar…"
                              : "Opening Polar checkout…"}
                        </>
                      ) : isAdminAccount ? (
                        tier.id === "free" ? (
                          vi ? (
                            "Vào Bảng điều khiển Admin"
                          ) : (
                            "Open Admin Console"
                          )
                        ) : (
                          <>
                            <ShieldCheck className="h-4 w-4 text-primary" aria-hidden="true" />
                            {vi ? "Đã bao gồm (Quyền Admin)" : "Included in Admin"}
                          </>
                        )
                      ) : tier.id === "free" ? (
                        isAuthenticated ? (
                          currentUser.isPlanExpired ? (
                            vi ? (
                              "Đã hết 7 ngày dùng thử"
                            ) : (
                              "7-day trial ended"
                            )
                          ) : vi ? (
                            "Vào quản lý kênh"
                          ) : (
                            "Go to Channels"
                          )
                        ) : vi ? (
                          "Dùng thử 7 ngày miễn phí"
                        ) : (
                          "Start 7-day free trial"
                        )
                      ) : hasActivePolarSubscription ? (
                        isCurrent ? (
                          vi ? (
                            `Quản lý gói ${tier.name}`
                          ) : (
                            `Manage ${tier.name}`
                          )
                        ) : vi ? (
                          `Chuyển sang ${tier.name}`
                        ) : (
                          `Switch to ${tier.name}`
                        )
                      ) : isCurrent ? (
                        vi ? (
                          `Gia hạn gói ${tier.name}`
                        ) : (
                          `Renew ${tier.name}`
                        )
                      ) : vi ? (
                        `Nâng cấp lên ${tier.name}`
                      ) : (
                        `Upgrade to ${tier.name}`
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
                <p className="font-semibold text-foreground">
                  {vi
                    ? "Cần theo dõi trên 35 kênh cho Agency hoặc MCN?"
                    : "Need more than 35 monitored channels for an Agency or MCN?"}
                </p>
                <p className="text-muted-foreground">
                  {vi
                    ? "Liên hệ quản trị viên để thiết lập gói Custom kèm hạn mức kênh riêng và tài nguyên ghi hình tách biệt."
                    : "Contact an administrator for a dedicated custom quota tailored to high-volume recording teams."}
                </p>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-medium text-foreground">
                <CreditCard className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                {vi ? "Visa · Mastercard · Apple Pay" : "Cards · Apple Pay · Google Pay"}
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 font-medium text-foreground">
                <ShieldCheck className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                {vi ? "Bảo mật bởi Polar.sh" : "Secured by Polar.sh"}
              </span>
            </div>
          </div>

          {!polarConfigured && (!isAdminPreview || isAdminAccount) ? (
            <div
              role="status"
              className="rounded-lg border border-warn/35 bg-warn/10 px-4 py-3 text-xs text-warn"
            >
              {isAdminAccount
                ? vi
                  ? "Cổng thanh toán Polar.sh đang chờ quản trị viên hoàn tất cấu hình mã sản phẩm (POLAR_ACCESS_TOKEN & POLAR_PRODUCT_*)."
                  : "Polar.sh checkout is awaiting administrator product configuration (POLAR_ACCESS_TOKEN & POLAR_PRODUCT_*)."
                : vi
                  ? "Cổng thanh toán nâng cấp đang tạm bảo trì. Vui lòng quay lại sau ít phút."
                  : "Upgrade checkout is temporarily unavailable. Please check back shortly."}
            </div>
          ) : null}
        </section>

        {/* Recent Billing Orders */}
        {isAuthenticated && myOrdersQuery.data && myOrdersQuery.data.length > 0 ? (
          <section className="cv-section space-y-4">
            <div className="space-y-1">
              <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                {vi ? "Đơn hàng gần đây" : "Recent orders"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {vi
                  ? "Lịch sử các giao dịch nâng cấp gói gần nhất của bạn."
                  : "Your most recent upgrade orders and payment status."}
              </p>
            </div>

            <div className="panel overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <caption className="sr-only">
                    {vi ? "Lịch sử đơn hàng của bạn" : "Your recent billing orders"}
                  </caption>
                  <thead>
                    <tr className="border-b border-border bg-surface-2/60">
                      <th scope="col" className="px-5 py-3 font-semibold text-foreground">
                        {vi ? "Mã đơn" : "Order code"}
                      </th>
                      <th scope="col" className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Gói" : "Plan"}
                      </th>
                      <th scope="col" className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Số tiền" : "Amount"}
                      </th>
                      <th scope="col" className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Trạng thái" : "Status"}
                      </th>
                      <th
                        scope="col"
                        className="px-4 py-3 text-right font-semibold text-foreground"
                      >
                        {vi ? "Thao tác" : "Action"}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/70">
                    {myOrdersQuery.data.slice(0, 8).map((order) => (
                      <tr key={order.id} className="hover:bg-muted/30">
                        <td
                          translate="no"
                          className="px-5 py-3 font-mono text-xs font-semibold text-foreground"
                        >
                          {order.order_code}
                        </td>
                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          {formatPlanName(order.plan_tier)} ({order.duration_days}{" "}
                          {vi ? "ngày" : "days"})
                        </td>
                        <td className="px-4 py-3 font-mono text-xs font-semibold tabular-nums text-foreground">
                          {formatOrderAmount(order)}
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
                            {formatOrderStatus(order.status, vi)}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right">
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
                                  {vi ? "Tiếp tục thanh toán" : "Resume checkout"}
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
                                {vi ? "Huỷ đơn" : "Cancel"}
                              </Button>
                            </div>
                          ) : (
                            <span className="font-mono text-xs tabular-nums text-muted-foreground">
                              {fmtOrderDate(order.paid_at || order.created_at, vi)}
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
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "So sánh chi tiết các gói" : "Detailed plan comparison"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Mọi gói đều bảo mật dữ liệu riêng tư theo từng tài khoản và hỗ trợ xem lại trên nhiều thiết bị."
                : "Every plan keeps your account private and supports smooth playback across all your devices."}
            </p>
          </div>

          <div className="panel overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[540px] text-left text-sm">
                <caption className="sr-only">
                  {vi ? "So sánh chi tiết các gói dịch vụ" : "Detailed plan comparison"}
                </caption>
                <thead>
                  <tr className="border-b border-border bg-surface-2/60">
                    <th scope="col" className="px-5 py-3.5 font-semibold text-foreground">
                      {vi ? "Tính năng" : "Feature"}
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3.5 text-center font-semibold text-foreground"
                    >
                      {vi ? "Dùng thử (7 ngày)" : "Free Trial (7d)"}
                    </th>
                    <th scope="col" className="px-4 py-3.5 text-center font-semibold text-primary">
                      Pro
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3.5 text-center font-semibold text-foreground"
                    >
                      Studio
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {comparisonRows.map((row) => (
                    <tr key={row.label} className="transition-colors hover:bg-muted/30">
                      <th scope="row" className="px-5 py-3.5 font-medium text-foreground">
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
                                  <span className="sr-only">{vi ? "Có hỗ trợ" : "Included"}</span>
                                </>
                              ) : (
                                <>
                                  <X
                                    className="mx-auto h-4 w-4 text-muted-foreground/45"
                                    aria-hidden="true"
                                  />
                                  <span className="sr-only">
                                    {vi ? "Không bao gồm" : "Not included"}
                                  </span>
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
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "Câu hỏi thường gặp" : "Frequently asked questions"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Giải đáp nhanh về thanh toán quốc tế qua Polar, hạn mức kênh và lưu trữ."
                : "Quick answers about global Polar checkout, channel caps, and recording storage."}
            </p>
          </div>

          <div className="panel divide-y divide-border overflow-hidden">
            {faqs.map((item, idx) => {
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
                    className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-sm font-semibold text-foreground transition-colors hover:bg-muted/40 sm:px-6"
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
      </div>
    </PublicPageShell>
  );
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Crown,
  Loader2,
  QrCode,
  Radio,
  ShieldCheck,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { PublicPageShell } from "@/components/public-page-shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { describeApiError } from "@/lib/api-error";
import { useLang } from "@/lib/i18n";
import { qk } from "@/lib/queries";
import {
  createBillingOrder,
  getBillingOrder,
  getBillingPlans,
  listMyBillingOrders,
  type BillingCycle,
  type BillingPlanId,
  type PaymentOrderDto,
} from "@/lib/repositories/billing";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

type PricingSearch = {
  cycle?: BillingCycle;
};

const VALID_CYCLES: readonly BillingCycle[] = ["monthly", "quarterly", "yearly"];
const DATE_FMT_VI = new Intl.DateTimeFormat("vi-VN");
const DATE_FMT_EN = new Intl.DateTimeFormat("en-US");

function fmtOrderDate(iso: string, vi: boolean): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return (vi ? DATE_FMT_VI : DATE_FMT_EN).format(d);
}

function formatPlanName(tier: string): string {
  const norm = tier.toLowerCase();
  if (norm === "pro") return "Pro";
  if (norm === "unlimited") return "Unlimited";
  return "Free";
}

function formatOrderStatus(status: string, vi: boolean): string {
  switch (status) {
    case "paid":
      return vi ? "Đã thanh toán" : "Paid";
    case "pending":
      return vi ? "Chờ thanh toán" : "Pending";
    case "expired":
      return vi ? "Hết hạn" : "Expired";
    case "cancelled":
      return vi ? "Đã huỷ" : "Cancelled";
    default:
      return status;
  }
}

export const Route = createFileRoute("/pricing")({
  validateSearch: (search: Record<string, unknown>): PricingSearch => {
    if (
      typeof search.cycle === "string" &&
      (VALID_CYCLES as readonly string[]).includes(search.cycle) &&
      search.cycle !== "monthly"
    ) {
      return { cycle: search.cycle as BillingCycle };
    }
    return {};
  },
  head: () => ({
    meta: [
      { title: "Pricing — StreamKeeper" },
      {
        name: "description",
        content: "Transparent plans for automated 24/7 livestream recording and MP4 archival.",
      },
      { property: "og:title", content: "Pricing — StreamKeeper" },
      {
        property: "og:description",
        content: "Transparent plans for automated 24/7 livestream recording and MP4 archival.",
      },
    ],
  }),
  component: PricingPage,
});

const FALLBACK_PRICES: Record<BillingPlanId, Record<BillingCycle, number>> = {
  free: { monthly: 0, quarterly: 0, yearly: 0 },
  pro: { monthly: 79_000, quarterly: 199_000, yearly: 699_000 },
  unlimited: { monthly: 249_000, quarterly: 649_000, yearly: 2_290_000 },
};

function formatVnd(amount: number): string {
  if (amount <= 0) return "0đ";
  return `${new Intl.NumberFormat("vi-VN").format(amount)}đ`;
}

function getMonthlyEquivalent(amount: number, cycle: BillingCycle): number {
  if (amount <= 0) return 0;
  if (cycle === "quarterly") return Math.round(amount / 3);
  if (cycle === "yearly") return Math.round(amount / 12);
  return amount;
}

function formatCountdown(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function CheckoutCountdown({ expiresAt, onExpired }: { expiresAt: string; onExpired: () => void }) {
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000)),
  );
  const firedRef = useRef(false);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  useEffect(() => {
    firedRef.current = false;
    const tick = () => {
      const next = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
      setRemaining(next);
      if (next <= 0 && !firedRef.current) {
        firedRef.current = true;
        onExpiredRef.current();
      }
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [expiresAt]);

  return (
    <strong className="font-mono font-semibold tabular-nums text-foreground">
      {formatCountdown(remaining)}
    </strong>
  );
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

  const [cycle, setCycle] = useState<BillingCycle>(routeSearch.cycle ?? "monthly");
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const [activeOrder, setActiveOrder] = useState<PaymentOrderDto | null>(null);
  const [expiredOrderCode, setExpiredOrderCode] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const paidToastCodeRef = useRef<string | null>(null);

  const plansQuery = useQuery({
    queryKey: ["billing", "plans"],
    queryFn: ({ signal }) => getBillingPlans(signal),
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const myOrdersQuery = useQuery({
    queryKey: ["billing", "orders", "me"],
    queryFn: ({ signal }) => listMyBillingOrders(signal),
    enabled: isAuthenticated,
    staleTime: 30_000,
    retry: 1,
  });

  const createOrderMutation = useMutation({
    mutationFn: (planTier: "pro" | "unlimited") =>
      createBillingOrder({
        plan_tier: planTier,
        billing_cycle: cycle,
        provider: plansQuery.data?.vietqr_configured ? "vietqr" : "manual",
      }),
    onSuccess: (order) => {
      setExpiredOrderCode(null);
      setActiveOrder(order);
      void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const isLocalExpired = Boolean(
    activeOrder &&
    (expiredOrderCode === activeOrder.order_code ||
      Date.parse(activeOrder.expires_at) <= Date.now()),
  );

  // Poll order status every 5 seconds while checkout dialog is open, pending, and not expired
  const orderPollQuery = useQuery({
    queryKey: ["billing", "order", activeOrder?.order_code],
    queryFn: ({ signal }) => getBillingOrder(activeOrder!.order_code, signal),
    enabled: Boolean(activeOrder && activeOrder.status === "pending" && !isLocalExpired),
    refetchInterval: 5000,
    refetchIntervalInBackground: false,
    retry: 1,
  });

  const resolvedOrder =
    activeOrder && orderPollQuery.data?.order_code === activeOrder.order_code
      ? orderPollQuery.data
      : activeOrder;
  const isOrderExpired = Boolean(
    resolvedOrder &&
    (resolvedOrder.status === "expired" || (resolvedOrder.status === "pending" && isLocalExpired)),
  );

  useEffect(() => {
    const polled = orderPollQuery.data;
    if (!polled || polled.status !== "paid") return;
    if (paidToastCodeRef.current === polled.order_code) return;
    paidToastCodeRef.current = polled.order_code;
    toast.success(
      vi
        ? "Thanh toán thành công! Gói của bạn đã được kích hoạt."
        : "Payment confirmed! Your plan is now active.",
    );
    void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
    void queryClient.invalidateQueries({ queryKey: ["billing", "orders", "me"] });
  }, [orderPollQuery.data, queryClient, vi]);

  const priceMap: Record<BillingPlanId, Record<BillingCycle, number>> = {
    free: FALLBACK_PRICES.free,
    pro: FALLBACK_PRICES.pro,
    unlimited: FALLBACK_PRICES.unlimited,
  };
  if (plansQuery.data?.plans) {
    for (const p of plansQuery.data.plans) {
      priceMap[p.id] = p.prices_vnd;
    }
  }

  const activePlanTier: BillingPlanId | null = isAuthenticated ? currentUser.planTier : null;

  function handleSelectPlan(planId: BillingPlanId) {
    if (planId === "free") {
      void navigate({ to: isAuthenticated ? "/targets" : "/login" });
      return;
    }
    if (!isAuthenticated) {
      void navigate({ to: "/login", search: { redirect: "/pricing" } });
      return;
    }
    createOrderMutation.mutate(planId);
  }

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast.success(vi ? "Đã sao chép" : "Copied to clipboard");
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      toast.error(vi ? "Không thể sao chép" : "Failed to copy");
    }
  }

  const cycles: ReadonlyArray<{
    id: BillingCycle;
    label: string;
    badge?: string;
  }> = [
    { id: "monthly", label: vi ? "1 tháng" : "Monthly" },
    { id: "quarterly", label: vi ? "3 tháng" : "Quarterly", badge: "-16%" },
    { id: "yearly", label: vi ? "1 năm" : "Yearly", badge: "-26%" },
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
      name: "Free",
      tagline: vi
        ? "Trải nghiệm ghi hình tự động hoàn toàn miễn phí."
        : "Try automated 24/7 livestream recording at zero cost.",
      icon: Zap,
      features: vi
        ? [
            "Tối đa 2 kênh theo dõi tự động",
            "Ghi hình 24/7 chất lượng gốc",
            "Xem lại trực tuyến mượt mà trên trình duyệt",
            "Lưu trữ tự động, không cần cài đặt",
            "Đăng nhập nhanh bằng Google",
          ]
        : [
            "Up to 2 automated monitored channels",
            "24/7 original-quality recording",
            "Smooth online browser playback",
            "Automatic cloud archiving",
            "Fast Google sign-in",
          ],
    },
    {
      id: "pro",
      name: "Pro",
      tagline: vi
        ? "Dành cho Creator, Reviewer và Editor cần tải MP4 nhanh."
        : "Built for Creators, Reviewers, and Editors who need MP4 downloads.",
      badge: vi ? "Phổ biến nhất" : "Most popular",
      highlight: true,
      icon: Radio,
      features: vi
        ? [
            "Tối đa 10 kênh theo dõi đồng thời",
            "Mở khóa xuất và tải video MP4 không giới hạn",
            "Ưu tiên ghi hình chất lượng gốc 1080p60",
            "Lưu trữ đám mây tự động hoàn toàn",
            "Dữ liệu riêng tư theo từng tài khoản",
          ]
        : [
            "Up to 10 concurrent monitored channels",
            "Unlimited MP4 downloads",
            "Prioritized 1080p60 original-quality capture",
            "Automatic cloud storage",
            "Private per-account workspace",
          ],
    },
    {
      id: "unlimited",
      name: "Unlimited",
      tagline: vi
        ? "Cho Agency, Team MCN và kho lưu trữ quy mô lớn."
        : "Designed for Agencies, MCN teams, and high-volume archives.",
      icon: Crown,
      features: vi
        ? [
            "Không giới hạn số lượng kênh theo dõi",
            "Toàn bộ quyền lợi của gói Pro",
            "Ưu tiên tốc độ tạo file MP4",
            "Không gian lưu trữ tách biệt, riêng tư",
            "Hỗ trợ kỹ thuật ưu tiên từ quản trị viên",
          ]
        : [
            "Unlimited monitored channels",
            "Everything included in Pro",
            "High-priority MP4 download queue",
            "Dedicated private account isolation",
            "Priority administrator technical support",
          ],
    },
  ];

  const comparisonRows: ReadonlyArray<{
    label: string;
    free: string | boolean;
    pro: string | boolean;
    unlimited: string | boolean;
  }> = [
    {
      label: vi ? "Số kênh theo dõi tự động" : "Monitored channels",
      free: vi ? "2 kênh" : "2 channels",
      pro: vi ? "10 kênh" : "10 channels",
      unlimited: vi ? "Không giới hạn" : "Unlimited",
    },
    {
      label: vi ? "Chất lượng ghi hình" : "Capture quality",
      free: vi ? "Bản gốc (HD/FHD)" : "Original (HD/FHD)",
      pro: vi ? "Bản gốc 1080p60" : "Original 1080p60",
      unlimited: vi ? "Bản gốc 1080p60" : "Original 1080p60",
    },
    {
      label: vi ? "Xem lại trực tuyến trên trình duyệt" : "Online browser playback",
      free: true,
      pro: true,
      unlimited: true,
    },
    {
      label: vi ? "Xuất và tải file MP4" : "MP4 export and download",
      free: false,
      pro: true,
      unlimited: true,
    },
    {
      label: vi ? "Lưu trữ đám mây tự động" : "Automatic cloud archiving",
      free: true,
      pro: true,
      unlimited: true,
    },
    {
      label: vi ? "Ưu tiên ghi hình tốc độ cao" : "Priority recording capacity",
      free: false,
      pro: true,
      unlimited: true,
    },
    {
      label: vi ? "Hỗ trợ ưu tiên" : "Priority support",
      free: false,
      pro: false,
      unlimited: true,
    },
  ];

  const faqs: ReadonlyArray<{ q: string; a: string }> = vi
    ? [
        {
          q: "Tôi có cần cấu hình máy chủ hay cài đặt phần mềm không?",
          a: "Không. Toàn bộ quá trình ghi hình và lưu trữ đã được StreamKeeper vận hành tự động trên đám mây. Bạn chỉ cần thêm tên kênh muốn theo dõi và xem lại ngay trên trình duyệt.",
        },
        {
          q: "Thanh toán và kích hoạt gói diễn ra như thế nào?",
          a: "Khi bạn chọn nâng cấp, hệ thống tạo một mã thanh toán riêng có hiệu lực 10 phút. Sau khi bạn chuyển khoản đúng nội dung qua VietQR hoặc được quản trị viên xác nhận, gói sẽ tự động kích hoạt ngay lập tức.",
        },
        {
          q: "Nếu gói Pro / Unlimited hết hạn thì các bản ghi cũ có bị mất không?",
          a: "Tài khoản sẽ tự động chuyển về hạn mức gói Free (giới hạn 2 kênh mới và khóa nút xuất MP4), nhưng danh sách kênh và các bản ghi hiện có vẫn được giữ nguyên để bạn xem lại.",
        },
        {
          q: "Tôi có thể gia hạn sớm hoặc nâng từ Pro lên Unlimited không?",
          a: "Có. Khi gia hạn cùng gói trước khi hết hạn, số ngày mới sẽ được cộng dồn trực tiếp vào hạn sử dụng hiện tại của bạn.",
        },
      ]
    : [
        {
          q: "Do I need to set up a server or install any software?",
          a: "No. All recording and cloud archiving run automatically on StreamKeeper. Simply add the channels you want to monitor and watch recordings directly in your browser.",
        },
        {
          q: "How does checkout and plan activation work?",
          a: "Selecting a paid plan generates a unique payment code valid for 10 minutes. Once verified via VietQR or confirmed by an administrator, your plan upgrades automatically.",
        },
        {
          q: "What happens to my recordings if my paid plan expires?",
          a: "Your account gracefully falls back to Free tier limits (2 channels, MP4 export locked). Your existing monitored channels and recordings remain viewable.",
        },
        {
          q: "Can I renew early without losing remaining days?",
          a: "Yes. Renewing the same plan tier before expiration extends your active expiration date by the full purchased duration.",
        },
      ];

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

  const content = (
    <>
      <div className="space-y-12 sm:space-y-14">
        {/* Header + Billing cycle switcher */}
        <section className="flex flex-col justify-between gap-6 border-b border-border pb-8 lg:flex-row lg:items-end">
          <div className="max-w-2xl space-y-2.5">
            <p className="text-xs font-medium text-primary">
              {vi ? "Bảng giá minh bạch" : "Transparent pricing"}
            </p>
            <h1 className="text-2xl font-bold tracking-tight text-foreground sm:text-3xl lg:text-4xl">
              {vi
                ? "Ghi hình livestream 24/7, trả phí đúng nhu cầu"
                : "Automated 24/7 livestream archiving at fair pricing"}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground sm:text-base">
              {vi
                ? "Bắt đầu miễn phí hôm nay. Nâng cấp lên Pro hoặc Unlimited bất cứ lúc nào để theo dõi nhiều kênh hơn và tải video MP4 không giới hạn."
                : "Start free today. Upgrade to Pro or Unlimited anytime for higher channel quotas and unlimited MP4 downloads."}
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
            className="panel grid grid-cols-2 gap-4 bg-surface-2/40 p-4 sm:grid-cols-4 sm:p-5"
          >
            <div>
              <div className="text-[11px] text-muted-foreground">
                {vi ? "Gói đang sử dụng" : "Active plan"}
              </div>
              <div className="mt-1 flex items-center gap-2">
                <Badge
                  variant="secondary"
                  className="rounded px-2.5 py-0.5 text-xs font-semibold text-primary"
                >
                  {formatPlanName(currentUser.planTier)}
                </Badge>
              </div>
            </div>
            <div>
              <div className="text-[11px] text-muted-foreground">
                {vi ? "Hạn mức kênh" : "Channel quota"}
              </div>
              <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
                {currentUser.targetsUsed} /{" "}
                {currentUser.maxTargets === 0 ? "∞" : currentUser.maxTargets}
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
              <div className="mt-1 font-mono text-sm font-medium tabular-nums text-foreground">
                {currentUser.planExpiresAt
                  ? fmtOrderDate(currentUser.planExpiresAt, vi)
                  : currentUser.planTier === "free"
                    ? vi
                      ? "Không giới hạn thời gian"
                      : "No expiration"
                    : "∞"}
              </div>
            </div>
          </section>
        ) : null}

        {/* Pricing Panels */}
        <section
          aria-label={vi ? "Các gói dịch vụ" : "Subscription plans"}
          className="grid grid-cols-1 gap-5 lg:grid-cols-3 lg:items-stretch"
        >
          {tiers.map((tier) => {
            const Icon = tier.icon;
            const totalPrice = priceMap[tier.id][cycle];
            const monthlyEq = getMonthlyEquivalent(totalPrice, cycle);
            const isCurrent = activePlanTier === tier.id;
            const isCreating =
              createOrderMutation.isPending && createOrderMutation.variables === tier.id;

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
                        tier.highlight ? "bg-primary/15 text-primary" : "bg-muted text-foreground",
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

                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">{tier.tagline}</p>

                <div className="mt-5 border-b border-border pb-5">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-display text-3xl font-bold tracking-tight tabular-nums sm:text-4xl">
                      {formatVnd(totalPrice)}
                    </span>
                    {totalPrice > 0 ? (
                      <span className="text-sm text-muted-foreground">{cycleSuffix}</span>
                    ) : null}
                  </div>
                  <p className="mt-1.5 min-h-[1.25rem] text-xs text-muted-foreground">
                    {totalPrice === 0
                      ? vi
                        ? "Miễn phí mãi mãi, không cần thẻ"
                        : "Free forever, no card required"
                      : cycle === "monthly"
                        ? vi
                          ? "Gia hạn linh hoạt từng 30 ngày"
                          : "Flexible 30-day billing"
                        : vi
                          ? `Chỉ tương đương ~${formatVnd(monthlyEq)}/tháng`
                          : `Equivalent to ~${formatVnd(monthlyEq)}/mo`}
                  </p>
                </div>

                <ul className="mt-5 flex-1 space-y-2.5 text-sm">
                  {tier.features.map((feat) => (
                    <li key={feat} className="flex items-start gap-2.5 text-foreground/90">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                      <span className="leading-snug">{feat}</span>
                    </li>
                  ))}
                </ul>

                <div className="mt-6 pt-2">
                  <Button
                    type="button"
                    variant={tier.highlight ? "default" : "outline"}
                    className="h-10 w-full font-semibold"
                    disabled={isCreating}
                    onClick={() => handleSelectPlan(tier.id)}
                  >
                    {isCreating ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        {vi ? "Đang tạo đơn…" : "Creating order…"}
                      </>
                    ) : tier.id === "free" ? (
                      isAuthenticated ? (
                        vi ? (
                          "Vào quản lý kênh"
                        ) : (
                          "Go to Channels"
                        )
                      ) : vi ? (
                        "Bắt đầu miễn phí"
                      ) : (
                        "Start for free"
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
        </section>

        {/* Recent Billing Orders */}
        {isAuthenticated && myOrdersQuery.data && myOrdersQuery.data.length > 0 ? (
          <section className="space-y-4">
            <div className="space-y-1">
              <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                {vi ? "Đơn hàng gần đây" : "Recent orders"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {vi
                  ? "Lịch sử các yêu cầu nâng cấp gói gần nhất của bạn."
                  : "Your most recent upgrade orders and payment status."}
              </p>
            </div>

            <div className="panel overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[560px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-border bg-surface-2/60">
                      <th className="px-5 py-3 font-semibold text-foreground">
                        {vi ? "Mã đơn" : "Order code"}
                      </th>
                      <th className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Gói" : "Plan"}
                      </th>
                      <th className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Số tiền" : "Amount"}
                      </th>
                      <th className="px-4 py-3 font-semibold text-foreground">
                        {vi ? "Trạng thái" : "Status"}
                      </th>
                      <th className="px-4 py-3 text-right font-semibold text-foreground">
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
                          {formatVnd(order.amount_vnd)}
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
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                setExpiredOrderCode(null);
                                setActiveOrder(order);
                              }}
                            >
                              {vi ? "Xem mã" : "View code"}
                            </Button>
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
        <section className="space-y-4">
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
                <thead>
                  <tr className="border-b border-border bg-surface-2/60">
                    <th className="px-5 py-3.5 font-semibold text-foreground">
                      {vi ? "Tính năng" : "Feature"}
                    </th>
                    <th className="px-4 py-3.5 text-center font-semibold text-foreground">Free</th>
                    <th className="px-4 py-3.5 text-center font-semibold text-primary">Pro</th>
                    <th className="px-4 py-3.5 text-center font-semibold text-foreground">
                      Unlimited
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {comparisonRows.map((row) => (
                    <tr key={row.label} className="transition-colors hover:bg-muted/30">
                      <td className="px-5 py-3.5 font-medium text-foreground">{row.label}</td>
                      {(["free", "pro", "unlimited"] as const).map((col) => {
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
        <section className="space-y-4">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "Câu hỏi thường gặp" : "Frequently asked questions"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Giải đáp nhanh về cách hoạt động, thanh toán và gia hạn."
                : "Quick answers about billing, upgrades, and recording storage."}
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

      {/* Checkout Dialog */}
      <Dialog
        open={Boolean(resolvedOrder)}
        onOpenChange={(open) => {
          if (!open) {
            setActiveOrder(null);
            setExpiredOrderCode(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          {resolvedOrder ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  {resolvedOrder.status === "paid" ? (
                    <CheckCircle2 className="h-5 w-5 text-success" aria-hidden="true" />
                  ) : (
                    <QrCode className="h-5 w-5 text-primary" aria-hidden="true" />
                  )}
                  <span>
                    {resolvedOrder.status === "paid"
                      ? vi
                        ? "Nâng cấp thành công!"
                        : "Upgrade complete!"
                      : vi
                        ? `Đơn nâng cấp gói ${formatPlanName(resolvedOrder.plan_tier)}`
                        : `Upgrade to ${formatPlanName(resolvedOrder.plan_tier)}`}
                  </span>
                </DialogTitle>
                <DialogDescription>
                  {resolvedOrder.status === "paid"
                    ? vi
                      ? "Tài khoản của bạn đã được mở khóa quyền lợi mới."
                      : "Your account entitlements have been updated."
                    : vi
                      ? "Lưu lại mã thanh toán bên dưới. Trạng thái sẽ tự động cập nhật ngay khi giao dịch hoàn tất."
                      : "Keep your payment code below. Status updates automatically once your transfer is confirmed."}
                </DialogDescription>
              </DialogHeader>

              {resolvedOrder.status === "paid" ? (
                <div className="space-y-4 py-2">
                  <div className="rounded-lg border border-success/30 bg-success/10 p-4 text-center text-sm text-success">
                    {vi
                      ? `Đã kích hoạt gói ${formatPlanName(resolvedOrder.plan_tier)} (+${resolvedOrder.duration_days} ngày).`
                      : `Activated ${formatPlanName(resolvedOrder.plan_tier)} (+${resolvedOrder.duration_days} days).`}
                  </div>
                  <Button
                    type="button"
                    className="w-full"
                    onClick={() => {
                      setActiveOrder(null);
                      void navigate({ to: "/targets" });
                    }}
                  >
                    {vi ? "Bắt đầu sử dụng ngay" : "Go to Channels"}
                  </Button>
                </div>
              ) : isOrderExpired ? (
                <div className="space-y-4 py-2">
                  <div
                    role="alert"
                    className="rounded-lg border border-warn/35 bg-warn/10 p-4 text-center text-sm text-warn"
                  >
                    {vi
                      ? `Phiên thanh toán ${resolvedOrder.order_code} đã hết hạn sau 10 phút. Vui lòng tạo mã thanh toán mới để tiếp tục.`
                      : `Checkout session ${resolvedOrder.order_code} expired after 10 minutes. Generate a new payment code to continue.`}
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className="flex-1"
                      onClick={() => setActiveOrder(null)}
                    >
                      {vi ? "Đóng" : "Close"}
                    </Button>
                    <Button
                      type="button"
                      className="flex-1"
                      disabled={createOrderMutation.isPending}
                      onClick={() => createOrderMutation.mutate(resolvedOrder.plan_tier)}
                    >
                      {createOrderMutation.isPending ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : null}
                      {vi ? "Tạo mã mới" : "Create new code"}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* VietQR image if configured */}
                  {resolvedOrder.qr_url ? (
                    <div className="flex flex-col items-center rounded-lg border border-border bg-background p-4">
                      <img
                        src={resolvedOrder.qr_url}
                        alt={vi ? "Mã VietQR thanh toán" : "VietQR payment code"}
                        width={224}
                        height={224}
                        decoding="async"
                        className="h-56 w-56 rounded-md object-contain"
                      />
                      <p className="mt-2 text-xs text-muted-foreground">
                        {vi
                          ? "Quét bằng ứng dụng ngân hàng để tự động điền số tiền và nội dung"
                          : "Scan with any VietQR banking app to auto-fill amount and memo"}
                      </p>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-primary/25 bg-primary/8 p-3.5 text-xs leading-relaxed text-foreground">
                      <div className="flex items-start gap-2.5">
                        <ShieldCheck
                          className="mt-0.5 h-4 w-4 shrink-0 text-primary"
                          aria-hidden="true"
                        />
                        <p>
                          {vi
                            ? "Đơn hàng của bạn đã được ghi nhận. Vui lòng gửi mã đơn bên dưới cho quản trị viên để hoàn tất thanh toán và kích hoạt gói."
                            : "Your order has been recorded. Share the order code below with an administrator to complete activation."}
                        </p>
                      </div>
                    </div>
                  )}

                  {/* Order summary & copyable fields */}
                  <div className="space-y-2.5 rounded-lg border border-border bg-surface-2/50 p-4 text-sm">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{vi ? "Số tiền" : "Amount"}</span>
                      <span className="font-bold tabular-nums text-foreground">
                        {formatVnd(resolvedOrder.amount_vnd)}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{vi ? "Thời hạn" : "Duration"}</span>
                      <span className="font-medium tabular-nums text-foreground">
                        {resolvedOrder.duration_days} {vi ? "ngày" : "days"}
                      </span>
                    </div>

                    {resolvedOrder.bank_name ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">{vi ? "Ngân hàng" : "Bank"}</span>
                        <span className="font-medium text-foreground">
                          {resolvedOrder.bank_name}
                        </span>
                      </div>
                    ) : null}

                    {resolvedOrder.bank_account ? (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted-foreground">
                          {vi ? "Số tài khoản" : "Account"}
                        </span>
                        <button
                          type="button"
                          onClick={() => copyText("account", resolvedOrder.bank_account!)}
                          className="touch-expand inline-flex items-center gap-1.5 font-mono text-xs font-semibold text-foreground hover:text-primary"
                        >
                          <span translate="no">{resolvedOrder.bank_account}</span>
                          {copiedKey === "account" ? (
                            <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                          ) : (
                            <Copy
                              className="h-3.5 w-3.5 text-muted-foreground"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      </div>
                    ) : null}

                    <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
                      <span className="text-muted-foreground">
                        {vi ? "Nội dung CK / Mã đơn" : "Transfer memo / Code"}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText("memo", resolvedOrder.transfer_memo)}
                        className="touch-expand inline-flex items-center gap-1.5 rounded-md bg-primary/12 px-2.5 py-1 font-mono text-xs font-bold text-primary transition-colors hover:bg-primary/20"
                      >
                        <span translate="no">{resolvedOrder.transfer_memo}</span>
                        {copiedKey === "memo" ? (
                          <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <Clock className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                      <span>
                        {vi ? "Hết hạn sau" : "Expires in"}{" "}
                        <CheckoutCountdown
                          expiresAt={resolvedOrder.expires_at}
                          onExpired={() => setExpiredOrderCode(resolvedOrder.order_code)}
                        />
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-xs"
                      onClick={() => setActiveOrder(null)}
                    >
                      {vi ? "Đóng" : "Close"}
                    </Button>
                  </div>
                </div>
              )}
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );

  return <PublicPageShell>{content}</PublicPageShell>;
}

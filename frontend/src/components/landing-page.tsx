import { Link } from "@tanstack/react-router";
import { Check, Cloud, Film, Lock, Smartphone } from "lucide-react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useLang } from "@/lib/i18n";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

const LANDING_COPY = {
  vi: {
    pipelineStages: [
      {
        title: "Phát hiện lên sóng",
        subtitle: "Tự động theo dõi trạng thái kênh",
        badge: "Tự động",
        badgeClass: "bg-live/15 text-live",
        metric: "24/7",
      },
      {
        title: "Tự động ghi hình",
        subtitle: "Bắt đầu ghi ngay khi kênh phát sóng",
        badge: "Ghi hình",
        badgeClass: "bg-record/15 text-record",
        metric: "1080p60",
      },
      {
        title: "Xem lại trực tuyến",
        subtitle: "Phát mượt mà trên điện thoại và máy tính",
        badge: "Xem ngay",
        badgeClass: "bg-signal/15 text-signal",
        metric: "Mọi thiết bị",
      },
      {
        title: "Tải video MP4",
        subtitle: "Xuất tệp sắc nét, giữ nguyên chất lượng",
        badge: "MP4",
        badgeClass: "bg-success/15 text-success",
        metric: "Pro+",
      },
    ],
    steps: [
      {
        num: "01",
        title: "Thêm kênh theo dõi",
        desc: "Nhập @username hoặc tìm nhanh trong mục Khám phá để hệ thống đưa kênh vào danh sách theo dõi.",
      },
      {
        num: "02",
        title: "Tự động phát hiện và ghi hình",
        desc: "Hệ thống theo dõi tín hiệu 24/7 và bắt đầu ghi hình chất lượng gốc ngay khi kênh lên sóng.",
      },
      {
        num: "03",
        title: "Xem lại trực tuyến và tải MP4",
        desc: "Xem lại mượt mà ngay trên trình duyệt mọi lúc mọi nơi, hoặc tải file MP4 về máy chỉ với một chạm ở gói Pro.",
      },
    ],
    capabilities: [
      {
        icon: Film,
        title: "Ghi hình chất lượng gốc 1080p60",
        desc: "Giữ nguyên độ phân giải và âm thanh sắc nét nhất từ buổi phát sóng gốc, không làm giảm chất lượng.",
      },
      {
        icon: Cloud,
        title: "Lưu trữ đám mây tự động",
        desc: "Mọi bản ghi được lưu trữ an toàn và sắp xếp gọn gàng theo từng kênh — không cần tự thuê máy chủ hay cài đặt phức tạp.",
      },
      {
        icon: Lock,
        title: "Riêng tư & an toàn theo tài khoản",
        desc: "Danh sách kênh và kho video tách biệt hoàn toàn theo từng tài khoản, đăng nhập nhanh và bảo mật qua Google.",
      },
      {
        icon: Smartphone,
        title: "Mượt mà trên máy tính và điện thoại",
        desc: "Giao diện và trình phát video thích ứng linh hoạt với mọi màn hình, hỗ trợ đầy đủ chế độ sáng và tối.",
      },
    ],
    planPreviews: [
      {
        id: "free",
        name: "Free Trial",
        price: "$0",
        period: "/ 7 ngày",
        highlight: false,
        summary: "Dùng thử 7 ngày · 2 kênh",
        bullets: [
          "Ghi hình 24/7 chất lượng gốc trong 7 ngày",
          "Xem lại trực tuyến trên mọi thiết bị, không cần thẻ",
        ],
      },
      {
        id: "pro",
        name: "Pro",
        price: "$5.99",
        period: "/ tháng",
        highlight: true,
        summary: "10 kênh + Xuất MP4 không giới hạn",
        bullets: ["Tải video MP4 không giới hạn", "Ưu tiên ghi hình chất lượng gốc 1080p60"],
      },
      {
        id: "studio",
        name: "Studio",
        price: "$14.99",
        period: "/ tháng",
        highlight: false,
        summary: "35 kênh + Hàng đợi MP4 ưu tiên",
        bullets: ["Dành cho Agency và Team biên tập", "Toàn bộ quyền lợi gói Pro + hỗ trợ ưu tiên"],
      },
    ],
  },
  en: {
    pipelineStages: [
      {
        title: "Live Detection",
        subtitle: "Automatic live status checks",
        badge: "Auto",
        badgeClass: "bg-live/15 text-live",
        metric: "24/7",
      },
      {
        title: "Auto Recording",
        subtitle: "Starts recording as soon as a stream begins",
        badge: "Record",
        badgeClass: "bg-record/15 text-record",
        metric: "1080p60",
      },
      {
        title: "Online Playback",
        subtitle: "Smooth streaming on mobile and desktop",
        badge: "Watch",
        badgeClass: "bg-signal/15 text-signal",
        metric: "Any device",
      },
      {
        title: "MP4 Download",
        subtitle: "Export crisp video in original quality",
        badge: "MP4",
        badgeClass: "bg-success/15 text-success",
        metric: "Pro+",
      },
    ],
    steps: [
      {
        num: "01",
        title: "Add channels to monitor",
        desc: "Enter a handle or pick creators from Discovery to start automatic monitoring.",
      },
      {
        num: "02",
        title: "Detect and record automatically",
        desc: "StreamKeeper watches live status 24/7 and starts recording in original quality as soon as a creator goes live.",
      },
      {
        num: "03",
        title: "Watch online or download MP4",
        desc: "Watch smoothly in your browser on desktop or mobile, and download MP4 files with one click on Pro.",
      },
    ],
    capabilities: [
      {
        icon: Film,
        title: "Original 1080p60 capture quality",
        desc: "Preserves the highest available picture resolution and audio clarity directly from the broadcast.",
      },
      {
        icon: Cloud,
        title: "Automatic cloud storage",
        desc: "Recordings are saved and organized automatically by channel — zero servers or technical setup needed.",
      },
      {
        icon: Lock,
        title: "Private per-account workspace",
        desc: "Channels and saved videos remain strictly private to your account with fast, secure Google sign-in.",
      },
      {
        icon: Smartphone,
        title: "Built for desktop and mobile",
        desc: "Every screen and video player adapts smoothly across phones, tablets, and desktops in light or dark mode.",
      },
    ],
    planPreviews: [
      {
        id: "free",
        name: "Free Trial",
        price: "$0",
        period: "/ 7 days",
        highlight: false,
        summary: "7-day trial · 2 channels",
        bullets: [
          "24/7 original-quality recording for 7 days",
          "Smooth online playback on any device, no card required",
        ],
      },
      {
        id: "pro",
        name: "Pro",
        price: "$5.99",
        period: "/ month",
        highlight: true,
        summary: "10 channels + Unlimited MP4 export",
        bullets: ["Unlimited MP4 downloads", "Priority 1080p60 recording quality"],
      },
      {
        id: "studio",
        name: "Studio",
        price: "$14.99",
        period: "/ month",
        highlight: false,
        summary: "35 channels + Priority MP4 queue",
        bullets: ["Built for Agencies and editors", "All Pro features plus priority support"],
      },
    ],
  },
} as const;

export function LandingPage() {
  const lang = useLang();
  const vi = lang === "vi";
  const isAuthenticated = usePublicAuthState();
  const { isAdmin } = useCurrentUser({ enabled: isAuthenticated });
  const { billingVisible } = useBillingVisibility();
  const workspaceTo = isAdmin ? "/dashboard" : "/targets";
  const workspaceLabel = isAdmin
    ? vi
      ? "Vào bảng điều khiển"
      : "Open console"
    : vi
      ? "Quản lý kênh theo dõi"
      : "Manage channels";
  const copy = LANDING_COPY[vi ? "vi" : "en"];
  const pipelineStages = copy.pipelineStages.map((stage, idx) =>
    !billingVisible && idx === 3 ? { ...stage, metric: vi ? "7 ngày" : "7-day free" } : stage,
  );
  const steps = copy.steps.map((step, idx) =>
    !billingVisible && idx === 2
      ? {
          ...step,
          desc: vi
            ? "Xem lại mượt mà ngay trên trình duyệt mọi lúc mọi nơi, hoặc tải file MP4 về máy chỉ với một chạm."
            : "Watch smoothly in your browser on desktop or mobile, and download MP4 files with one click.",
        }
      : step,
  );
  const { capabilities, planPreviews } = copy;

  return (
    <PublicPageShell>
      <div className="space-y-16 sm:space-y-20">
        {/* Hero */}
        <section className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:items-center lg:gap-12">
          <div className="space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-medium text-primary">
                {vi ? "Ghi hình livestream tự động" : "Automated broadcast archiving"}
              </p>
              <h1 className="text-balance text-3xl font-bold leading-[1.1] tracking-tight text-foreground sm:text-4xl lg:text-5xl">
                {vi
                  ? "Tự động ghi hình mọi buổi livestream, không bỏ lỡ khung hình nào."
                  : "Record every livestream automatically, without missing a frame."}
              </h1>
              <p className="max-w-[58ch] text-sm leading-relaxed text-muted-foreground sm:text-base">
                {vi
                  ? "Theo dõi kênh TikTok Live 24/7, tự động ghi hình chất lượng gốc khi lên sóng, xem lại ngay trên trình duyệt và tải về MP4 khi cần — không cần tự cài đặt máy chủ."
                  : "Monitor TikTok Live channels 24/7, automatically record in original quality as soon as creators go live, watch right in your browser, and download MP4 files whenever you need — no server setup required."}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {isAuthenticated ? (
                <Button asChild size="lg">
                  <Link to={workspaceTo}>{workspaceLabel}</Link>
                </Button>
              ) : (
                <Button asChild size="lg">
                  <Link to="/login" search={{ mode: "register" } as never}>
                    {vi ? "Dùng thử 7 ngày miễn phí" : "Start 7-day free trial"}
                  </Link>
                </Button>
              )}
              {billingVisible ? (
                <Button asChild variant="outline" size="lg">
                  <Link to="/pricing">{vi ? "Xem bảng giá" : "View pricing"}</Link>
                </Button>
              ) : !isAuthenticated ? (
                <Button asChild variant="outline" size="lg">
                  <Link to="/login">{vi ? "Đăng nhập" : "Sign in"}</Link>
                </Button>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-4 border-t border-border pt-5 min-[380px]:grid-cols-3">
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight tabular-nums sm:text-xl">
                  1080p60
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {vi ? "Chất lượng gốc sắc nét" : "Crisp original quality"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight sm:text-xl">
                  {vi ? "Xem & Tải MP4" : "Watch & MP4"}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {vi ? "Xem trực tuyến hoặc tải về máy" : "Watch online or download"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight tabular-nums sm:text-xl">
                  24/7
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {vi ? "Tự động phát hiện lên sóng" : "Always-on live detection"}
                </div>
              </div>
            </div>
          </div>

          {/* Automated Capture Pipeline Panel */}
          <section
            aria-label={vi ? "Quy trình ghi hình tự động" : "Automated recording workflow"}
            className="panel overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-border bg-surface-2/70 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-live" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">
                  {vi ? "Quy trình ghi hình tự động" : "Automated Recording Flow"}
                </span>
              </div>
              <span className="text-xs font-medium text-success">
                {vi ? "Hoạt động 24/7" : "Always-on 24/7"}
              </span>
            </div>

            <div className="divide-y divide-border px-4">
              {pipelineStages.map((stage) => (
                <div
                  key={stage.title}
                  className="flex items-center justify-between gap-3 py-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-foreground">{stage.title}</div>
                    <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                      {stage.subtitle}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <span
                      className={cn(
                        "rounded px-2 py-0.5 text-[11px] font-semibold",
                        stage.badgeClass,
                      )}
                    >
                      {stage.badge}
                    </span>
                    <span className="w-20 text-right tabular-nums text-muted-foreground">
                      {stage.metric}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </section>

        {/* 3-Step Workflow */}
        <section className="cv-section space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "Cách hoạt động" : "How it works"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Thiết lập một lần, toàn bộ quá trình theo dõi và lưu trữ chạy hoàn toàn tự động."
                : "Set it up once and let automated monitoring and archiving handle every broadcast."}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {steps.map((step) => (
              <div key={step.num} className="panel space-y-2.5 p-5">
                <div className="font-display text-xs font-bold tabular-nums text-primary">
                  {step.num}
                </div>
                <h3 className="text-base font-bold tracking-tight text-foreground">{step.title}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">{step.desc}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Core Capabilities */}
        <section className="cv-section space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi
                ? "Sẵn sàng lưu trữ mọi buổi phát sóng"
                : "Built for reliable livestream archiving"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Từ lúc kênh lên sóng tới khi xem lại hay tải MP4, mọi bước đều mượt mà và ổn định."
                : "From live detection to smooth browser playback and MP4 downloads, everything works automatically."}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {capabilities.map((cap) => {
              const Icon = cap.icon;
              return (
                <div key={cap.title} className="panel flex items-start gap-4 p-5">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-bold text-foreground sm:text-base">{cap.title}</h3>
                    <p className="text-sm leading-relaxed text-muted-foreground">{cap.desc}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Pricing Preview (when billing is enabled) or Free Trial CTA (when billing is hidden) */}
        {billingVisible ? (
          <section className="cv-section space-y-5">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
              <div className="space-y-1">
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {vi ? "Lựa chọn gói phù hợp nhu cầu" : "Choose the plan that fits your volume"}
                </h2>
                <p className="text-sm text-muted-foreground">
                  {vi
                    ? "Dùng thử miễn phí 7 ngày với 2 kênh tự động, nâng cấp Pro hoặc Studio bất cứ lúc nào để ghi tiếp và tải MP4."
                    : "Try free for 7 days with 2 monitored channels, and upgrade to Pro or Studio anytime for continuous capture and MP4 downloads."}
                </p>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link to="/pricing">
                  {vi ? "So sánh chi tiết bảng giá" : "Compare all features"}
                </Link>
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {planPreviews.map((plan) => (
                <div
                  key={plan.id}
                  className={cn(
                    "panel flex flex-col justify-between p-5",
                    plan.highlight && "border-t-2 border-t-primary",
                  )}
                >
                  <div className="space-y-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="text-base font-bold">{plan.name}</h3>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {plan.summary}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-1.5">
                      <span className="font-display text-2xl font-bold tabular-nums">
                        {plan.price}
                      </span>
                      <span className="text-xs text-muted-foreground">{plan.period}</span>
                    </div>
                    <ul className="space-y-2 border-t border-border pt-3 text-xs text-muted-foreground">
                      {plan.bullets.map((b) => (
                        <li key={b} className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                          <span>{b}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="mt-5">
                    <Button
                      asChild
                      size="sm"
                      variant={plan.highlight ? "default" : "outline"}
                      className="w-full"
                    >
                      {plan.id === "free" ? (
                        isAuthenticated ? (
                          <Link to={workspaceTo}>{workspaceLabel}</Link>
                        ) : (
                          <Link to="/login" search={{ mode: "register" } as never}>
                            {vi ? "Dùng thử 7 ngày miễn phí" : "Start 7-day free trial"}
                          </Link>
                        )
                      ) : (
                        <Link to="/pricing">
                          {vi ? `Chọn gói ${plan.name}` : `Choose ${plan.name}`}
                        </Link>
                      )}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        ) : (
          <section className="cv-section">
            <div className="panel flex flex-col justify-between gap-6 border-t-2 border-t-primary p-6 sm:p-8 lg:flex-row lg:items-center">
              <div className="max-w-2xl space-y-2">
                <p className="text-xs font-medium text-primary">
                  {vi
                    ? "Trải nghiệm miễn phí 7 ngày · Không cần thẻ"
                    : "7-day free access · No card required"}
                </p>
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {vi
                    ? "Bắt đầu ghi hình livestream tự động ngay hôm nay"
                    : "Start automated livestream recording today"}
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground">
                  {vi
                    ? "Đăng nhập nhanh bằng Google để theo dõi miễn phí 2 kênh tự động 24/7 trong 7 ngày, xem lại mượt mà trên trình duyệt và tải video MP4 chất lượng gốc."
                    : "Sign in with Google to monitor 2 channels automatically 24/7 for 7 days, watch smoothly in your browser, and download original-quality MP4 videos."}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-3">
                {isAuthenticated ? (
                  <Button asChild size="lg">
                    <Link to={workspaceTo}>{workspaceLabel}</Link>
                  </Button>
                ) : (
                  <Button asChild size="lg">
                    <Link to="/login" search={{ mode: "register" } as never}>
                      {vi ? "Dùng thử 7 ngày miễn phí" : "Start 7-day free trial"}
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </PublicPageShell>
  );
}

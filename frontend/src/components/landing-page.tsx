import { Link } from "@tanstack/react-router";
import { Check, Cloud, Film, Lock, Smartphone } from "lucide-react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useLang } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

const LANDING_COPY = {
  vi: {
    pipelineStages: [
      {
        title: "Phát hiện tín hiệu",
        subtitle: "Tự động kiểm tra trạng thái phát sóng",
        badge: "AUTO",
        badgeClass: "bg-live/15 text-live",
        metric: "24/7",
      },
      {
        title: "Ghi hình phân tán",
        subtitle: "Cụm Edge Worker ghi luồng gốc",
        badge: "REC",
        badgeClass: "bg-record/15 text-record",
        metric: "1080p60",
      },
      {
        title: "Phát lại trực tuyến",
        subtitle: "Phân phối phân đoạn qua CDN",
        badge: "HLS",
        badgeClass: "bg-signal/15 text-signal",
        metric: "Adaptive",
      },
      {
        title: "Xuất tệp bản gốc",
        subtitle: "Ghép luồng không nén lại",
        badge: "MP4",
        badgeClass: "bg-success/15 text-success",
        metric: "Pro+",
      },
    ],
    steps: [
      {
        num: "01",
        title: "Thêm kênh theo dõi",
        desc: "Nhập @username hoặc tìm nhanh trong mục Khám phá để hệ thống đưa kênh vào danh sách giám sát.",
      },
      {
        num: "02",
        title: "Tự động phát hiện và ghi hình",
        desc: "Cụm Edge Worker theo dõi tín hiệu 24/7 và bắt luồng chất lượng gốc ngay khi kênh bắt đầu phát sóng.",
      },
      {
        num: "03",
        title: "Xem lại trực tuyến và tải MP4",
        desc: "Phát lại video HLS mượt mà qua CDN trên mọi thiết bị, hoặc xuất file MP4 một chạm ở gói Pro.",
      },
    ],
    capabilities: [
      {
        icon: Film,
        title: "Ghi hình chất lượng gốc 1080p60",
        desc: "Ưu tiên luồng có độ phân giải và bitrate cao nhất từ nền tảng phát sóng, giữ nguyên chất lượng âm thanh và hình ảnh.",
      },
      {
        icon: Cloud,
        title: "Lưu trữ đám mây tự động, không cần tự cấu hình",
        desc: "Mọi bản ghi được lưu và lập chỉ mục tự động ở phía máy chủ. Không cần tự cài VPS, bot hay tạo kênh lưu trữ thủ công.",
      },
      {
        icon: Lock,
        title: "Cách ly tài khoản & bảo mật tại biên mạng",
        desc: "Danh sách kênh và kho bản ghi tách biệt theo từng tài khoản; phiên Google được mã hoá HttpOnly tại Cloudflare Edge.",
      },
      {
        icon: Smartphone,
        title: "Đồng bộ hoàn hảo trên máy tính và điện thoại",
        desc: "Bảng điều khiển và trình phát HLS thích ứng linh hoạt với mọi kích thước màn hình, hỗ trợ cả giao diện tối và sáng.",
      },
    ],
    planPreviews: [
      {
        id: "free",
        name: "Free",
        price: "0đ",
        period: "Mãi mãi",
        highlight: false,
        summary: "2 kênh theo dõi tự động",
        bullets: ["Ghi hình 24/7 chất lượng gốc", "Xem lại HLS trực tuyến qua CDN"],
      },
      {
        id: "pro",
        name: "Pro",
        price: "79.000đ",
        period: "/ tháng",
        highlight: true,
        summary: "10 kênh + Xuất MP4 không giới hạn",
        bullets: ["Tải file MP4 tốc độ cao", "Ưu tiên cụm Edge Worker 1080p60"],
      },
      {
        id: "unlimited",
        name: "Unlimited",
        price: "249.000đ",
        period: "/ tháng",
        highlight: false,
        summary: "Không giới hạn số kênh",
        bullets: ["Dành cho Agency và Team biên tập", "Toàn bộ quyền lợi gói Pro + hỗ trợ ưu tiên"],
      },
    ],
  },
  en: {
    pipelineStages: [
      {
        title: "Live Detection",
        subtitle: "Automated broadcast polling",
        badge: "AUTO",
        badgeClass: "bg-live/15 text-live",
        metric: "24/7",
      },
      {
        title: "Distributed Capture",
        subtitle: "Edge Worker source stream capture",
        badge: "REC",
        badgeClass: "bg-record/15 text-record",
        metric: "1080p60",
      },
      {
        title: "Online Playback",
        subtitle: "CDN-accelerated HLS playback",
        badge: "HLS",
        badgeClass: "bg-signal/15 text-signal",
        metric: "Adaptive",
      },
      {
        title: "Direct Export",
        subtitle: "Lossless remux download",
        badge: "MP4",
        badgeClass: "bg-success/15 text-success",
        metric: "Pro+",
      },
    ],
    steps: [
      {
        num: "01",
        title: "Add channels to monitor",
        desc: "Enter a handle or pick creators from Discovery to enqueue continuous live checks.",
      },
      {
        num: "02",
        title: "Detect and record automatically",
        desc: "Distributed Edge Workers watch broadcast status 24/7 and capture the source stream on start.",
      },
      {
        num: "03",
        title: "Watch online or download MP4",
        desc: "Stream smooth HLS playback via CDN on desktop or mobile, and export MP4 with one click on Pro.",
      },
    ],
    capabilities: [
      {
        icon: Film,
        title: "Source-quality 1080p60 capture",
        desc: "Selects the highest available source rendition without unnecessary transcoding loss.",
      },
      {
        icon: Cloud,
        title: "Automatic server-side cloud storage",
        desc: "Recordings are uploaded and indexed automatically with zero server or storage setup required.",
      },
      {
        icon: Lock,
        title: "Per-account isolation and edge security",
        desc: "Channels and recordings are isolated per user, backed by encrypted HttpOnly sessions at the edge.",
      },
      {
        icon: Smartphone,
        title: "Built for desktop and mobile",
        desc: "Both console controls and the HLS video player adapt cleanly across mobile and desktop screens.",
      },
    ],
    planPreviews: [
      {
        id: "free",
        name: "Free",
        price: "0đ",
        period: "Forever",
        highlight: false,
        summary: "Up to 2 monitored channels",
        bullets: ["24/7 source capture", "Online HLS playback via CDN"],
      },
      {
        id: "pro",
        name: "Pro",
        price: "79.000đ",
        period: "/ month",
        highlight: true,
        summary: "10 channels + Unlimited MP4 export",
        bullets: ["Unlimited MP4 remux download", "Priority 1080p60 Edge Worker slots"],
      },
      {
        id: "unlimited",
        name: "Unlimited",
        price: "249.000đ",
        period: "/ month",
        highlight: false,
        summary: "Unlimited channels",
        bullets: ["Built for Agencies and editors", "Full Pro suite with priority support"],
      },
    ],
  },
} as const;

export function LandingPage() {
  const lang = useLang();
  const vi = lang === "vi";
  const isAuthenticated = usePublicAuthState();
  const { isAdmin } = useCurrentUser({ enabled: isAuthenticated });
  const workspaceTo = isAdmin ? "/dashboard" : "/targets";
  const workspaceLabel = isAdmin
    ? vi
      ? "Vào bảng điều khiển"
      : "Open console"
    : vi
      ? "Quản lý kênh theo dõi"
      : "Manage channels";
  const { pipelineStages, steps, capabilities, planPreviews } = LANDING_COPY[vi ? "vi" : "en"];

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
                  ? "Theo dõi kênh TikTok Live 24/7, tự động bắt luồng chất lượng gốc khi lên sóng, xem lại ngay trên trình duyệt bằng HLS và tải về MP4 khi cần — không cần tự cài đặt máy chủ."
                  : "Monitor TikTok Live channels 24/7, capture source streams as soon as creators go live, watch immediately with HLS playback, and export MP4 files without running your own servers."}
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
                    {vi ? "Đăng ký miễn phí" : "Sign up free"}
                  </Link>
                </Button>
              )}
              <Button asChild variant="outline" size="lg">
                <Link to="/pricing">{vi ? "Xem bảng giá" : "View pricing"}</Link>
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-4 border-t border-border pt-5 min-[380px]:grid-cols-3">
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight tabular-nums sm:text-xl">
                  1080p60
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {vi ? "Chất lượng gốc Source" : "Original Source quality"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight sm:text-xl">
                  HLS & MP4
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {vi ? "Xem trực tuyến và tải về" : "Stream live or download"}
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
          <div
            aria-label={vi ? "Kiến trúc luồng xử lý tự động" : "Automated capture pipeline"}
            className="panel overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-border bg-surface-2/70 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-live" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">
                  {vi ? "Luồng xử lý tự động" : "Automated Capture Pipeline"}
                </span>
              </div>
              <span className="font-mono text-xs text-success">24/7 Architecture</span>
            </div>

            <div className="grid grid-cols-1 gap-2.5 border-b border-border p-4 min-[380px]:grid-cols-3">
              <div className="min-w-0 rounded-md border border-border border-t-2 border-t-live bg-background/60 p-3">
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Nền tảng" : "Platform"}
                </div>
                <div className="mt-1 truncate font-display text-base font-bold leading-none sm:text-xl">
                  TikTok Live
                </div>
              </div>
              <div className="min-w-0 rounded-md border border-border border-t-2 border-t-primary bg-background/60 p-3">
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Độ phân giải" : "Resolution"}
                </div>
                <div className="mt-1 truncate font-display text-base font-bold leading-none sm:text-xl">
                  Source
                </div>
              </div>
              <div className="min-w-0 rounded-md border border-border border-t-2 border-t-signal bg-background/60 p-3">
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Định dạng" : "Formats"}
                </div>
                <div className="mt-1 truncate font-display text-base font-bold leading-none sm:text-xl">
                  HLS / MP4
                </div>
              </div>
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
                        "rounded px-2 py-0.5 font-mono text-[11px] font-semibold",
                        stage.badgeClass,
                      )}
                    >
                      {stage.badge}
                    </span>
                    <span className="w-16 text-right font-mono tabular-nums text-muted-foreground">
                      {stage.metric}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>

        {/* 3-Step Workflow */}
        <section className="space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "Cách hoạt động" : "How it works"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Thiết lập một lần, toàn bộ quá trình giám sát và lưu trữ chạy hoàn toàn tự động."
                : "Set it up once and let automated monitoring and archiving handle every broadcast."}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {steps.map((step) => (
              <div key={step.num} className="panel space-y-2.5 p-5">
                <div className="font-mono text-xs font-semibold text-primary">{step.num}</div>
                <h3 className="text-base font-bold tracking-tight text-foreground">{step.title}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">{step.desc}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Core Capabilities */}
        <section className="space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {vi ? "Hạ tầng sẵn sàng cho lưu trữ liên tục" : "Built for continuous capture"}
            </h2>
            <p className="text-sm text-muted-foreground">
              {vi
                ? "Từ cụm Edge Worker bắt luồng tới phát lại HLS, mọi khâu đều được tối ưu độ trễ và độ ổn định."
                : "Every stage from Edge Worker capture to HLS streaming is tuned for reliability."}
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

        {/* Pricing Preview + Bottom CTA */}
        <section className="space-y-5">
          <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
            <div className="space-y-1">
              <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                {vi ? "Lựa chọn gói phù hợp nhu cầu" : "Choose the plan that fits your volume"}
              </h2>
              <p className="text-sm text-muted-foreground">
                {vi
                  ? "Khởi đầu miễn phí với 2 kênh, nâng cấp bất cứ lúc nào khi cần thêm hạn mức và xuất MP4."
                  : "Start with 2 free channels and upgrade anytime for higher quotas and MP4 downloads."}
              </p>
            </div>
            <Button asChild variant="outline" size="sm">
              <Link to="/pricing">{vi ? "So sánh chi tiết bảng giá" : "Compare all features"}</Link>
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
                    <span className="font-mono text-xs text-muted-foreground">{plan.summary}</span>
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
                          {vi ? "Đăng ký miễn phí" : "Sign up free"}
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
      </div>
    </PublicPageShell>
  );
}

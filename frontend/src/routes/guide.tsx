import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  BookOpen,
  Server,
  ShieldCheck,
  Webhook as WebhookIcon,
  Radio,
  Compass,
  Activity,
  CheckCircle2,
  ArrowRight,
  Cpu,
  RefreshCw,
  Globe,
  Lock,
  Zap,
  Info,
  Terminal,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { useLang } from "@/lib/i18n";
import { getNodeApiOrigin } from "@/lib/api-client";
import { AdminGuard } from "@/components/admin-guard";

type GuideTab = "nodes" | "proxies" | "webhooks" | "workflow";

const GUIDE_TABS: readonly GuideTab[] = ["nodes", "proxies", "webhooks", "workflow"];

function GuideGuard() {
  return (
    <AdminGuard>
      <GuidePage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/guide")({
  validateSearch: (search: Record<string, unknown>): { tab?: GuideTab } => {
    if (typeof search.tab === "string" && (GUIDE_TABS as readonly string[]).includes(search.tab)) {
      return { tab: search.tab as GuideTab };
    }
    return {};
  },
  head: () => ({
    meta: [
      { title: "User Guide — StreamKeeper" },
      {
        name: "description",
        content: "Detailed documentation and user guide for StreamKeeper core features.",
      },
    ],
  }),
  component: GuideGuard,
});

const content = {
  vi: {
    topbarTitle: "Hướng dẫn sử dụng",
    topbarSubtitle: "Tài liệu vận hành & kiến trúc hệ thống",
    docBadge: "Tài liệu hướng dẫn v2.0",
    welcomeTitle: "Chào mừng bạn đến với tài liệu StreamKeeper",
    welcomeDesc:
      "StreamKeeper là hệ thống tự động theo dõi, ghi hình bài phát trực tiếp (Live Stream) từ TikTok và lưu trữ đám mây không giới hạn dung lượng qua Telegram Storage Bot. Hệ thống chạy hoàn toàn tự động 24/7.",
    feat1Title: "Tự động 24/7",
    feat1Desc: "Tự động quét status & ghi hình HLS không làm rớt segment.",
    feat2Title: "Không tốn Disk",
    feat2Desc: "Đẩy trực tiếp video lên Telegram Bot Storage theo thời gian thực.",
    feat3Title: "Phân tán & Anti-Bot",
    feat3Desc: "Hỗ trợ Edge Nodes chia tải & Proxy Pool chống bị chặn IP.",
    tabs: {
      nodes: "Edge Nodes",
      proxies: "Proxies & Anti-Bot",
      webhooks: "Webhooks",
      workflow: "Discovery vs Targets",
    },
    nodes: {
      title: "Edge Nodes (Node Phân Tán Ghi Hình)",
      desc: "Mở rộng quy mô ghi hình không giới hạn bằng các máy chủ phụ (Worker Nodes)",
      whatIs: "Edge Node là gì & Tại sao cần thiết?",
      whatIsDesc:
        "Khi bạn theo dõi hàng chục hoặc hàng trăm tài khoản TikTok cùng phát sóng một lúc, một máy chủ duy nhất có thể bị quá tải CPU/Băng thông. Edge Nodes cho phép bạn gắn thêm các VPS phụ từ nhiều vùng địa lý khác nhau để gánh tải ghi hình.",
      allocTitle: "Tự động Phân bổ Slot (Slot Allocation)",
      allocDesc:
        "Mỗi Edge Node đăng ký số lượng luồng ghi hình tối đa (max_slots, ví dụ: 5 slots). Khi một kênh lên live, Master API tự động giao việc cho Node còn trống slot và có độ trễ thấp nhất.",
      heartbeatTitle: "Nhịp tim Heartbeat & Auto-Failover",
      heartbeatDesc:
        "Mỗi 10 giây, Edge Node gửi nhịp tim báo cáo CPU/RAM và dung lượng đĩa còn trống về Master. Nếu 1 Node bị sập, Master tự động chuyển luồng ghi hình sang Node khác.",
      dockerTitle: "Hướng dẫn chạy thêm 1 Edge Node mới",
      dockerDesc:
        "Trên bất kỳ máy chủ Linux/VPS nào khác, bạn chỉ cần tạo file docker-compose.yml với cấu hình sau:",
      btnManage: "Quản lý Edge Nodes ngay",
    },
    proxies: {
      title: "Proxies & Anti-Bot (Vượt Rào Cản TikTok)",
      desc: "Xoay vòng IP và quản lý Proxy Pool chống bị chặn IP / Rate Limit HTTP 429",
      whatIs: "Cơ chế chống chặn Anti-Bot của TikTok",
      whatIsDesc:
        "TikTok áp dụng cơ chế bảo mật rất nghiêm ngặt (WAF & Rate Limiting). Nếu server của bạn kiểm tra live status liên tục bằng 1 địa chỉ IP duy nhất, IP đó sẽ bị dính lỗi HTTP 429 Too Many Requests hoặc bắt giải Captcha.",
      p1Title: "1. Rotating Proxy Pool",
      p1Desc:
        "StreamKeeper tự động xoay vòng IP từ danh sách Proxy (HTTP, HTTPS, SOCKS5) cho từng lượt quét polling.",
      p2Title: "2. Cookie & Mobile Headers",
      p2Desc:
        "Hệ thống tự động giả lập User-Agent của ứng dụng TikTok Mobile và Web Player chuẩn để tránh bị phát hiện bot.",
      p3Title: "3. Health Check & Quarantine",
      p3Desc:
        "Các Proxy bị hỏng hoặc bị TikTok tạm chặn IP sẽ bị đưa vào danh sách cách ly (Quarantine) để tự động phục hồi sau.",
      formatTitle: "Định dạng Proxy hỗ trợ",
      formatDesc1: "# Định dạng 1: HTTP / HTTPS Proxy có xác thực",
      formatDesc2: "# Định dạng 2: SOCKS5 Proxy",
      btnManage: "Cấu hình Proxies ngay",
    },
    webhooks: {
      title: "Webhooks (Thông báo Sự Kiện Real-Time)",
      desc: "Nhận thông báo tức thì tới Server / Bot Discord / Telegram của bạn qua HTTP POST",
      whatIs: "Tích hợp Hệ thống Bên ngoài qua Webhook",
      whatIsDesc:
        "Khi một kênh bắt đầu phát live hoặc hoàn thành bản ghi hình, StreamKeeper sẽ tự động gửi một gói thông điệp HTTP POST JSON tới URL Webhook mà bạn cài đặt.",
      eventsTitle: "Các sự kiện Webhook hỗ trợ:",
      evLiveStarted: "Phát ra ngay khi hệ thống bắt đầu ghi hình phiên phát trực tiếp.",
      evRecCompleted: "Phát ra khi buổi live kết thúc & video đã được lưu trữ an toàn.",
      evRecFailed: "Báo động khi buổi ghi hình gặp sự cố gián đoạn hoặc lỗi mạng.",
      evStatusChanged: "Cảnh báo khi target gặp lỗi kiểm tra trạng thái hoặc bị chặn bởi nền tảng.",
      hmacTitle: "Chữ ký Bảo mật HMAC Signature",
      hmacDesc:
        "Mỗi request Webhook đi kèm header X-StreamKeeper-Signature mã hóa SHA256 bằng secret key để đảm bảo request thực sự đến từ StreamKeeper của bạn.",
      btnManage: "Cài đặt Webhooks ngay",
    },
    workflow: {
      title: "Phân biệt Discovery và Targets",
      desc: "Hiểu rõ mục đích sử dụng & tối ưu hóa quy trình làm việc trên giao diện",
      discoveryTitle: "Trang Discovery (/discovery)",
      discoveryPurpose: "Mục đích: Tìm kiếm & Khám phá",
      discoveryWhen:
        "Khi nào nên dùng: Khi bạn chưa có username chính xác, muốn tìm kiếm streamer theo từ khóa (VD: diana, dance, gaming).",
      discoveryFunc:
        "Chức năng chính: Tra cứu thông tin profile TikTok, số lượng follower, bio, avatar và kiểm tra xem streamer đó có đang live hay không.",
      discoveryAction:
        "Hành động: Bấm nút + Track trên kết quả tìm kiếm để đưa streamer đó vào danh sách theo dõi tự động.",
      discoveryBtn: "Đến trang Discovery",
      targetsTitle: "Trang Targets (/targets)",
      targetsPurpose: "Mục đích: Quản lý & Giám sát Watchlist",
      targetsWhen:
        "Khi nào nên dùng: Khi bạn đã có sẵn username chính xác (VD: @loantrinh9) hoặc cần quản lý danh sách kênh đã lưu.",
      targetsFunc:
        "Chức năng chính: Xem danh sách các kênh đang theo dõi, trạng thái phát sóng Live/Offline, chất lượng ghi hình (source, 1080p), bật/tắt tạm dừng ghi hình.",
      targetsAction:
        "Hành động: Thêm nhanh Target bằng Dialog + Thêm Target hoặc quản lý xóa/tạm dừng các target hiện có.",
      targetsBtn: "Đến trang Targets",
      tipTitle: "Mẹo quy trình chuẩn:",
      tipDesc:
        "Nếu bạn muốn tìm kênh hot mới ➔ Dùng Discovery. Nếu bạn đã có danh sách ID streamer từ trước ➔ Vào trực tiếp Targets và bấm + Thêm Target để nhập hàng loạt cực nhanh!",
    },
  },
  en: {
    topbarTitle: "User Guide",
    topbarSubtitle: "System operation & architecture documentation",
    docBadge: "Documentation v2.0",
    welcomeTitle: "Welcome to StreamKeeper Documentation",
    welcomeDesc:
      "StreamKeeper is an automated 24/7 system for monitoring and capturing TikTok Live Streams with unlimited cloud storage backed by Telegram Storage Bot.",
    feat1Title: "24/7 Automated",
    feat1Desc: "Automatic status polling & seamless HLS recording without dropped segments.",
    feat2Title: "Zero Disk Overhead",
    feat2Desc: "Streams video segments directly to Telegram Bot Storage in real-time.",
    feat3Title: "Distributed & Anti-Bot",
    feat3Desc: "Edge Nodes load distribution & Proxy Pool to bypass IP rate limits.",
    tabs: {
      nodes: "Edge Nodes",
      proxies: "Proxies & Anti-Bot",
      webhooks: "Webhooks",
      workflow: "Discovery vs Targets",
    },
    nodes: {
      title: "Edge Nodes (Distributed Recording Nodes)",
      desc: "Scale your recording capacity infinitely across secondary Worker Nodes",
      whatIs: "What are Edge Nodes & Why are they needed?",
      whatIsDesc:
        "When tracking dozens or hundreds of concurrent TikTok live broadcasts, a single host may run out of CPU and bandwidth. Edge Nodes allow adding remote VPS instances across multiple regions to distribute recording loads.",
      allocTitle: "Slot Allocation",
      allocDesc:
        "Each Edge Node registers its maximum concurrent recording capacity (max_slots, e.g. 5). When a channel goes live, the Master API assigns the job to the node with available slots and lowest latency.",
      heartbeatTitle: "Heartbeat & Auto-Failover",
      heartbeatDesc:
        "Every 10 seconds, Edge Nodes send CPU, RAM, and disk telemetry to Master. If a node drops offline, Master automatically redirects active streams to healthy nodes.",
      dockerTitle: "Deploying a New Edge Node",
      dockerDesc:
        "On any Linux VPS, simply create a docker-compose.yml file with the following configuration:",
      btnManage: "Manage Edge Nodes",
    },
    proxies: {
      title: "Proxies & Anti-Bot (Bypassing Restrictions)",
      desc: "IP rotation and Proxy Pool management to prevent IP bans and HTTP 429 Rate Limits",
      whatIs: "TikTok Anti-Bot Mechanisms",
      whatIsDesc:
        "TikTok enforces strict WAF and rate limiting policies. If your server repeatedly checks live statuses from a single datacenter IP, it will encounter HTTP 429 Too Many Requests or Captchas.",
      p1Title: "1. Rotating Proxy Pool",
      p1Desc:
        "StreamKeeper automatically rotates through your Proxy list (HTTP, HTTPS, SOCKS5) for each polling cycle.",
      p2Title: "2. Cookies & Mobile Headers",
      p2Desc:
        "Simulates native TikTok Mobile app and Web Player User-Agents to avoid automated bot fingerprinting.",
      p3Title: "3. Health Check & Quarantine",
      p3Desc:
        "Unhealthy or banned proxies are automatically quarantined and restored once cooldown expires.",
      formatTitle: "Supported Proxy Formats",
      formatDesc1: "# Format 1: Authenticated HTTP / HTTPS Proxy",
      formatDesc2: "# Format 2: SOCKS5 Proxy",
      btnManage: "Configure Proxies",
    },
    webhooks: {
      title: "Webhooks (Real-Time Event Notifications)",
      desc: "Receive instant notifications to your Server / Discord / Telegram bots via HTTP POST",
      whatIs: "External Integration via Webhooks",
      whatIsDesc:
        "When a target starts streaming or a recording completes, StreamKeeper automatically posts an HTTP POST JSON payload to your configured webhook endpoints.",
      eventsTitle: "Supported Webhook Events:",
      evLiveStarted: "Fired immediately when the system starts capturing a livestream.",
      evRecCompleted: "Fired when the livestream ends and video is safely archived.",
      evRecFailed: "Alerts when a recording encounters an unexpected network disruption.",
      evStatusChanged: "Alert triggered when target polling encounters an error or platform block.",
      hmacTitle: "HMAC Security Signature",
      hmacDesc:
        "Every webhook request includes an X-StreamKeeper-Signature SHA256 header signed with your secret key to guarantee authenticity.",
      btnManage: "Setup Webhooks",
    },
    workflow: {
      title: "Discovery vs Targets Workflow",
      desc: "Understand the core differences and optimize your day-to-day workflow",
      discoveryTitle: "Discovery Page (/discovery)",
      discoveryPurpose: "Purpose: Exploration & Search",
      discoveryWhen:
        "When to use: When you do not know the exact username and want to search creators by keywords (e.g. diana, gaming, dance).",
      discoveryFunc:
        "Core features: Inspect TikTok profiles, follower counts, bios, avatars, and live status verification.",
      discoveryAction:
        "Action: Click + Track on search results to immediately add the creator to your watchlist.",
      discoveryBtn: "Go to Discovery",
      targetsTitle: "Targets Page (/targets)",
      targetsPurpose: "Purpose: Watchlist Management & Monitoring",
      targetsWhen:
        "When to use: When you already have the exact username (e.g. @loantrinh9) or need to manage saved targets.",
      targetsFunc:
        "Core features: View monitored channels, live/offline broadcast states, quality preferences (source, 1080p), and pause/resume controls.",
      targetsAction:
        "Action: Quickly add targets via the + Add Target dialog or manage existing entries.",
      targetsBtn: "Go to Targets",
      tipTitle: "Pro Tip:",
      tipDesc:
        "Use Discovery to explore trending creators. Use Targets directly with + Add Target to batch-register known creator handles in seconds!",
    },
  },
};

function GuidePage() {
  const lang = useLang();
  const t = content[lang] || content.vi;
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const [activeTab, setActiveTab] = useState<GuideTab>(search.tab ?? "nodes");

  function handleTabChange(next: string) {
    const tab = (GUIDE_TABS as readonly string[]).includes(next) ? (next as GuideTab) : "nodes";
    setActiveTab(tab);
    void navigate({ search: tab === "nodes" ? {} : { tab }, replace: true });
  }

  return (
    <>
      <Topbar title={t.topbarTitle} subtitle={t.topbarSubtitle} />

      <div className="page-container mx-auto w-full max-w-7xl">
        {/* Banner Tổng quan */}
        <section className="panel grid-lines relative overflow-hidden p-4 sm:p-8">
          <div className="absolute inset-0 bg-gradient-to-br from-primary/10 via-transparent to-accent/10" />
          <div className="relative z-10 space-y-4">
            <div className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 font-mono text-xs text-primary">
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t.docBadge}</span>
            </div>
            <h2 className="text-xl font-bold tracking-tight sm:text-3xl">{t.welcomeTitle}</h2>
            <p className="max-w-3xl text-xs leading-relaxed text-muted-foreground sm:text-base">
              {t.welcomeDesc}
            </p>

            <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-3 sm:gap-4 sm:pt-2">
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Activity className="mt-0.5 h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
                <div>
                  <h3 className="text-xs font-semibold text-foreground">{t.feat1Title}</h3>
                  <p className="text-xs text-muted-foreground">{t.feat1Desc}</p>
                </div>
              </div>
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Globe className="mt-0.5 h-5 w-5 shrink-0 text-success" aria-hidden="true" />
                <div>
                  <h3 className="text-xs font-semibold text-foreground">{t.feat2Title}</h3>
                  <p className="text-xs text-muted-foreground">{t.feat2Desc}</p>
                </div>
              </div>
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Cpu className="mt-0.5 h-5 w-5 shrink-0 text-signal" aria-hidden="true" />
                <div>
                  <h3 className="text-xs font-semibold text-foreground">{t.feat3Title}</h3>
                  <p className="text-xs text-muted-foreground">{t.feat3Desc}</p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Tabs Điều Hướng */}
        <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4 sm:space-y-6">
          <TabsList className="grid h-auto w-full grid-cols-2 gap-1 border border-border bg-surface p-1 sm:grid-cols-4">
            <TabsTrigger
              value="nodes"
              className="flex items-center justify-center gap-1.5 px-2 py-2 text-xs sm:py-2.5 sm:text-sm"
            >
              <Server className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" aria-hidden="true" />
              <span className="truncate">{t.tabs.nodes}</span>
            </TabsTrigger>
            <TabsTrigger
              value="proxies"
              className="flex items-center justify-center gap-1.5 px-2 py-2 text-xs sm:py-2.5 sm:text-sm"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" aria-hidden="true" />
              <span className="truncate">{t.tabs.proxies}</span>
            </TabsTrigger>
            <TabsTrigger
              value="webhooks"
              className="flex items-center justify-center gap-1.5 px-2 py-2 text-xs sm:py-2.5 sm:text-sm"
            >
              <WebhookIcon className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" aria-hidden="true" />
              <span className="truncate">{t.tabs.webhooks}</span>
            </TabsTrigger>
            <TabsTrigger
              value="workflow"
              className="flex items-center justify-center gap-1.5 px-2 py-2 text-xs sm:py-2.5 sm:text-sm"
            >
              <Compass className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" aria-hidden="true" />
              <span className="truncate">{t.tabs.workflow}</span>
            </TabsTrigger>
          </TabsList>

          {/* TAB 1: EDGE NODES */}
          <TabsContent value="nodes" className="space-y-6">
            <Card className="border-border">
              <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-4">
                <div className="flex items-center gap-3">
                  <div className="rounded-lg bg-primary/10 p-2 text-primary sm:p-2.5">
                    <Server className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />
                  </div>
                  <div>
                    <CardTitle className="text-lg sm:text-xl">{t.nodes.title}</CardTitle>
                    <CardDescription className="text-xs sm:text-sm">{t.nodes.desc}</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-5 p-4 pt-0 text-xs sm:space-y-6 sm:p-6 sm:pt-0 sm:text-sm">
                <div className="space-y-2 sm:space-y-3">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Zap className="h-4 w-4 text-warn" aria-hidden="true" /> {t.nodes.whatIs}
                  </h3>
                  <p className="leading-relaxed text-muted-foreground">{t.nodes.whatIsDesc}</p>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2">
                  <div className="space-y-2 rounded-lg border border-border bg-surface/30 p-3 sm:p-4">
                    <h4 className="flex items-center gap-2 text-xs font-medium text-foreground sm:text-sm">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden="true" />{" "}
                      {t.nodes.allocTitle}
                    </h4>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t.nodes.allocDesc}
                    </p>
                  </div>

                  <div className="space-y-2 rounded-lg border border-border bg-surface/30 p-3 sm:p-4">
                    <h4 className="flex items-center gap-2 text-xs font-medium text-foreground sm:text-sm">
                      <RefreshCw className="h-4 w-4 shrink-0 text-signal" aria-hidden="true" />{" "}
                      {t.nodes.heartbeatTitle}
                    </h4>
                    <p className="text-xs leading-relaxed text-muted-foreground">
                      {t.nodes.heartbeatDesc}
                    </p>
                  </div>
                </div>

                <div className="space-y-2 pt-1 sm:space-y-3 sm:pt-2">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Terminal className="h-4 w-4 text-primary" aria-hidden="true" />{" "}
                    {t.nodes.dockerTitle}
                  </h3>
                  <p className="text-xs text-muted-foreground">{t.nodes.dockerDesc}</p>
                  <pre className="terminal overflow-x-auto whitespace-pre p-3 text-[11px] leading-relaxed text-success sm:p-4 sm:text-xs">
                    {`services:
  edge-worker:
    image: ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
    command: python -m apps.edge_worker.main
    restart: unless-stopped
    environment:
      - MASTER_API_URL=${getNodeApiOrigin()}
      - WORKER_AUTH_TOKEN=sk_your_token_here
      - NODE_NAME=singapore-vps-node-1
      - NODE_REGION=sg
      - MAX_CONCURRENT_SLOTS=10

  watchtower:
    image: containrrr/watchtower
    restart: unless-stopped
    environment:
      - DOCKER_API_VERSION=1.44
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    command: --interval 300 --cleanup --include-restarting edge-worker`}
                  </pre>
                </div>

                <div className="flex justify-end pt-1 sm:pt-2">
                  <Button asChild className="w-full gap-2 sm:w-auto">
                    <Link to="/nodes">
                      <span>{t.nodes.btnManage}</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 2: PROXIES & ANTI-BOT */}
          <TabsContent value="proxies" className="space-y-6">
            <Card className="border-border">
              <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-4">
                <div className="flex items-center gap-3">
                  <div className="rounded-lg bg-success/10 p-2 text-success sm:p-2.5">
                    <ShieldCheck className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />
                  </div>
                  <div>
                    <CardTitle className="text-lg sm:text-xl">{t.proxies.title}</CardTitle>
                    <CardDescription className="text-xs sm:text-sm">
                      {t.proxies.desc}
                    </CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-5 p-4 pt-0 text-xs sm:space-y-6 sm:p-6 sm:pt-0 sm:text-sm">
                <div className="space-y-2 sm:space-y-3">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Globe className="h-4 w-4 text-success" aria-hidden="true" /> {t.proxies.whatIs}
                  </h3>
                  <p className="leading-relaxed text-muted-foreground">{t.proxies.whatIsDesc}</p>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 md:grid-cols-3">
                  <div className="space-y-1 rounded-lg border border-border bg-surface/30 p-3 sm:space-y-2 sm:p-4">
                    <h4 className="text-xs font-semibold text-foreground">{t.proxies.p1Title}</h4>
                    <p className="text-xs text-muted-foreground">{t.proxies.p1Desc}</p>
                  </div>

                  <div className="space-y-1 rounded-lg border border-border bg-surface/30 p-3 sm:space-y-2 sm:p-4">
                    <h4 className="text-xs font-semibold text-foreground">{t.proxies.p2Title}</h4>
                    <p className="text-xs text-muted-foreground">{t.proxies.p2Desc}</p>
                  </div>

                  <div className="space-y-1 rounded-lg border border-border bg-surface/30 p-3 sm:space-y-2 sm:p-4">
                    <h4 className="text-xs font-semibold text-foreground">{t.proxies.p3Title}</h4>
                    <p className="text-xs text-muted-foreground">{t.proxies.p3Desc}</p>
                  </div>
                </div>

                <div className="space-y-2 pt-1 sm:space-y-3 sm:pt-2">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Info className="h-4 w-4 text-signal" aria-hidden="true" />{" "}
                    {t.proxies.formatTitle}
                  </h3>
                  <div className="space-y-2 overflow-x-auto rounded-lg border border-border bg-surface p-3 font-mono text-xs sm:p-4">
                    <p className="text-muted-foreground">{t.proxies.formatDesc1}</p>
                    <p className="break-all text-success">
                      http://username:password@103.1.2.3:8080
                    </p>
                    <p className="pt-1 text-muted-foreground">{t.proxies.formatDesc2}</p>
                    <p className="break-all text-success">socks5://103.1.2.3:1080</p>
                  </div>
                </div>

                <div className="flex justify-end pt-1 sm:pt-2">
                  <Button asChild className="w-full gap-2 sm:w-auto">
                    <Link to="/proxies">
                      <span>{t.proxies.btnManage}</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 3: WEBHOOKS */}
          <TabsContent value="webhooks" className="space-y-6">
            <Card className="border-border">
              <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-4">
                <div className="flex items-center gap-3">
                  <div className="rounded-lg bg-signal/10 p-2 text-signal sm:p-2.5">
                    <WebhookIcon className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />
                  </div>
                  <div>
                    <CardTitle className="text-lg sm:text-xl">{t.webhooks.title}</CardTitle>
                    <CardDescription className="text-xs sm:text-sm">
                      {t.webhooks.desc}
                    </CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-5 p-4 pt-0 text-xs sm:space-y-6 sm:p-6 sm:pt-0 sm:text-sm">
                <div className="space-y-2 sm:space-y-3">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Zap className="h-4 w-4 text-signal" aria-hidden="true" /> {t.webhooks.whatIs}
                  </h3>
                  <p className="leading-relaxed text-muted-foreground">{t.webhooks.whatIsDesc}</p>
                </div>

                <div className="space-y-2 sm:space-y-3">
                  <h4 className="font-medium text-foreground">{t.webhooks.eventsTitle}</h4>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 sm:gap-3">
                    <div className="rounded-lg border border-border bg-surface/40 p-3">
                      <Badge
                        variant="outline"
                        className="mb-1 border-success/30 font-mono text-[10px] text-success"
                      >
                        recording.started
                      </Badge>
                      <p className="text-xs text-muted-foreground">{t.webhooks.evLiveStarted}</p>
                    </div>
                    <div className="rounded-lg border border-border bg-surface/40 p-3">
                      <Badge
                        variant="outline"
                        className="mb-1 border-signal/30 font-mono text-[10px] text-signal"
                      >
                        recording.finished
                      </Badge>
                      <p className="text-xs text-muted-foreground">{t.webhooks.evRecCompleted}</p>
                    </div>
                    <div className="rounded-lg border border-border bg-surface/40 p-3">
                      <Badge
                        variant="outline"
                        className="mb-1 border-destructive/30 font-mono text-[10px] text-destructive"
                      >
                        recording.failed
                      </Badge>
                      <p className="text-xs text-muted-foreground">{t.webhooks.evRecFailed}</p>
                    </div>
                    <div className="rounded-lg border border-border bg-surface/40 p-3">
                      <Badge
                        variant="outline"
                        className="mb-1 border-warn/30 font-mono text-[10px] text-warn"
                      >
                        target.error
                      </Badge>
                      <p className="text-xs text-muted-foreground">{t.webhooks.evStatusChanged}</p>
                    </div>
                  </div>
                </div>

                <div className="space-y-2 pt-1 sm:space-y-3 sm:pt-2">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground sm:text-base">
                    <Lock className="h-4 w-4 text-success" aria-hidden="true" />{" "}
                    {t.webhooks.hmacTitle}
                  </h3>
                  <p className="text-xs text-muted-foreground">{t.webhooks.hmacDesc}</p>
                </div>

                <div className="flex justify-end pt-1 sm:pt-2">
                  <Button asChild className="w-full gap-2 sm:w-auto">
                    <Link to="/webhooks">
                      <span>{t.webhooks.btnManage}</span>
                      <ArrowRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 4: WORKFLOW DISCOVERY VS TARGETS */}
          <TabsContent value="workflow" className="space-y-6">
            <Card className="border-border">
              <CardHeader className="p-4 pb-2 sm:p-6 sm:pb-4">
                <div className="flex items-center gap-3">
                  <div className="rounded-lg bg-signal/10 p-2 text-signal sm:p-2.5">
                    <Compass className="h-5 w-5 sm:h-6 sm:w-6" aria-hidden="true" />
                  </div>
                  <div>
                    <CardTitle className="text-lg sm:text-xl">{t.workflow.title}</CardTitle>
                    <CardDescription className="text-xs sm:text-sm">
                      {t.workflow.desc}
                    </CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-5 p-4 pt-0 text-xs sm:space-y-6 sm:p-6 sm:pt-0 sm:text-sm">
                <div className="grid grid-cols-1 gap-4 sm:gap-6 md:grid-cols-2">
                  {/* Cột Discovery */}
                  <div className="space-y-3 rounded-xl border border-border bg-surface/50 p-4 sm:space-y-4 sm:p-5">
                    <div className="flex items-center gap-2 text-base font-bold text-primary sm:text-lg">
                      <Compass className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
                      <span>{t.workflow.discoveryTitle}</span>
                    </div>
                    <Badge variant="secondary" className="font-normal">
                      {t.workflow.discoveryPurpose}
                    </Badge>
                    <ul className="list-inside list-disc space-y-2 text-xs leading-relaxed text-muted-foreground">
                      <li>{t.workflow.discoveryWhen}</li>
                      <li>{t.workflow.discoveryFunc}</li>
                      <li>{t.workflow.discoveryAction}</li>
                    </ul>
                    <div className="pt-1 sm:pt-2">
                      <Button asChild variant="outline" className="w-full gap-2">
                        <Link to="/discovery">
                          <span>{t.workflow.discoveryBtn}</span>
                          <ArrowRight className="h-4 w-4" aria-hidden="true" />
                        </Link>
                      </Button>
                    </div>
                  </div>

                  {/* Cột Targets */}
                  <div className="space-y-3 rounded-xl border border-border bg-surface/50 p-4 sm:space-y-4 sm:p-5">
                    <div className="flex items-center gap-2 text-base font-bold text-success sm:text-lg">
                      <Radio className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
                      <span>{t.workflow.targetsTitle}</span>
                    </div>
                    <Badge variant="secondary" className="font-normal">
                      {t.workflow.targetsPurpose}
                    </Badge>
                    <ul className="list-inside list-disc space-y-2 text-xs leading-relaxed text-muted-foreground">
                      <li>{t.workflow.targetsWhen}</li>
                      <li>{t.workflow.targetsFunc}</li>
                      <li>{t.workflow.targetsAction}</li>
                    </ul>
                    <div className="pt-1 sm:pt-2">
                      <Button asChild variant="outline" className="w-full gap-2">
                        <Link to="/targets">
                          <span>{t.workflow.targetsBtn}</span>
                          <ArrowRight className="h-4 w-4" aria-hidden="true" />
                        </Link>
                      </Button>
                    </div>
                  </div>
                </div>

                <div className="flex items-start gap-3 rounded-lg border border-primary/20 bg-primary/5 p-3 text-xs text-muted-foreground sm:p-4">
                  <Info
                    className="mt-0.5 h-4 w-4 shrink-0 text-primary sm:h-5 sm:w-5"
                    aria-hidden="true"
                  />
                  <div>
                    <span className="font-semibold text-foreground">{t.workflow.tipTitle}</span>
                    <p className="mt-0.5 leading-relaxed">{t.workflow.tipDesc}</p>
                  </div>
                </div>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>
    </>
  );
}

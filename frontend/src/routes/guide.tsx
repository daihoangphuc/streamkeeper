import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import {
  BookOpen,
  Server,
  ShieldCheck,
  Webhook as WebhookIcon,
  Radio,
  Compass,
  Film,
  Activity,
  CheckCircle2,
  AlertTriangle,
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

export const Route = createFileRoute("/guide")({
  head: () => ({
    meta: [
      { title: "User Guide — StreamKeeper" },
      {
        name: "description",
        content: "Detailed documentation and user guide for StreamKeeper core features.",
      },
    ],
  }),
  component: GuidePage,
});

function GuidePage() {
  const [activeTab, setActiveTab] = useState("nodes");

  return (
    <>
      <Topbar
        title="User Guide & System Architecture"
        subtitle="Hướng dẫn chi tiết cách vận hành hệ thống StreamKeeper & 3 tính năng cốt lõi"
      />

      <div className="space-y-8 p-6 max-w-7xl mx-auto">
        {/* Banner Tổng quan */}
        <section className="panel grid-lines relative overflow-hidden p-6 sm:p-8">
          <div className="absolute inset-0 bg-gradient-to-br from-primary/10 via-transparent to-accent/10" />
          <div className="relative z-10 space-y-4">
            <div className="inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/10 px-3 py-1 text-xs font-mono text-primary">
              <BookOpen className="h-3.5 w-3.5" />
              <span>StreamKeeper Documentation v2.0</span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-bold tracking-tight">
              Chào mừng bạn đến với tài liệu hướng dẫn StreamKeeper
            </h2>
            <p className="text-muted-foreground text-sm sm:text-base leading-relaxed max-w-3xl">
              StreamKeeper là hệ thống tự động theo dõi, ghi hình bài phát trực tiếp (Live Stream) từ TikTok và lưu trữ đám mây không giới hạn dung lượng qua Telegram Storage Bot. Hệ thống chạy hoàn toàn tự động 24/7.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2">
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Activity className="h-5 w-5 text-primary shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-foreground">Tự động 24/7</h4>
                  <p className="text-xs text-muted-foreground">Tự động quét status & ghi hình HLS không làm rớt segment.</p>
                </div>
              </div>
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Globe className="h-5 w-5 text-emerald-500 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-foreground">Không tốn Disk</h4>
                  <p className="text-xs text-muted-foreground">Đẩy trực tiếp video lên Telegram Bot Storage theo thời gian thực.</p>
                </div>
              </div>
              <div className="flex items-start gap-3 rounded-lg border border-border/60 bg-surface/50 p-3">
                <Cpu className="h-5 w-5 text-purple-500 shrink-0 mt-0.5" />
                <div>
                  <h4 className="text-xs font-bold uppercase tracking-wider text-foreground">Phân tán & Anti-Bot</h4>
                  <p className="text-xs text-muted-foreground">Hỗ trợ Edge Nodes chia tải & Proxy Pool chống bị chặn IP.</p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Nội dung chính điều hướng bằng Tabs */}
        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-6">
          <TabsList className="grid grid-cols-2 sm:grid-cols-4 w-full h-auto p-1 bg-surface border border-border">
            <TabsTrigger value="nodes" className="py-2.5 flex items-center gap-2">
              <Server className="h-4 w-4" />
              <span className="truncate">Edge Nodes</span>
            </TabsTrigger>
            <TabsTrigger value="proxies" className="py-2.5 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" />
              <span className="truncate">Proxies & Anti-Bot</span>
            </TabsTrigger>
            <TabsTrigger value="webhooks" className="py-2.5 flex items-center gap-2">
              <WebhookIcon className="h-4 w-4" />
              <span className="truncate">Webhooks</span>
            </TabsTrigger>
            <TabsTrigger value="workflow" className="py-2.5 flex items-center gap-2">
              <Compass className="h-4 w-4" />
              <span className="truncate">Discovery vs Targets</span>
            </TabsTrigger>
          </TabsList>

          {/* TAB 1: EDGE NODES */}
          <TabsContent value="nodes" className="space-y-6">
            <Card className="border-border">
              <CardHeader>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-lg bg-primary/10 text-primary">
                    <Server className="h-6 w-6" />
                  </div>
                  <div>
                    <CardTitle className="text-xl">Edge Nodes (Node Phân Tán Ghi Hình)</CardTitle>
                    <CardDescription>Mở rộng quy mô ghi hình không giới hạn bằng các máy chủ phụ (Worker Nodes)</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-6 text-sm">
                <div className="space-y-3">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Zap className="h-4 w-4 text-amber-500" /> Edge Node là gì & Tại sao cần thiết?
                  </h3>
                  <p className="text-muted-foreground leading-relaxed">
                    Khi bạn theo dõi hàng chục hoặc hàng trăm tài khoản TikTok cùng phát sóng một lúc, một máy chủ duy nhất có thể bị quá tải CPU/Băng thông. <strong>Edge Nodes</strong> cho phép bạn gắn thêm các VPS phụ từ nhiều vùng địa lý khác nhau để gánh tải ghi hình.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="rounded-lg border border-border bg-surface/30 p-4 space-y-2">
                    <h4 className="font-medium text-foreground flex items-center gap-2">
                      <CheckCircle2 className="h-4 w-4 text-emerald-500" /> Tự động Phân bổ Slot (Slot Allocation)
                    </h4>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Mỗi Edge Node đăng ký số lượng luồng ghi hình tối đa (`max_slots`, ví dụ: 5 slots). Khi một kênh lên live, Master API tự động giao việc cho Node còn trống slot và có độ trễ thấp nhất.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border bg-surface/30 p-4 space-y-2">
                    <h4 className="font-medium text-foreground flex items-center gap-2">
                      <RefreshCw className="h-4 w-4 text-blue-500" /> Nhịp tim Heartbeat & Auto-Failover
                    </h4>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Mỗi 10 giây, Edge Node gửi nhịp tim báo báo CPU/RAM và dung lượng đĩa còn trống về Master. Nếu 1 Node bị sập, Master tự động chuyển luồng ghi hình sang Node khác.
                    </p>
                  </div>
                </div>

                <div className="space-y-3 pt-2">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Terminal className="h-4 w-4 text-primary" /> Hướng dẫn chạy thêm 1 Edge Node mới
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Trên bất kỳ máy chủ Linux/VPS nào khác, bạn chỉ cần tạo file `docker-compose.yml` với cấu hình sau:
                  </p>
                  <pre className="p-4 rounded-lg bg-black/80 font-mono text-xs text-emerald-400 overflow-x-auto border border-border">
{`services:
  edge-worker:
    image: ghcr.io/daihoangphuc/streamkeeper/streamkeeper-backend:latest
    command: python -m apps.worker.main
    environment:
      - MASTER_API_URL=https://streamkeeper.phucndh.site
      - WORKER_AUTH_TOKEN=your_secure_worker_token
      - NODE_NAME=singapore-vps-node-1
      - MAX_CONCURRENT_SLOTS=5`}
                  </pre>
                </div>

                <div className="flex justify-end pt-2">
                  <Link to="/nodes">
                    <Button className="gap-2">
                      <span>Quản lý Edge Nodes ngay</span>
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                  </Link>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 2: PROXIES & ANTI-BOT */}
          <TabsContent value="proxies" className="space-y-6">
            <Card className="border-border">
              <CardHeader>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 text-emerald-500">
                    <ShieldCheck className="h-6 w-6" />
                  </div>
                  <div>
                    <CardTitle className="text-xl">Proxies & Anti-Bot (Vượt Rào Cản TikTok)</CardTitle>
                    <CardDescription>Xoay vòng IP và quản lý Proxy Pool chống bị chặn IP / Rate Limit HTTP 429</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-6 text-sm">
                <div className="space-y-3">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Globe className="h-4 w-4 text-emerald-500" /> Cơ chế chống chặn Anti-Bot của TikTok
                  </h3>
                  <p className="text-muted-foreground leading-relaxed">
                    TikTok áp dụng cơ chế bảo mật rất nghiêm ngặt (WAF & Rate Limiting). Nếu server của bạn kiểm tra live status liên tục bằng 1 địa chỉ IP duy nhất, IP đó sẽ bị dính lỗi <code>HTTP 429 Too Many Requests</code> hoặc bắt giải Captcha.
                  </p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="rounded-lg border border-border bg-surface/30 p-4 space-y-2">
                    <h4 className="font-medium text-foreground text-xs uppercase tracking-wider">1. Rotating Proxy Pool</h4>
                    <p className="text-xs text-muted-foreground">
                      StreamKeeper tự động xoay vòng IP từ danh sách Proxy (HTTP, HTTPS, SOCKS5) cho từng lượt quét polling.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border bg-surface/30 p-4 space-y-2">
                    <h4 className="font-medium text-foreground text-xs uppercase tracking-wider">2. Cookie & Mobile Headers</h4>
                    <p className="text-xs text-muted-foreground">
                      Hệ thống tự động giả lập User-Agent của ứng dụng TikTok Mobile và Web Player chuẩn để tránh bị phát hiện bot.
                    </p>
                  </div>

                  <div className="rounded-lg border border-border bg-surface/30 p-4 space-y-2">
                    <h4 className="font-medium text-foreground text-xs uppercase tracking-wider">3. Health Check & Quarantine</h4>
                    <p className="text-xs text-muted-foreground">
                      Các Proxy bị hỏng hoặc bị TikTok tạm chặn IP sẽ bị đưa vào danh sách cách ly (Quarantine) để tự động phục hồi sau.
                    </p>
                  </div>
                </div>

                <div className="space-y-3 pt-2">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Info className="h-4 w-4 text-blue-500" /> Định dạng Proxy hỗ trợ
                  </h3>
                  <div className="rounded-lg border border-border bg-surface p-4 space-y-2 font-mono text-xs">
                    <p className="text-muted-foreground"># Định dạng 1: HTTP / HTTPS Proxy có xác thực</p>
                    <p className="text-emerald-400">http://username:password@103.1.2.3:8080</p>
                    <p className="text-muted-foreground pt-1"># Định dạng 2: SOCKS5 Proxy</p>
                    <p className="text-emerald-400">socks5://103.1.2.3:1080</p>
                  </div>
                </div>

                <div className="flex justify-end pt-2">
                  <Link to="/proxies">
                    <Button className="gap-2 bg-emerald-600 hover:bg-emerald-700 text-white">
                      <span>Cấu hình Proxies ngay</span>
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                  </Link>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 3: WEBHOOKS */}
          <TabsContent value="webhooks" className="space-y-6">
            <Card className="border-border">
              <CardHeader>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-lg bg-purple-500/10 text-purple-500">
                    <WebhookIcon className="h-6 w-6" />
                  </div>
                  <div>
                    <CardTitle className="text-xl">Webhooks (Thông báo Sự Kiện Real-Time)</CardTitle>
                    <CardDescription>Nhận thông báo tức thì tới Server / Bot Discord / Telegram của bạn qua HTTP POST</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-6 text-sm">
                <div className="space-y-3">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Zap className="h-4 w-4 text-purple-500" /> Tích hợp Hệ thống Bên ngoài qua Webhook
                  </h3>
                  <p className="text-muted-foreground leading-relaxed">
                    Khi một kênh bắt đầu phát live hoặc hoàn thành bản ghi hình, StreamKeeper sẽ tự động gửi một gói thông điệp <code>HTTP POST JSON</code> tới URL Webhook mà bạn cài đặt.
                  </p>
                </div>

                <div className="space-y-3">
                  <h4 className="font-medium text-foreground">Các sự kiện Webhook hỗ trợ:</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="p-3 rounded-lg border border-border bg-surface/40">
                      <Badge variant="outline" className="mb-1 font-mono text-[10px] text-emerald-500 border-emerald-500/30">live.started</Badge>
                      <p className="text-xs text-muted-foreground">Phát ra ngay khi hệ thống phát hiện Streamer bắt đầu phát trực tiếp.</p>
                    </div>
                    <div className="p-3 rounded-lg border border-border bg-surface/40">
                      <Badge variant="outline" className="mb-1 font-mono text-[10px] text-blue-500 border-blue-500/30">recording.completed</Badge>
                      <p className="text-xs text-muted-foreground">Phát ra khi buổi live kết thúc & video đã được upload an toàn lên Telegram.</p>
                    </div>
                    <div className="p-3 rounded-lg border border-border bg-surface/40">
                      <Badge variant="outline" className="mb-1 font-mono text-[10px] text-amber-500 border-amber-500/30">recording.failed</Badge>
                      <p className="text-xs text-muted-foreground">Báo động khi buổi ghi hình gặp sự cố gián đoạn hoặc lỗi mạng.</p>
                    </div>
                    <div className="p-3 rounded-lg border border-border bg-surface/40">
                      <Badge variant="outline" className="mb-1 font-mono text-[10px] text-purple-500 border-purple-500/30">target.status_changed</Badge>
                      <p className="text-xs text-muted-foreground">Thay đổi trạng thái của Target (Active / Paused).</p>
                    </div>
                  </div>
                </div>

                <div className="space-y-3 pt-2">
                  <h3 className="font-semibold text-base flex items-center gap-2 text-foreground">
                    <Lock className="h-4 w-4 text-emerald-500" /> Chữ ký Bảo mật HMAC Signature
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Mỗi request Webhook đi kèm header <code>X-StreamKeeper-Signature</code> mã hóa SHA256 bằng secret key để đảm bảo request thực sự đến từ StreamKeeper của bạn.
                  </p>
                </div>

                <div className="flex justify-end pt-2">
                  <Link to="/webhooks">
                    <Button className="gap-2 bg-purple-600 hover:bg-purple-700 text-white">
                      <span>Cài đặt Webhooks ngay</span>
                      <ArrowRight className="h-4 w-4" />
                    </Button>
                  </Link>
                </div>
              </CardContent>
            </Card>
          </TabsContent>

          {/* TAB 4: WORKFLOW DISCOVERY VS TARGETS */}
          <TabsContent value="workflow" className="space-y-6">
            <Card className="border-border">
              <CardHeader>
                <div className="flex items-center gap-3">
                  <div className="p-2.5 rounded-lg bg-blue-500/10 text-blue-500">
                    <Compass className="h-6 w-6" />
                  </div>
                  <div>
                    <CardTitle className="text-xl">Phân biệt Discovery và Targets</CardTitle>
                    <CardDescription>Hiểu rõ mục đích sử dụng & tối ưu hóa quy trình làm việc trên giao diện</CardDescription>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="space-y-6 text-sm">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* Cột Discovery */}
                  <div className="rounded-xl border border-border bg-surface/50 p-5 space-y-4">
                    <div className="flex items-center gap-2 text-primary font-bold text-lg">
                      <Compass className="h-5 w-5" />
                      <span>Trang Discovery (`/discovery`)</span>
                    </div>
                    <Badge variant="secondary" className="font-normal">Mục đích: Tìm kiếm & Khám phá</Badge>
                    <ul className="space-y-2 text-xs text-muted-foreground leading-relaxed list-disc list-inside">
                      <li><strong>Khi nào nên dùng:</strong> Khi bạn chưa có username chính xác, muốn tìm kiếm streamer theo từ khóa (VD: `diana`, `dance`, `gaming`).</li>
                      <li><strong>Chức năng chính:</strong> Tra cứu thông tin profile TikTok, số lượng follower, bio, avatar và kiểm tra xem streamer đó có đang live hay không.</li>
                      <li><strong>Hành động:</strong> Bấm nút <code>+ Track</code> trên kết quả tìm kiếm để đưa streamer đó vào danh sách theo dõi tự động.</li>
                    </ul>
                    <Link to="/discovery" className="block pt-2">
                      <Button variant="outline" className="w-full gap-2">
                        <span>Đến trang Discovery</span>
                        <ArrowRight className="h-4 w-4" />
                      </Button>
                    </Link>
                  </div>

                  {/* Cột Targets */}
                  <div className="rounded-xl border border-border bg-surface/50 p-5 space-y-4">
                    <div className="flex items-center gap-2 text-emerald-500 font-bold text-lg">
                      <Radio className="h-5 w-5" />
                      <span>Trang Targets (`/targets`)</span>
                    </div>
                    <Badge variant="secondary" className="font-normal">Mục đích: Quản lý & Giám sát Watchlist</Badge>
                    <ul className="space-y-2 text-xs text-muted-foreground leading-relaxed list-disc list-inside">
                      <li><strong>Khi nào nên dùng:</strong> Khi bạn đã có sẵn username chính xác (VD: `@loantrinh9`) hoặc cần quản lý danh sách kênh đã lưu.</li>
                      <li><strong>Chức năng chính:</strong> Xem danh sách các kênh đang theo dõi, trạng thái phát sóng Live/Offline, chất lượng ghi hình (`source`, `1080p`), bật/tắt tạm dừng ghi hình.</li>
                      <li><strong>Hành động:</strong> Thêm nhanh Target bằng Dialog <code>+ Thêm Target</code> hoặc quản lý xóa/tạm dừng các target hiện có.</li>
                    </ul>
                    <Link to="/targets" className="block pt-2">
                      <Button variant="outline" className="w-full gap-2">
                        <span>Đến trang Targets</span>
                        <ArrowRight className="h-4 w-4" />
                      </Button>
                    </Link>
                  </div>
                </div>

                <div className="rounded-lg border border-primary/20 bg-primary/5 p-4 flex items-start gap-3 text-xs text-muted-foreground">
                  <Info className="h-5 w-5 text-primary shrink-0 mt-0.5" />
                  <div>
                    <span className="font-semibold text-foreground">Mẹo quy trình chuẩn:</span>
                    <p className="mt-0.5 leading-relaxed">
                      Nếu bạn muốn tìm kênh hot mới ➔ Dùng <strong>Discovery</strong>. Nếu bạn đã có danh sách ID streamer từ trước ➔ Vào trực tiếp <strong>Targets</strong> và bấm <strong>+ Thêm Target</strong> để nhập hàng loạt cực nhanh!
                    </p>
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

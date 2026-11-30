import { createFileRoute, Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Database,
  EyeOff,
  HardDrive,
  KeyRound,
  Lock,
  ShieldCheck,
  Trash2,
} from "lucide-react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useLang } from "@/lib/i18n";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — StreamKeeper" },
      { name: "description", content: "StreamKeeper privacy policy and data handling practices." },
    ],
  }),
  component: PrivacyPolicy,
});

function PrivacyPolicy() {
  const lang = useLang();
  const vi = lang === "vi";

  const highlights = [
    {
      icon: Lock,
      title: vi ? "Không lưu token ở trình duyệt" : "Zero browser tokens",
      desc: vi
        ? "Phiên đăng nhập mã hoá AES-256-GCM trong HttpOnly Cookie tại Cloudflare Edge."
        : "Sessions are AES-256-GCM encrypted in HttpOnly cookies at the Cloudflare Edge.",
    },
    {
      icon: Database,
      title: vi ? "Cách ly dữ liệu đa người dùng" : "Multi-tenant isolation",
      desc: vi
        ? "Danh sách kênh và bản ghi được tách biệt hoàn toàn theo từng tài khoản."
        : "Monitored channels and recordings are strictly isolated per account.",
    },
    {
      icon: EyeOff,
      title: vi ? "Không bán dữ liệu cá nhân" : "No data monetization",
      desc: vi
        ? "Chỉ thu thập email, tên và ảnh đại diện cơ bản để định danh tài khoản."
        : "Only minimal identity fields (email, name, avatar) are used to run your console.",
    },
  ];

  const sections = [
    {
      id: "data-collected",
      icon: KeyRound,
      title: vi ? "1. Thông tin chúng tôi thu thập" : "1. Information We Collect",
      body: vi
        ? [
            "Khi bạn đăng nhập bằng Google, StreamKeeper chỉ yêu cầu nhóm quyền tối thiểu (openid, email, profile) gồm địa chỉ email, tên hiển thị và ảnh đại diện nhằm khởi tạo và định danh tài khoản của bạn.",
            "Chúng tôi không yêu cầu quyền truy cập Gmail, Google Drive, danh bạ hay bất kỳ dữ liệu riêng tư nào khác trong tài khoản Google của bạn.",
          ]
        : [
            "When you sign in with Google, StreamKeeper requests only the minimal OIDC scopes (openid, email, profile) — your email address, display name, and avatar — to create and identify your account.",
            "We never request access to your Gmail, Google Drive, contacts, or any other private Google account data.",
          ],
    },
    {
      id: "session-security",
      icon: Lock,
      title: vi ? "2. Bảo mật phiên đăng nhập" : "2. Session Security",
      body: vi
        ? [
            "Toàn bộ phiên đăng nhập được mã hoá bằng chuẩn AES-256-GCM bên trong HttpOnly, Secure Cookie tại lớp Cloudflare Edge BFF.",
            "Trình duyệt không lưu giữ OAuth token hay mật khẩu trong localStorage hoặc sessionStorage, giúp giảm thiểu tối đa rủi ro đánh cắp phiên qua XSS.",
          ]
        : [
            "All authenticated sessions are encrypted using AES-256-GCM inside HttpOnly, Secure cookies managed by our Cloudflare Edge BFF.",
            "No OAuth tokens or secrets are exposed to client-side JavaScript or localStorage, reducing session hijacking risk.",
          ],
    },
    {
      id: "storage-isolation",
      icon: HardDrive,
      title: vi ? "3. Quyền riêng tư dữ liệu & Lưu trữ" : "3. Data Isolation & Storage",
      body: vi
        ? [
            "Mọi kênh theo dõi, phiên ghi hình và file xuất MP4 đều được gắn chặt với tài khoản sở hữu (multi-tenant isolation). Người dùng khác không thể xem hoặc truy cập danh sách theo dõi của bạn.",
            "Hệ thống lưu trữ bản ghi được vận hành tự động ở phía máy chủ nhằm đảm bảo tốc độ phát lại mượt mà và ổn định. Chúng tôi không bán, cho thuê hoặc chia sẻ thông tin cá nhân của bạn cho bên thứ ba vì mục đích quảng cáo.",
          ]
        : [
            "Every monitored channel, recording session, and MP4 export is strictly scoped to its owning account via multi-tenant isolation. Other users cannot view or access your library.",
            "Archive storage is automatically managed server-side for smooth playback. We never sell, rent, or share personal information with third parties for advertising.",
          ],
    },
    {
      id: "retention-deletion",
      icon: Trash2,
      title: vi ? "4. Lưu giữ, Xoá dữ liệu & Yêu cầu gỡ bỏ" : "4. Retention, Deletion & Takedowns",
      body: vi
        ? [
            "Bạn có toàn quyền xoá từng kênh theo dõi hoặc từng bản ghi ngay trong bảng điều khiển StreamKeeper. Các bản ghi đã xoá sẽ được dọn khỏi bộ nhớ lưu trữ theo chu kỳ dọn rác tự động.",
            "Nếu bạn cần xoá toàn bộ tài khoản, dữ liệu cá nhân hoặc gửi yêu cầu gỡ bỏ nội dung bản quyền (DMCA), vui lòng liên hệ trực tiếp với quản trị viên StreamKeeper để được xử lý nhanh chóng.",
          ]
        : [
            "You can delete individual monitored channels or recordings at any time inside the StreamKeeper console. Deleted recordings are purged by our automated cleanup workers.",
            "To request full account/data deletion or submit a copyright takedown (DMCA) notice, please contact the StreamKeeper administrator directly.",
          ],
    },
  ];

  return (
    <PublicPageShell maxWidthClass="max-w-5xl">
      <div className="space-y-10">
        {/* Hero */}
        <section className="rounded-2xl border border-border bg-surface p-6 shadow-xs sm:p-8">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-3">
              <div className="inline-flex items-center gap-2 rounded-full border border-primary/25 bg-primary/8 px-3 py-1 text-xs font-medium text-primary">
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{vi ? "Minh bạch & An toàn dữ liệu" : "Privacy & Security"}</span>
              </div>
              <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl lg:text-4xl">
                {vi ? "Chính sách Bảo mật" : "Privacy Policy"}
              </h1>
              <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                {vi
                  ? "StreamKeeper được thiết kế theo nguyên tắc thu thập dữ liệu tối thiểu, mã hoá phiên ở biên mạng và cách ly chặt chẽ giữa các tài khoản."
                  : "StreamKeeper is designed around data minimization, edge-encrypted sessions, and strict per-account isolation."}
              </p>
            </div>
            <div className="shrink-0 rounded-xl border border-border/80 bg-surface-2/60 px-4 py-2.5 text-xs text-muted-foreground">
              <div className="font-semibold text-foreground">
                {vi ? "Hiệu lực từ" : "Effective"}
              </div>
              <div className="mt-0.5 tabular-nums">2026 · v2.0</div>
            </div>
          </div>

          {/* 3 highlight cards */}
          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {highlights.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-xl border border-border/80 bg-background/70 p-4"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <h2 className="text-sm font-semibold text-foreground">{item.title}</h2>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{item.desc}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Mobile TOC strip */}
        <nav
          aria-label={vi ? "Mục lục nhanh" : "Quick table of contents"}
          className="flex items-center gap-2 overflow-x-auto pb-1 lg:hidden"
        >
          {sections.map((sec) => (
            <a
              key={sec.id}
              href={`#${sec.id}`}
              className="shrink-0 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            >
              {sec.title}
            </a>
          ))}
        </nav>

        {/* Main 2-column content */}
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-[230px_minmax(0,1fr)] lg:items-start">
          {/* Desktop sticky TOC */}
          <aside className="hidden lg:sticky lg:top-20 lg:block">
            <div className="rounded-2xl border border-border bg-surface p-4">
              <div className="data-label mb-3 text-muted-foreground">
                {vi ? "Mục lục" : "Contents"}
              </div>
              <nav aria-label={vi ? "Mục lục chính sách" : "Policy sections"} className="space-y-1">
                {sections.map((sec) => (
                  <a
                    key={sec.id}
                    href={`#${sec.id}`}
                    className="block rounded-lg px-2.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
                  >
                    {sec.title}
                  </a>
                ))}
              </nav>
            </div>
          </aside>

          {/* Sections */}
          <div className="space-y-5">
            {sections.map((sec) => {
              const Icon = sec.icon;
              return (
                <section
                  key={sec.id}
                  id={sec.id}
                  className="scroll-mt-24 rounded-2xl border border-border bg-surface p-5 shadow-xs sm:p-6"
                >
                  <div className="flex items-center gap-3 border-b border-border/70 pb-3.5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <h2 className="text-base font-bold tracking-tight text-foreground sm:text-lg">
                      {sec.title}
                    </h2>
                  </div>
                  <div className="mt-4 space-y-3 text-sm leading-relaxed text-muted-foreground">
                    {sec.body.map((paragraph) => (
                      <p key={paragraph}>{paragraph}</p>
                    ))}
                  </div>
                </section>
              );
            })}

            {/* Related navigation callout */}
            <div className="flex flex-col items-start justify-between gap-4 rounded-2xl border border-border bg-surface-2/50 p-5 sm:flex-row sm:items-center sm:p-6">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {vi ? "Xem thêm Điều khoản Dịch vụ & Bảng giá" : "Explore Terms & Pricing"}
                </h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {vi
                    ? "Tìm hiểu quy định sử dụng công bằng, bản quyền nội dung và các gói dịch vụ hiện có."
                    : "Review fair-use guidelines, content ownership rules, and available subscription tiers."}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link to="/terms">{vi ? "Điều khoản dịch vụ" : "Terms of Service"}</Link>
                </Button>
                <Button asChild size="sm">
                  <Link to="/pricing">
                    <span>{vi ? "Xem bảng giá" : "View Pricing"}</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </PublicPageShell>
  );
}

import { createFileRoute, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowRight,
  CreditCard,
  FileText,
  Scale,
  Server,
  ShieldAlert,
  UserCheck,
} from "lucide-react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useLang } from "@/lib/i18n";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms of Service — StreamKeeper" },
      {
        name: "description",
        content: "Terms of service and fair use guidelines for StreamKeeper.",
      },
    ],
  }),
  component: TermsOfService,
});

function TermsOfService() {
  const lang = useLang();
  const vi = lang === "vi";

  const highlights = [
    {
      icon: UserCheck,
      title: vi ? "Lưu trữ cá nhân & Creator" : "Personal & creator backups",
      desc: vi
        ? "Công cụ tự động sao lưu các buổi phát sóng công khai phục vụ quản lý nội dung."
        : "Automated archiving of public broadcasts for personal and creator workflows.",
    },
    {
      icon: CreditCard,
      title: vi ? "Gói dịch vụ minh bạch" : "Clear plan limits",
      desc: vi
        ? "Hạn mức kênh và quyền xuất MP4 áp dụng rõ ràng theo gói Free, Pro, Unlimited."
        : "Channel quotas and MP4 export access clearly follow Free, Pro, and Unlimited tiers.",
    },
    {
      icon: Scale,
      title: vi ? "Tôn trọng bản quyền" : "Respect for copyright",
      desc: vi
        ? "Người dùng chịu trách nhiệm đảm bảo quyền hợp pháp với nội dung mình lưu trữ."
        : "Users remain responsible for legal rights over archived streams.",
    },
  ];

  const sections = [
    {
      id: "scope",
      icon: Server,
      title: vi ? "1. Phạm vi dịch vụ" : "1. Scope of Service",
      body: vi
        ? [
            "StreamKeeper cung cấp nền tảng tự động theo dõi trạng thái trực tuyến, ghi hình và lưu trữ các buổi phát sóng công khai (như TikTok Live) nhằm hỗ trợ sao lưu nội dung cho nhà sáng tạo, đội ngũ biên tập và lưu trữ cá nhân.",
            "Hệ thống hoạt động theo cơ chế tự động phát hiện và ghi lại luồng phát sóng công khai; độ ổn định có thể phụ thuộc vào kết nối mạng hoặc thay đổi kỹ thuật từ nền tảng phát sóng nguồn.",
          ]
        : [
            "StreamKeeper provides an automated monitoring, recording, and archiving platform for publicly accessible livestreams (such as TikTok Live) to support creator backups, editing workflows, and personal archiving.",
            "Recording reliability may depend on network conditions or technical changes introduced by upstream broadcast platforms.",
          ],
    },
    {
      id: "user-responsibility",
      icon: Scale,
      title: vi
        ? "2. Trách nhiệm & Bản quyền của người dùng"
        : "2. User Responsibility & Copyright",
      body: vi
        ? [
            "Bạn chịu hoàn toàn trách nhiệm pháp lý đối với danh sách kênh bạn thêm vào và mọi bản ghi được tạo ra từ tài khoản của bạn. Không sử dụng dịch vụ để lưu trữ, phát tán trái phép nội dung có bản quyền hoặc vi phạm pháp luật hiện hành.",
            "Không cố tình khai thác lỗi hệ thống, vượt qua giới hạn hạn mức gói hoặc gây quá tải hạ tầng máy chủ của StreamKeeper.",
          ]
        : [
            "You are solely responsible for the channels you monitor and any recordings generated under your account. Do not use the service to archive or redistribute copyrighted content without permission or in violation of applicable laws.",
            "You must not attempt to bypass plan quotas, exploit system vulnerabilities, or intentionally overload StreamKeeper infrastructure.",
          ],
    },
    {
      id: "plans-billing",
      icon: CreditCard,
      title: vi ? "3. Gói dịch vụ, Hạn mức & Thanh toán" : "3. Plans, Quotas & Billing",
      body: vi
        ? [
            "Tài khoản mặc định sử dụng gói Free (giới hạn 2 kênh theo dõi, hỗ trợ xem lại trực tuyến HLS). Gói Pro và Unlimited mở rộng hạn mức kênh và mở khóa tính năng xuất file MP4 theo bảng giá công khai.",
            "Khi gói trả phí hết hạn, tài khoản sẽ tự động chuyển về giới hạn gói Free mà không xoá danh sách kênh hiện có. Hạn mức có thể được điều chỉnh trong trường hợp phát hiện hành vi lạm dụng tài nguyên bất thường.",
          ]
        : [
            "Accounts start on the Free tier (up to 2 monitored channels with online HLS playback). Pro and Unlimited plans expand channel quotas and unlock MP4 exports according to our published Pricing page.",
            "When a paid plan expires, your account automatically reverts to Free tier limits without deleting existing channel records. Quotas may be adjusted if abnormal resource abuse is detected.",
          ],
    },
    {
      id: "availability",
      icon: AlertTriangle,
      title: vi ? "4. Tính sẵn sàng & Miễn trừ trách nhiệm" : "4. Availability & Disclaimer",
      body: vi
        ? [
            "Dịch vụ được cung cấp theo nguyên trạng (“as-is”). Chúng tôi luôn nỗ lực duy trì thời gian hoạt động cao nhất thông qua cụm Edge Worker phân tán, nhưng không cam kết tuyệt đối 100% không gián đoạn khi nền tảng gốc thay đổi giao thức.",
            "StreamKeeper không chịu trách nhiệm đối với các thiệt hại gián tiếp phát sinh từ việc gián đoạn bản ghi hoặc mất dữ liệu ngoài tầm kiểm soát kỹ thuật.",
          ]
        : [
            'The service is provided on an "as-is" basis. While we strive for high availability via distributed Edge Workers, uninterrupted capture cannot be guaranteed if upstream platforms alter their streaming protocols.',
            "StreamKeeper is not liable for indirect damages arising from missed recordings or upstream interruptions beyond our technical control.",
          ],
    },
    {
      id: "enforcement",
      icon: ShieldAlert,
      title: vi ? "5. Tạm ngưng & Cập nhật điều khoản" : "5. Enforcement & Updates",
      body: vi
        ? [
            "Quản trị viên có quyền tạm ngưng hoặc chấm dứt tài khoản vi phạm nghiêm trọng điều khoản sử dụng hoặc yêu cầu bản quyền hợp lệ.",
            "Điều khoản này có thể được cập nhật định kỳ để phản ánh các tính năng và chính sách mới. Việc bạn tiếp tục sử dụng StreamKeeper sau khi cập nhật đồng nghĩa với việc bạn chấp nhận phiên bản mới nhất.",
          ]
        : [
            "Administrators reserve the right to suspend or terminate accounts that materially violate these terms or valid copyright takedown notices.",
            "These terms may be updated periodically to reflect new features or policies. Continued use of StreamKeeper after updates constitutes acceptance of the revised terms.",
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
                <FileText className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{vi ? "Quy định sử dụng công bằng" : "Service Terms & Fair Use"}</span>
              </div>
              <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl lg:text-4xl">
                {vi ? "Điều khoản Dịch vụ" : "Terms of Service"}
              </h1>
              <p className="max-w-2xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                {vi
                  ? "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và quyền lợi theo từng gói sử dụng tại StreamKeeper."
                  : "Clear terms covering service scope, copyright responsibility, and plan entitlements on StreamKeeper."}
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
              <nav aria-label={vi ? "Mục lục điều khoản" : "Terms sections"} className="space-y-1">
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
                  {vi ? "Quan tâm đến quyền riêng tư hoặc nâng cấp gói?" : "Privacy & Plans"}
                </h3>
                <p className="mt-1 text-xs text-muted-foreground">
                  {vi
                    ? "Xem cách StreamKeeper bảo vệ phiên đăng nhập và so sánh các gói Free, Pro, Unlimited."
                    : "Learn how StreamKeeper protects your session and compare Free, Pro, and Unlimited plans."}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link to="/privacy">{vi ? "Chính sách bảo mật" : "Privacy Policy"}</Link>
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

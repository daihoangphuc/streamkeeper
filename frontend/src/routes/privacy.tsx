import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Database,
  EyeOff,
  FileCheck,
  HardDrive,
  KeyRound,
  Lock,
  RefreshCw,
  Share2,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useLang } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const PRIVACY_IDS = new Set([
  "data-collected",
  "data-usage",
  "session-isolation",
  "third-parties",
  "retention",
  "user-rights",
  "policy-updates",
]);

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — StreamKeeper" },
      { name: "description", content: "StreamKeeper privacy policy and data handling practices." },
      { property: "og:title", content: "Privacy Policy — StreamKeeper" },
      {
        property: "og:description",
        content: "StreamKeeper privacy policy and data handling practices.",
      },
    ],
  }),
  component: PrivacyPolicy,
});

interface LegalSection {
  id: string;
  icon: typeof KeyRound;
  title: string;
  paragraphs: string[];
  bullets?: string[];
}

function PrivacyPolicy() {
  const lang = useLang();
  const vi = lang === "vi";
  const [activeId, setActiveId] = useState(() => {
    if (typeof window === "undefined") return "data-collected";
    const hash = window.location.hash.slice(1);
    return PRIVACY_IDS.has(hash) ? hash : "data-collected";
  });

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const elements = Array.from(PRIVACY_IDS)
      .map((id) => document.getElementById(id))
      .filter((el): el is HTMLElement => el !== null);
    if (elements.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.find((entry) => entry.isIntersecting);
        if (visible?.target.id) {
          setActiveId(visible.target.id);
        }
      },
      { rootMargin: "-20% 0px -65% 0px", threshold: 0 },
    );
    for (const el of elements) observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const highlights = useMemo(
    () => [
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
    ],
    [vi],
  );

  const sections: LegalSection[] = vi
    ? [
        {
          id: "data-collected",
          icon: KeyRound,
          title: "1. Phạm vi áp dụng & Thông tin chúng tôi thu thập",
          paragraphs: [
            "Chính sách Bảo mật này áp dụng cho toàn bộ người dùng truy cập và sử dụng nền tảng StreamKeeper tại streamkeeper.phucndh.tech. Chúng tôi chỉ thu thập lượng thông tin tối thiểu cần thiết để vận hành dịch vụ ổn định và an toàn:",
          ],
          bullets: [
            "Thông tin tài khoản Google (OIDC với phạm vi tối thiểu openid, email, profile): địa chỉ email, tên hiển thị và ảnh đại diện để khởi tạo và định danh tài khoản.",
            "Dữ liệu nghiệp vụ do bạn tạo: danh sách kênh livestream theo dõi, cấu hình ghi hình, nhật ký phiên ghi và danh sách bản ghi gắn với tài khoản của bạn.",
            "Thông tin đơn hàng nâng cấp gói: mã đơn hàng nội bộ (dạng SKxxxxxxxx), gói dịch vụ, chu kỳ và mã tham chiếu giao dịch nếu bạn chủ động thực hiện nâng cấp. StreamKeeper không thu thập hay lưu trữ số thẻ ngân hàng, mã CVV hoặc mật khẩu ngân hàng của bạn.",
            "Thông tin kỹ thuật cơ bản: địa chỉ IP (qua CDN Cloudflare), User-Agent và correlation ID để chống lạm dụng (rate limiting) và chẩn đoán sự cố hệ thống.",
          ],
        },
        {
          id: "data-usage",
          icon: FileCheck,
          title: "2. Mục đích sử dụng dữ liệu",
          paragraphs: ["Dữ liệu thu thập được sử dụng đúng cho các mục đích vận hành dịch vụ sau:"],
          bullets: [
            "Xác thực danh tính, duy trì phiên đăng nhập an toàn và phân quyền chính xác theo vai trò và gói dịch vụ (Free, Pro, Unlimited).",
            "Thực thi tác vụ tự động phát hiện trạng thái trực tuyến, ghi hình, lưu trữ và phát lại HLS hoặc xuất tệp MP4 cho các kênh bạn đã thêm.",
            "Đối soát và kích hoạt tự động các đơn nâng cấp gói hợp lệ, ngăn chặn gian lận hoặc lặp lại giao dịch.",
            "Bảo vệ hạ tầng trước các hành vi spam, quá tải tài nguyên hoặc truy cập trái phép.",
          ],
        },
        {
          id: "session-isolation",
          icon: Lock,
          title: "3. Bảo mật phiên đăng nhập & Cách ly dữ liệu",
          paragraphs: [
            "StreamKeeper áp dụng kiến trúc Zero Client Token tại lớp Edge BFF. Khi bạn đăng nhập qua Google, token xác thực được niêm phong bằng thuật toán mã hóa xác thực AES-256-GCM bên trong HttpOnly, Secure Cookie.",
            "Trình duyệt không lưu OAuth token, mật khẩu hay API key quản trị trong localStorage hoặc sessionStorage, giúp hạn chế tối đa nguy cơ rò rỉ thông tin xác thực qua mã độc phía client.",
            "Ở tầng dữ liệu, mọi kênh theo dõi và bản ghi đều được gắn khóa sở hữu theo từng tài khoản (multi-tenant isolation). Các liên kết phát lại media (/media/*) sử dụng chữ ký HMAC ngắn hạn kèm thời gian hết hạn để tránh chia sẻ trái phép ngoài phiên.",
          ],
        },
        {
          id: "third-parties",
          icon: Share2,
          title: "4. Chia sẻ dữ liệu với hạ tầng bên thứ ba",
          paragraphs: [
            "StreamKeeper không bán, không cho thuê và không trao đổi dữ liệu cá nhân của bạn với bên thứ ba cho mục đích quảng cáo hay tiếp thị. Dữ liệu chỉ đi qua các nhà cung cấp hạ tầng thiết yếu để dịch vụ hoạt động:",
          ],
          bullets: [
            "Google Identity Services (OAuth 2.0 / OIDC): xác thực đăng nhập tài khoản Google của bạn theo cơ chế PKCE tiêu chuẩn.",
            "Cloudflare Workers & CDN: quản lý Edge BFF, bảo vệ chống tấn công mạng và phân phối phân đoạn video nhanh hơn.",
            "Cổng thanh toán / đối soát ngân hàng (khi được kích hoạt): chỉ tiếp nhận mã đơn hàng SKxxxxxxxx và số tiền giao dịch để xác nhận nâng cấp gói.",
          ],
        },
        {
          id: "retention",
          icon: HardDrive,
          title: "5. Lưu giữ bản ghi & Cơ chế tự động dọn dẹp",
          paragraphs: [
            "Các bản ghi livestream được lưu trữ trên hạ tầng lưu trữ phía máy chủ theo chính sách lưu giữ hiện hành của hệ thống. Để đảm bảo hiệu năng và dung lượng cho mọi người dùng, các bản ghi quá thời hạn lưu giữ hoặc các tệp tạm xuất MP4 đã hết hạn sẽ được dọn dẹp tự động.",
            "Khi bạn tự tay xóa một bản ghi hoặc ngừng theo dõi một kênh trong bảng điều khiển, liên kết sở hữu của tài khoản bạn được gỡ ngay lập tức; khi không còn người dùng nào giữ liên kết tới bản ghi đó, hệ thống sẽ xóa vĩnh viễn tệp lưu trữ gốc.",
          ],
        },
        {
          id: "user-rights",
          icon: Trash2,
          title: "6. Quyền của người dùng & Yêu cầu gỡ bỏ (DMCA)",
          paragraphs: ["Bạn luôn giữ quyền kiểm soát đối với dữ liệu của mình trên StreamKeeper:"],
          bullets: [
            "Xem thông tin tài khoản, gói dịch vụ, hạn mức sử dụng và lịch sử đơn nâng cấp trực tiếp trên giao diện web.",
            "Chủ động thêm, tạm dừng hoặc xóa bất kỳ kênh theo dõi và bản ghi nào gắn với tài khoản của bạn.",
            "Yêu cầu xóa hoàn toàn tài khoản và toàn bộ dữ liệu cá nhân liên quan bằng cách liên hệ trực tiếp với quản trị viên hệ thống.",
            "Gửi yêu cầu gỡ bỏ nội dung vi phạm bản quyền (DMCA) tới quản trị viên StreamKeeper kèm đường dẫn hoặc thông tin nhận diện cụ thể để được xem xét và xử lý kịp thời.",
          ],
        },
        {
          id: "policy-updates",
          icon: RefreshCw,
          title: "7. Cập nhật chính sách & Liên hệ quản trị viên",
          paragraphs: [
            "Chính sách Bảo mật này có thể được cập nhật định kỳ khi StreamKeeper bổ sung tính năng mới, thay đổi hạ tầng lưu trữ hoặc tích hợp cổng thanh toán mới. Phiên bản hiệu lực mới nhất luôn được công bố công khai ngay tại trang này.",
            "Nếu có câu hỏi về bảo mật dữ liệu, yêu cầu xóa tài khoản hoặc thông báo bản quyền, vui lòng liên hệ trực tiếp với quản trị viên vận hành StreamKeeper qua kênh hỗ trợ chính thức của dự án.",
          ],
        },
      ]
    : [
        {
          id: "data-collected",
          icon: KeyRound,
          title: "1. Scope & Information We Collect",
          paragraphs: [
            "This Privacy Policy applies to all visitors and users accessing StreamKeeper at streamkeeper.phucndh.tech. We collect only the minimum data strictly necessary to operate the platform securely:",
          ],
          bullets: [
            "Google account profile (minimal OIDC scopes openid, email, profile): email address, display name, and profile image to provision and identify your account.",
            "Workspace activity: monitored livestream channels, recording preferences, capture session logs, and recordings linked to your account.",
            "Billing order records: internal order code (SKxxxxxxxx), selected plan tier, billing cycle, and payment reference when you initiate an upgrade. StreamKeeper never collects or stores credit card numbers, CVVs, or banking passwords.",
            "Operational telemetry: IP address (via Cloudflare CDN), User-Agent, and request correlation IDs for rate limiting and reliability diagnostics.",
          ],
        },
        {
          id: "data-usage",
          icon: FileCheck,
          title: "2. How We Use Collected Information",
          paragraphs: [
            "Collected information is used strictly to deliver and protect the service:",
          ],
          bullets: [
            "Authenticate sessions and enforce role-based access control and subscription quotas (Free, Pro, Unlimited).",
            "Monitor broadcast status, capture source streams, serve HLS playback, and generate MP4 exports for your configured channels.",
            "Reconcile upgrade orders idempotently and prevent duplicate transactions or abuse.",
            "Defend system infrastructure against automated spam, quota evasion, and unauthorized access.",
          ],
        },
        {
          id: "session-isolation",
          icon: Lock,
          title: "3. Session Security & Multi-Tenant Isolation",
          paragraphs: [
            "StreamKeeper implements a Zero Client Token architecture at our Cloudflare Edge BFF. OAuth credentials are sealed with authenticated AES-256-GCM encryption inside HttpOnly, Secure cookies.",
            "No OAuth tokens, passwords, or privileged keys are exposed to browser JavaScript, localStorage, or sessionStorage.",
            "Application data is strictly scoped by account ownership. Media delivery URLs (/media/*) are signed with short-lived HMAC tokens and expiration timestamps.",
          ],
        },
        {
          id: "third-parties",
          icon: Share2,
          title: "4. Infrastructure & Third-Party Processors",
          paragraphs: [
            "StreamKeeper never sells, rents, or trades your personal information for advertising. Data flows only through core infrastructure required to run the service:",
          ],
          bullets: [
            "Google Identity Services (OAuth 2.0 / OIDC): standard PKCE authentication when signing in with Google.",
            "Cloudflare Workers & CDN: encrypted Edge BFF session handling, DDoS protection, and low-latency media caching.",
            "Payment verification providers (when enabled): receive only the SKxxxxxxxx order code and amount required to confirm upgrades.",
          ],
        },
        {
          id: "retention",
          icon: HardDrive,
          title: "5. Recording Retention & Automated Cleanup",
          paragraphs: [
            "Archived recordings are stored on managed server-side storage according to active platform retention policies. Expired temporary MP4 exports and recordings past retention windows are purged automatically.",
            "When you delete a recording or remove a channel in your console, your ownership link is removed immediately; underlying storage objects are permanently deleted once no remaining account references them.",
          ],
        },
        {
          id: "user-rights",
          icon: Trash2,
          title: "6. Your Rights & Takedown Requests (DMCA)",
          paragraphs: ["You remain in control of your account data on StreamKeeper:"],
          bullets: [
            "Inspect your profile, active plan entitlements, channel quota usage, and recent upgrade orders directly in the console.",
            "Add, pause, or delete monitored channels and recordings linked to your account at any time.",
            "Request permanent deletion of your account and associated records by contacting the StreamKeeper administrator.",
            "Submit copyright takedown (DMCA) notices with specific channel or recording identifiers for prompt review and removal.",
          ],
        },
        {
          id: "policy-updates",
          icon: RefreshCw,
          title: "7. Policy Updates & Administrator Contact",
          paragraphs: [
            "This Privacy Policy may be updated periodically as new features, storage optimizations, or payment integrations are introduced. The current effective version is always published here.",
            "For privacy inquiries, full account deletion requests, or copyright takedown notices, please reach out directly to the StreamKeeper platform administrator.",
          ],
        },
      ];

  return (
    <PublicPageShell>
      <div className="space-y-8">
        {/* Hero */}
        <section className="panel p-6 sm:p-8">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
            <div className="space-y-2.5">
              <p className="text-xs font-medium text-primary">
                {vi ? "Minh bạch và an toàn dữ liệu" : "Privacy and security"}
              </p>
              <h1 className="text-balance text-2xl font-bold tracking-tight sm:text-3xl lg:text-4xl">
                {vi ? "Chính sách Bảo mật" : "Privacy Policy"}
              </h1>
              <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground sm:text-base">
                {vi
                  ? "StreamKeeper được thiết kế theo nguyên tắc thu thập dữ liệu tối thiểu, mã hoá phiên ở biên mạng và cách ly chặt chẽ giữa các tài khoản."
                  : "StreamKeeper is designed around data minimization, edge-encrypted sessions, and strict per-account isolation."}
              </p>
            </div>

            <div className="grid shrink-0 grid-cols-2 gap-3 rounded-md border border-border bg-surface-2/60 p-3.5 text-xs sm:grid-cols-3 lg:grid-cols-1">
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Áp dụng cho" : "Applies to"}
                </div>
                <div translate="no" className="mt-0.5 font-mono font-semibold text-foreground">
                  streamkeeper.phucndh.tech
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Phiên bản hiệu lực" : "Effective version"}
                </div>
                <div className="mt-0.5 font-mono tabular-nums text-foreground">v2.1 (2026)</div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">
                  {vi ? "Ngôn ngữ" : "Languages"}
                </div>
                <div className="mt-0.5 font-mono text-foreground">VI / EN</div>
              </div>
            </div>
          </div>

          {/* 3 highlight blocks */}
          <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
            {highlights.map((item) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="rounded-md border border-border bg-background/60 p-4"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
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
          className="scroll-x flex items-center gap-2 pb-1 lg:hidden"
        >
          {sections.map((sec) => {
            const isActive = activeId === sec.id;
            return (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                aria-current={isActive ? "location" : undefined}
                onClick={() => setActiveId(sec.id)}
                className={cn(
                  "flex min-h-[40px] shrink-0 items-center rounded-md border px-3 py-1.5 text-xs font-medium transition-colors",
                  isActive
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-border bg-surface text-muted-foreground hover:border-primary/40 hover:text-foreground",
                )}
              >
                {sec.title}
              </a>
            );
          })}
        </nav>

        {/* Main 2-column content */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[260px_minmax(0,1fr)] lg:items-start lg:gap-8">
          {/* Desktop sticky TOC */}
          <aside className="hidden lg:sticky lg:top-24 lg:block">
            <div className="panel p-4">
              <div className="data-label mb-3 text-muted-foreground">
                {vi ? "Mục lục" : "Contents"}
              </div>
              <nav aria-label={vi ? "Mục lục chính sách" : "Policy sections"} className="space-y-1">
                {sections.map((sec) => {
                  const isActive = activeId === sec.id;
                  return (
                    <a
                      key={sec.id}
                      href={`#${sec.id}`}
                      aria-current={isActive ? "location" : undefined}
                      onClick={() => setActiveId(sec.id)}
                      className={cn(
                        "block rounded-md px-2.5 py-2 text-xs font-medium transition-colors",
                        isActive
                          ? "border-l-2 border-primary bg-muted text-foreground"
                          : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
                      )}
                    >
                      {sec.title}
                    </a>
                  );
                })}
              </nav>
            </div>
          </aside>

          {/* Sections */}
          <div className="space-y-5">
            {sections.map((sec) => {
              const Icon = sec.icon;
              return (
                <section key={sec.id} id={sec.id} className="panel scroll-mt-24 p-5 sm:p-6">
                  <div className="flex items-center gap-3 border-b border-border pb-3.5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <h2 className="text-base font-bold tracking-tight text-foreground sm:text-lg">
                      {sec.title}
                    </h2>
                  </div>
                  <div className="mt-4 max-w-prose space-y-3 text-sm leading-relaxed text-muted-foreground">
                    {sec.paragraphs.map((paragraph) => (
                      <p key={paragraph}>{paragraph}</p>
                    ))}
                    {sec.bullets ? (
                      <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted-foreground">
                        {sec.bullets.map((bullet) => (
                          <li key={bullet}>{bullet}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </section>
              );
            })}

            {/* Related navigation callout */}
            <div className="panel flex flex-col items-start justify-between gap-4 bg-surface-2/50 p-5 sm:flex-row sm:items-center sm:p-6">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {vi ? "Xem thêm Điều khoản Dịch vụ và Bảng giá" : "Explore Terms and Pricing"}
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
                  <Link to="/pricing">{vi ? "Xem bảng giá" : "View pricing"}</Link>
                </Button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </PublicPageShell>
  );
}

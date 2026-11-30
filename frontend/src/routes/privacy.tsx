import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { LangToggle, ThemeToggle } from "@/components/user-menu";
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

  return (
    <div className="min-app-frame w-full overflow-y-auto bg-background px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="flex items-center justify-between gap-3">
          <Button asChild variant="ghost" size="sm">
            <Link to="/login">
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              {vi ? "Quay lại đăng nhập" : "Back to sign in"}
            </Link>
          </Button>
          <div className="flex items-center gap-2">
            <LangToggle />
            <ThemeToggle />
          </div>
        </div>

        <article className="panel space-y-5 p-6 sm:p-8">
          <div className="flex items-center gap-3 border-b border-border pb-4">
            <span className="grid h-9 w-9 place-items-center rounded-md bg-primary/10 text-primary">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h1 className="text-xl font-bold tracking-tight">
                {vi ? "Chính sách Bảo mật" : "Privacy Policy"}
              </h1>
              <p className="text-xs text-muted-foreground">
                StreamKeeper · {vi ? "Cập nhật gần nhất: 2026" : "Last updated: 2026"}
              </p>
            </div>
          </div>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "1. Thông tin chúng tôi thu thập" : "1. Information We Collect"}
            </h2>
            <p>
              {vi
                ? "Khi bạn đăng nhập bằng Google, StreamKeeper chỉ yêu cầu các quyền tối thiểu (openid, email, profile) gồm địa chỉ email, tên hiển thị và ảnh đại diện để khởi tạo và nhận diện tài khoản của bạn."
                : "When you sign in with Google, StreamKeeper only requests minimal scopes (openid, email, profile) consisting of your email address, display name, and profile avatar to identify your account."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "2. Bảo mật phiên đăng nhập" : "2. Session Security"}
            </h2>
            <p>
              {vi
                ? "Toàn bộ phiên đăng nhập được mã hoá AES-256-GCM trong HttpOnly Cookie tại Cloudflare Edge BFF; trình duyệt không lưu giữ token hay mật khẩu ở localStorage."
                : "All sessions are encrypted with AES-256-GCM inside HttpOnly cookies at our Cloudflare Edge BFF; no OAuth tokens or secrets are exposed to browser JavaScript or localStorage."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "3. Quyền riêng tư dữ liệu & Lưu trữ" : "3. Data Isolation & Storage"}
            </h2>
            <p>
              {vi
                ? "Danh sách kênh theo dõi và bản ghi của bạn được cách ly theo tài khoản (multi-tenant). Nếu bạn kết nối kênh Telegram lưu trữ cá nhân (BYOS), bản ghi sẽ được đẩy trực tiếp vào kênh do bạn kiểm soát. Chúng tôi không bán hoặc chia sẻ dữ liệu cá nhân của bạn cho bên thứ ba."
                : "Your monitored channels and recordings are isolated to your account. If you link a personal Telegram storage channel (BYOS), archives are stored in the channel you control. We never sell or share personal data with third parties."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "4. Liên hệ & Xoá dữ liệu" : "4. Contact & Data Deletion"}
            </h2>
            <p>
              {vi
                ? "Bạn có thể yêu cầu xoá tài khoản, dữ liệu cá nhân hoặc gửi yêu cầu gỡ bỏ nội dung (DMCA) qua email: "
                : "You may request account/data deletion or submit a content takedown (DMCA) notice at: "}
              <a
                href="mailto:nguyendaihoangphuc24@gmail.com"
                className="font-mono text-primary hover:underline"
              >
                nguyendaihoangphuc24@gmail.com
              </a>
              .
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}

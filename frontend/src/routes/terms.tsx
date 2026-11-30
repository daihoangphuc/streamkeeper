import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowLeft, FileText } from "lucide-react";

import { Button } from "@/components/ui/button";
import { LangToggle, ThemeToggle } from "@/components/user-menu";
import { useLang } from "@/lib/i18n";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms of Service — StreamKeeper" },
      { name: "description", content: "StreamKeeper terms of service and acceptable use." },
    ],
  }),
  component: TermsOfService,
});

function TermsOfService() {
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
              <FileText className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h1 className="text-xl font-bold tracking-tight">
                {vi ? "Điều khoản Dịch vụ" : "Terms of Service"}
              </h1>
              <p className="text-xs text-muted-foreground">
                StreamKeeper · {vi ? "Cập nhật gần nhất: 2026" : "Last updated: 2026"}
              </p>
            </div>
          </div>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "1. Mục đích dịch vụ" : "1. Service Purpose"}
            </h2>
            <p>
              {vi
                ? "StreamKeeper cung cấp công cụ sao lưu và lưu trữ livestream tự động trên đám mây dành cho nhà sáng tạo nội dung, cửa hàng và đơn vị quản lý kênh (Creator Cloud Backup & Archiving)."
                : "StreamKeeper provides automated cloud livestream backup and archiving tools for creators, agencies, and broadcast operators."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "2. Trách nhiệm bản quyền" : "2. Content & Copyright Responsibility"}
            </h2>
            <p>
              {vi
                ? "Người dùng cam kết chỉ sao lưu các luồng phát sóng mà mình sở hữu hoặc có quyền hợp pháp để lưu trữ. Mọi bản ghi mặc định ở chế độ riêng tư theo từng tài khoản."
                : "You represent that you only archive broadcasts you own or have lawful authorization to back up. All recordings remain private to your account by default."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "3. Gói dịch vụ & Hạn mức" : "3. Plans & Quotas"}
            </h2>
            <p>
              {vi
                ? "Tài khoản Free hỗ trợ tối đa 2 kênh theo dõi; gói Pro mở rộng lên 10 kênh theo dõi và mở khoá tính năng Xuất/Tải MP4. Chúng tôi có quyền tạm dừng tài khoản nếu phát hiện hành vi lạm dụng hệ thống."
                : "Free accounts include up to 2 monitored channels; Pro plans expand limits to 10 channels and unlock MP4 export. Accounts engaging in abuse may be suspended."}
            </p>
          </section>

          <section className="space-y-2 text-sm leading-relaxed text-muted-foreground">
            <h2 className="text-base font-semibold text-foreground">
              {vi ? "4. Yêu cầu gỡ bỏ DMCA" : "4. DMCA Takedown"}
            </h2>
            <p>
              {vi
                ? "Nếu bạn là chủ sở hữu bản quyền và muốn yêu cầu gỡ bỏ nội dung, vui lòng liên hệ "
                : "If you are a rights holder requesting content removal, please contact "}
              <a
                href="mailto:nguyendaihoangphuc24@gmail.com"
                className="font-mono text-primary hover:underline"
              >
                nguyendaihoangphuc24@gmail.com
              </a>{" "}
              {vi ? "để được xử lý trong vòng 24 giờ." : "for processing within 24 hours."}
            </p>
          </section>
        </article>
      </div>
    </div>
  );
}

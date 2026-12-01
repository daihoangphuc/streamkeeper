import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  CreditCard,
  FileCheck,
  Gauge,
  Scale,
  Server,
  ShieldAlert,
  UserCheck,
} from "lucide-react";
import { useMemo } from "react";

import {
  LegalDocumentPage,
  type LegalHighlight,
  type LegalSection,
} from "@/components/legal/legal-document-page";
import { useLang } from "@/lib/i18n";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms of Service — StreamKeeper" },
      {
        name: "description",
        content: "Terms of service and fair use guidelines for StreamKeeper.",
      },
      { property: "og:title", content: "Terms of Service — StreamKeeper" },
      {
        property: "og:description",
        content: "Terms of service and fair use guidelines for StreamKeeper.",
      },
    ],
  }),
  component: TermsOfService,
});

function TermsOfService() {
  const lang = useLang();
  const vi = lang === "vi";

  const highlights: readonly LegalHighlight[] = useMemo(
    () => [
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
    ],
    [vi],
  );

  const sections: readonly LegalSection[] = useMemo(
    () =>
      vi
        ? [
            {
              id: "scope",
              icon: Server,
              shortTitle: "Phạm vi dịch vụ",
              title: "Chấp nhận điều khoản & Phạm vi dịch vụ",
              paragraphs: [
                "Khi tạo tài khoản, đăng nhập hoặc sử dụng bất kỳ tính năng nào trên StreamKeeper (streamkeeper.phucndh.tech), bạn xác nhận đã đọc, hiểu và đồng ý tuân thủ các Điều khoản Dịch vụ dưới đây.",
                "StreamKeeper cung cấp nền tảng tự động theo dõi trạng thái trực tuyến, ghi hình, phát lại trực tuyến (HLS) và xuất video (MP4) đối với các buổi phát sóng công khai nhằm phục vụ sao lưu cá nhân, biên tập nội dung cho Creator và lưu trữ kỹ thuật.",
              ],
            },
            {
              id: "account-security",
              icon: FileCheck,
              shortTitle: "Tài khoản & Bảo mật",
              title: "Tài khoản, Đăng nhập & Trách nhiệm bảo mật",
              paragraphs: [
                "Bạn chịu trách nhiệm quản lý hoạt động phát sinh từ tài khoản của mình:",
              ],
              bullets: [
                "Không chia sẻ trái phép API key (nếu được cấp), liên kết phát lại riêng tư hoặc phiên đăng nhập cho bên thứ ba.",
                "Không tự động tạo hàng loạt tài khoản để lách giới hạn kênh của gói Free hoặc chiếm dụng tài nguyên ghi hình dùng chung.",
                "Thông báo ngay cho quản trị viên nếu phát hiện tài khoản của bạn có dấu hiệu bị truy cập trái phép.",
              ],
            },
            {
              id: "user-responsibility",
              icon: Scale,
              shortTitle: "Bản quyền & DMCA",
              title: "Bản quyền nội dung & Quy trình gỡ bỏ (DMCA)",
              paragraphs: [
                "Bạn hoàn toàn chịu trách nhiệm pháp lý đối với danh sách kênh bạn thêm vào hệ thống và mục đích sử dụng các bản ghi thu được. StreamKeeper đóng vai trò công cụ kỹ thuật tự động theo cấu hình của người dùng.",
                "Nghiêm cấm sử dụng StreamKeeper để sao chép, phân phối hoặc thương mại hóa trái phép nội dung vi phạm bản quyền, nội dung vi phạm pháp luật hoặc xâm phạm quyền riêng tư của cá nhân/tổ chức khác.",
                "Khi nhận được yêu cầu gỡ bỏ bản quyền (DMCA) hợp lệ, quản trị viên có quyền vô hiệu hóa theo dõi kênh hoặc xóa bản ghi liên quan ngay lập tức.",
              ],
            },
            {
              id: "plans-billing",
              icon: CreditCard,
              shortTitle: "Gói dịch vụ & Thanh toán",
              title: "Gói dịch vụ, Hạn mức & Thanh toán",
              paragraphs: [
                "Quyền lợi và chu kỳ thanh toán được công bố công khai trên trang Bảng giá:",
              ],
              bullets: [
                "Gói Free (0đ): tối đa 2 kênh theo dõi tự động, xem lại HLS trực tuyến, không bao gồm xuất/tải MP4.",
                "Gói Pro: tối đa 10 kênh theo dõi, mở khóa xuất & tải MP4 không giới hạn, ưu tiên chất lượng gốc 1080p60.",
                "Gói Unlimited: không giới hạn số lượng kênh theo dõi và bao gồm toàn bộ quyền lợi của gói Pro.",
                "Đơn hàng & hiệu lực thanh toán: mỗi yêu cầu nâng cấp tạo ra mã đơn SKxxxxxxxx có hiệu lực trong 10 phút. Gói được kích hoạt tự động khi cổng thanh toán xác nhận giao dịch thành công hoặc được quản trị viên duyệt thủ công.",
                "Hết hạn & gia hạn sớm: khi gói trả phí hết hạn, tài khoản tự động trở về hạn mức gói Free mà không xóa danh sách kênh hoặc bản ghi hiện có. Nếu gia hạn cùng gói trước khi hết hạn, số ngày mới được cộng dồn trực tiếp vào hạn sử dụng còn lại.",
              ],
            },
            {
              id: "fair-use",
              icon: Gauge,
              shortTitle: "Sử dụng công bằng",
              title: "Chính sách sử dụng công bằng & Bảo vệ hạ tầng",
              paragraphs: [
                "Để bảo đảm chất lượng ghi hình ổn định cho toàn bộ cộng đồng người dùng trên cụm máy chủ phân tán, StreamKeeper áp dụng các cơ chế bảo vệ tài nguyên sau:",
              ],
              bullets: [
                "Giới hạn tần suất gọi API (rate limiting) và giới hạn tối đa 5 đơn thanh toán đang chờ cùng lúc cho mỗi tài khoản.",
                "Nghiêm cấm mọi hành vi tấn công từ chối dịch vụ (DDoS), dò quét lỗ hổng, khai thác lỗi xuất file hoặc gửi webhook thanh toán giả mạo.",
                "Hệ thống có thể áp dụng hàng đợi xử lý công bằng cho tác vụ xuất MP4 trong giờ cao điểm.",
              ],
            },
            {
              id: "availability",
              icon: AlertTriangle,
              shortTitle: "Tính sẵn sàng & Miễn trừ",
              title: "Tính sẵn sàng & Giới hạn trách nhiệm",
              paragraphs: [
                "Dịch vụ được cung cấp theo nguyên trạng (“as-is”). Chúng tôi luôn tối ưu hệ thống Edge Worker và cơ chế thử lại tự động để giảm thiểu mất dữ liệu, nhưng không cam kết tuyệt đối 100% không gián đoạn khi nền tảng phát sóng nguồn thay đổi giao thức kỹ thuật, chặn IP hoặc gặp sự cố bất khả kháng.",
                "Trong phạm vi tối đa pháp luật cho phép, StreamKeeper không chịu trách nhiệm đối với các thiệt hại gián tiếp phát sinh từ việc lỡ một phần buổi phát sóng hoặc hết hạn lưu trữ theo chính sách.",
              ],
            },
            {
              id: "enforcement",
              icon: ShieldAlert,
              shortTitle: "Tạm ngưng & Sửa đổi",
              title: "Tạm ngưng tài khoản & Sửa đổi điều khoản",
              paragraphs: [
                "Quản trị viên có quyền tạm khóa, thu hồi quyền ghi hình hoặc chấm dứt tài khoản vi phạm nghiêm trọng các điều khoản sử dụng, cố tình gian lận thanh toán hoặc gây nguy hại cho sự ổn định của hệ thống.",
                "Điều khoản Dịch vụ có thể được sửa đổi và cập nhật bất kỳ lúc nào để phù hợp với quy mô vận hành mới. Việc bạn tiếp tục sử dụng StreamKeeper sau khi bản cập nhật có hiệu lực đồng nghĩa với việc bạn chấp thuận phiên bản điều khoản mới nhất.",
              ],
            },
          ]
        : [
            {
              id: "scope",
              icon: Server,
              shortTitle: "Scope & Acceptance",
              title: "Acceptance of Terms & Service Scope",
              paragraphs: [
                "By creating an account, signing in, or using any feature of StreamKeeper (streamkeeper.phucndh.tech), you agree to be bound by these Terms of Service.",
                "StreamKeeper provides automated broadcast monitoring, recording, HLS streaming playback, and MP4 export tools for publicly accessible livestreams to support personal backups and creator archival workflows.",
              ],
            },
            {
              id: "account-security",
              icon: FileCheck,
              shortTitle: "Account Security",
              title: "Account & Security Responsibilities",
              paragraphs: ["You are responsible for all activity occurring under your account:"],
              bullets: [
                "Do not share issued API keys, private media links, or active sessions with unauthorized third parties.",
                "Do not automate mass account creation to bypass Free-tier channel limits or abuse shared recording workers.",
                "Notify an administrator immediately if you suspect unauthorized access to your account.",
              ],
            },
            {
              id: "user-responsibility",
              icon: Scale,
              shortTitle: "Copyright & DMCA",
              title: "Content Responsibility & Copyright (DMCA)",
              paragraphs: [
                "You remain solely responsible for the channels you configure and how archived recordings are used. StreamKeeper acts strictly as an automated technical archiving tool directed by user configuration.",
                "You must not use the service to copy, redistribute, or monetize content in violation of copyright laws, platform rules, or applicable regulations.",
                "Upon receiving a valid DMCA takedown notice, administrators may disable channel monitoring and remove affected recordings without prior notice.",
              ],
            },
            {
              id: "plans-billing",
              icon: CreditCard,
              shortTitle: "Plans & Billing",
              title: "Plans, Quotas & Billing",
              paragraphs: [
                "Subscription limits and pricing are published transparently on our Pricing page:",
              ],
              bullets: [
                "Free (0đ): up to 2 monitored channels with online HLS playback; MP4 export excluded.",
                "Pro: up to 10 monitored channels, unlimited MP4 remux downloads, and prioritized 1080p60 Source capture.",
                "Unlimited: unlimited monitored channels plus all Pro features and priority technical support.",
                "Checkout sessions: each upgrade generates a unique SKxxxxxxxx order code valid for 10 minutes. Entitlements activate automatically upon webhook verification or manual administrator confirmation.",
                "Expiration & early renewal: expired paid accounts revert to Free limits without deleting existing channels or recordings. Renewing the same tier prior to expiration extends the remaining active duration.",
              ],
            },
            {
              id: "fair-use",
              icon: Gauge,
              shortTitle: "Fair Use & Limits",
              title: "Fair Use & Infrastructure Protection",
              paragraphs: [
                "To preserve stable capture capacity across our distributed Edge Workers, StreamKeeper enforces fair-use controls:",
              ],
              bullets: [
                "Per-client API rate limiting and a cap of 5 concurrent unexpired pending orders per user.",
                "Prohibition against denial-of-service attacks, vulnerability scanning, export abuse, or forged payment webhooks.",
                "MP4 export jobs may queue sequentially during peak load periods.",
              ],
            },
            {
              id: "availability",
              icon: AlertTriangle,
              shortTitle: "Availability & Disclaimer",
              title: "Service Availability & Disclaimer",
              paragraphs: [
                'The service is provided on an "as-is" basis. While we operate redundant Edge Workers and automated retries to maximize capture reliability, uninterrupted recording cannot be guaranteed if upstream streaming platforms alter protocols or experience outages.',
                "To the maximum extent permitted by law, StreamKeeper is not liable for indirect damages resulting from missed broadcast segments or scheduled retention cleanup.",
              ],
            },
            {
              id: "enforcement",
              icon: ShieldAlert,
              shortTitle: "Enforcement & Updates",
              title: "Enforcement & Updates to These Terms",
              paragraphs: [
                "Administrators reserve the right to suspend, rate-limit, or terminate accounts that materially breach these terms, forge billing transactions, or threaten platform stability.",
                "These Terms of Service may be revised periodically to reflect new capabilities or operational rules. Continued use of StreamKeeper constitutes acceptance of the latest published version.",
              ],
            },
          ],
    [vi],
  );

  return (
    <LegalDocumentPage
      docId="terms"
      eyebrow={vi ? "Quy định sử dụng công bằng" : "Service terms and fair use"}
      title={vi ? "Điều khoản Dịch vụ" : "Terms of Service"}
      lead={
        vi
          ? "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và quyền lợi theo từng gói sử dụng tại StreamKeeper."
          : "Clear terms covering service scope, copyright responsibility, and plan entitlements on StreamKeeper."
      }
      version="v2.1 (2026)"
      highlights={highlights}
      sections={sections}
      relatedTitle={vi ? "Quan tâm đến quyền riêng tư hoặc nâng cấp gói?" : "Privacy and plans"}
      relatedDesc={
        vi
          ? "Xem cách StreamKeeper bảo vệ phiên đăng nhập và so sánh các gói Free, Pro, Unlimited."
          : "Learn how StreamKeeper protects your session and compare Free, Pro, and Unlimited plans."
      }
    />
  );
}

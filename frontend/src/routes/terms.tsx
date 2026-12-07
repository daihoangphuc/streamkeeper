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
import { useBillingVisibility } from "@/lib/use-billing-visibility";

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
  const { billingVisible } = useBillingVisibility();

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
        title: billingVisible
          ? vi
            ? "Gói dịch vụ minh bạch"
            : "Clear plan limits"
          : vi
            ? "Hạn mức sử dụng minh bạch"
            : "Clear usage limits",
        desc: billingVisible
          ? vi
            ? "Hạn mức kênh, thời hạn dùng thử 7 ngày và quyền xuất MP4 áp dụng rõ ràng theo từng gói."
            : "Channel quotas, 7-day free trial duration, and MP4 export access clearly follow each plan tier."
          : vi
            ? "Hạn mức 2 kênh và thời hạn trải nghiệm miễn phí 7 ngày giúp hệ thống ghi hình luôn ổn định cho mọi người dùng."
            : "A 2-channel quota and 7-day free trial window keep automated recording reliable for all users.",
      },
      {
        icon: Scale,
        title: vi ? "Tôn trọng bản quyền" : "Respect for copyright",
        desc: vi
          ? "Người dùng chịu trách nhiệm đảm bảo quyền hợp pháp với nội dung mình lưu trữ."
          : "Users remain responsible for legal rights over archived streams.",
      },
    ],
    [vi, billingVisible],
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
                "Khi tạo tài khoản, đăng nhập hoặc sử dụng bất kỳ tính năng nào trên StreamKeeper, bạn xác nhận đã đọc, hiểu và đồng ý tuân thủ các Điều khoản Dịch vụ dưới đây.",
                "StreamKeeper cung cấp nền tảng tự động theo dõi trạng thái trực tuyến, ghi hình, xem lại trực tuyến và xuất tệp MP4 đối với các buổi phát sóng công khai nhằm phục vụ sao lưu cá nhân, biên tập nội dung cho Creator và lưu trữ cá nhân.",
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
                "Không chia sẻ trái phép liên kết phát video riêng tư hoặc phiên đăng nhập cho bên thứ ba.",
                "Không tự động tạo hàng loạt tài khoản để lách giới hạn dùng thử 7 ngày hoặc chiếm dụng tài nguyên ghi hình dùng chung.",
                "Thông báo ngay cho quản trị viên nếu phát hiện tài khoản của bạn có dấu hiệu bị truy cập trái phép.",
              ],
            },
            {
              id: "user-responsibility",
              icon: Scale,
              shortTitle: "Bản quyền & DMCA",
              title: "Bản quyền nội dung & Quy trình gỡ bỏ (DMCA)",
              paragraphs: [
                "Bạn hoàn toàn chịu trách nhiệm pháp lý đối với danh sách kênh bạn thêm vào hệ thống và mục đích sử dụng các bản ghi thu được. StreamKeeper đóng vai trò công cụ kỹ thuật tự động theo tuỳ chọn của người dùng.",
                "Nghiêm cấm sử dụng StreamKeeper để sao chép, phân phối hoặc thương mại hóa trái phép nội dung vi phạm bản quyền, nội dung vi phạm pháp luật hoặc xâm phạm quyền riêng tư của cá nhân/tổ chức khác.",
                "Khi nhận được yêu cầu gỡ bỏ bản quyền (DMCA) hợp lệ, quản trị viên có quyền vô hiệu hóa theo dõi kênh hoặc xóa bản ghi liên quan ngay lập tức.",
              ],
            },
            {
              id: "plans-billing",
              icon: CreditCard,
              shortTitle: billingVisible ? "Gói dịch vụ & Thanh toán" : "Hạn mức & Trải nghiệm",
              title: billingVisible
                ? "Gói dịch vụ, Hạn mức & Thanh toán"
                : "Hạn mức sử dụng & Thời gian trải nghiệm",
              paragraphs: [
                billingVisible
                  ? "Quyền lợi và chu kỳ thanh toán được công bố công khai trên trang Bảng giá:"
                  : "Để đảm bảo băng thông và chất lượng ghi hình ổn định trên hạ tầng dùng chung, mỗi tài khoản áp dụng hạn mức sử dụng minh bạch sau:",
              ],
              bullets: billingVisible
                ? [
                    "Gói Dùng thử 7 ngày ($0 / 7 ngày): tối đa 2 kênh theo dõi tự động trong 7 ngày đầu, xem lại trực tuyến trên trình duyệt, không bao gồm xuất/tải MP4.",
                    "Gói Pro ($5.99/tháng): tối đa 10 kênh theo dõi, mở khóa xuất & tải MP4 không giới hạn, ưu tiên chất lượng gốc 1080p60.",
                    "Gói Studio ($14.99/tháng): tối đa 35 kênh theo dõi (đảm bảo ổn định hệ thống) cùng toàn bộ quyền lợi của gói Pro và hỗ trợ ưu tiên.",
                    "Thanh toán toàn cầu: giao dịch USD được xử lý an toàn qua Polar.sh (Merchant of Record). Gói được kích hoạt tự động ngay sau khi Polar xác nhận thanh toán.",
                    "Hết hạn & gia hạn: khi gói dùng thử 7 ngày hoặc gói trả phí hết hạn/bị huỷ, các kênh theo dõi tự động sẽ tạm dừng để tiết kiệm tài nguyên nhưng toàn bộ bản ghi hiện có vẫn được giữ nguyên để xem lại trong thời hạn lưu trữ.",
                  ]
                : [
                    "Trải nghiệm miễn phí 7 ngày: mỗi tài khoản mới có thể theo dõi tự động tối đa 2 kênh, xem lại trực tuyến trên trình duyệt và xuất/tải tệp MP4 trong 7 ngày đầu.",
                    "Hết hạn trải nghiệm: sau 7 ngày, các kênh theo dõi tự động và tính năng xuất MP4 mới sẽ tạm dừng để tối ưu tài nguyên máy chủ, nhưng toàn bộ bản ghi hiện có vẫn giữ nguyên để bạn xem lại trực tuyến trong thời hạn lưu trữ.",
                    "Cập nhật chính sách: khi hệ thống mở thêm các gói hạn mức cao hơn trong tương lai, thông tin chi tiết sẽ được thông báo rõ ràng trước khi áp dụng.",
                  ],
            },
            {
              id: "fair-use",
              icon: Gauge,
              shortTitle: "Sử dụng công bằng",
              title: "Chính sách sử dụng công bằng & Bảo vệ hệ thống",
              paragraphs: [
                "Để bảo đảm chất lượng ghi hình ổn định cho toàn bộ người dùng, StreamKeeper áp dụng các cơ chế bảo vệ tài nguyên hợp lý:",
              ],
              bullets: [
                "Giới hạn tần suất truy cập hợp lý và tối đa 5 đơn thanh toán đang chờ cùng lúc cho mỗi tài khoản.",
                "Nghiêm cấm mọi hành vi tấn công hệ thống, dò quét lỗ hổng, khai thác lỗi xuất file hoặc giả mạo giao dịch thanh toán.",
                "Hệ thống có thể áp dụng hàng đợi xử lý công bằng cho tác vụ xuất MP4 vào giờ cao điểm.",
              ],
            },
            {
              id: "availability",
              icon: AlertTriangle,
              shortTitle: "Tính sẵn sàng & Miễn trừ",
              title: "Tính sẵn sàng & Giới hạn trách nhiệm",
              paragraphs: [
                "Dịch vụ được cung cấp theo nguyên trạng (“as-is”). Chúng tôi luôn tối ưu hệ thống máy chủ ghi hình và cơ chế thử lại tự động để giảm thiểu mất dữ liệu, nhưng không cam kết tuyệt đối 100% không gián đoạn khi nền tảng phát sóng nguồn thay đổi kỹ thuật hoặc gặp sự cố bất khả kháng.",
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
                "By creating an account, signing in, or using any feature of StreamKeeper, you agree to be bound by these Terms of Service.",
                "StreamKeeper provides automated broadcast monitoring, recording, online streaming playback, and MP4 download tools for publicly accessible livestreams to support personal backups and creator archival workflows.",
              ],
            },
            {
              id: "account-security",
              icon: FileCheck,
              shortTitle: "Account Security",
              title: "Account & Security Responsibilities",
              paragraphs: ["You are responsible for all activity occurring under your account:"],
              bullets: [
                "Do not share private video playback links or active sessions with unauthorized third parties.",
                "Do not automate mass account creation to bypass 7-day free trial limits or abuse shared recording capacity.",
                "Notify an administrator immediately if you suspect unauthorized access to your account.",
              ],
            },
            {
              id: "user-responsibility",
              icon: Scale,
              shortTitle: "Copyright & DMCA",
              title: "Content Responsibility & Copyright (DMCA)",
              paragraphs: [
                "You remain solely responsible for the channels you follow and how archived recordings are used. StreamKeeper acts strictly as an automated archiving tool directed by user selection.",
                "You must not use the service to copy, redistribute, or monetize content in violation of copyright laws, platform rules, or applicable regulations.",
                "Upon receiving a valid DMCA takedown notice, administrators may disable channel monitoring and remove affected recordings without prior notice.",
              ],
            },
            {
              id: "plans-billing",
              icon: CreditCard,
              shortTitle: billingVisible ? "Plans & Billing" : "Quotas & Access",
              title: billingVisible ? "Plans, Quotas & Billing" : "Usage Quotas & Trial Period",
              paragraphs: [
                billingVisible
                  ? "Subscription limits and pricing are published transparently on our Pricing page:"
                  : "To keep automated livestream recording stable on shared infrastructure, each account follows clear usage limits:",
              ],
              bullets: billingVisible
                ? [
                    "7-Day Free Trial ($0 / 7 days): up to 2 monitored channels during your first 7 days with online browser playback; MP4 download excluded.",
                    "Pro ($5.99/mo): up to 10 monitored channels, unlimited MP4 downloads, and prioritized 1080p60 original-quality recording.",
                    "Studio ($14.99/mo): up to 35 monitored channels (stability cap) plus all Pro features, priority export queue, and priority support.",
                    "Global checkout: USD payments and tax invoices are processed securely by Polar.sh (Merchant of Record). Plan entitlements activate automatically upon verified payment confirmation.",
                    "Expiration & renewal: when a 7-day trial or paid plan expires or is revoked, automated channel recording pauses automatically while existing recordings remain viewable online within the retention window. Renew or upgrade anytime to resume.",
                  ]
                : [
                    "7-Day Free Access: new accounts can monitor up to 2 channels automatically, watch recordings online in the browser, and export MP4 files during the initial 7-day window.",
                    "After 7 days: automated channel monitoring and new MP4 exports pause automatically to conserve server capacity, while existing recordings remain viewable online within the retention window.",
                    "Future updates: any additional tiers or expanded quotas introduced later will be communicated clearly before taking effect.",
                  ],
            },
            {
              id: "fair-use",
              icon: Gauge,
              shortTitle: "Fair Use & Limits",
              title: "Fair Use & Service Protection",
              paragraphs: [
                "To keep recording reliable across all users, StreamKeeper enforces fair-use safeguards:",
              ],
              bullets: [
                "Reasonable request limits and a cap of 5 concurrent unexpired pending orders per user.",
                "Prohibition against denial-of-service attacks, vulnerability scanning, export abuse, or forged payment confirmations.",
                "MP4 export tasks may queue fairly during peak load periods.",
              ],
            },
            {
              id: "availability",
              icon: AlertTriangle,
              shortTitle: "Availability & Disclaimer",
              title: "Service Availability & Disclaimer",
              paragraphs: [
                'The service is provided on an "as-is" basis. While we operate redundant recording servers and automated retries to maximize reliability, uninterrupted recording cannot be guaranteed if upstream streaming platforms change protocols or experience outages.',
                "To the maximum extent permitted by law, StreamKeeper is not liable for indirect damages resulting from missed broadcast segments or scheduled retention cleanup.",
              ],
            },
            {
              id: "enforcement",
              icon: ShieldAlert,
              shortTitle: "Enforcement & Updates",
              title: "Enforcement & Updates to These Terms",
              paragraphs: [
                "Administrators reserve the right to suspend, restrict, or terminate accounts that materially breach these terms, forge billing transactions, or threaten platform stability.",
                "These Terms of Service may be revised periodically to reflect new capabilities or operational rules. Continued use of StreamKeeper constitutes acceptance of the latest published version.",
              ],
            },
          ],
    [vi, billingVisible],
  );

  return (
    <LegalDocumentPage
      docId="terms"
      title={vi ? "Điều khoản Dịch vụ" : "Terms of Service"}
      lead={
        billingVisible
          ? vi
            ? "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và quyền lợi theo từng gói sử dụng tại StreamKeeper."
            : "Clear terms covering service scope, copyright responsibility, and plan entitlements on StreamKeeper."
          : vi
            ? "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và hạn mức sử dụng tại StreamKeeper."
            : "Clear terms covering service scope, copyright responsibility, and fair usage limits on StreamKeeper."
      }
      highlights={highlights}
      sections={sections}
      relatedTitle={
        billingVisible
          ? vi
            ? "Quan tâm đến quyền riêng tư hoặc nâng cấp gói?"
            : "Privacy and plans"
          : vi
            ? "Quan tâm đến quyền riêng tư dữ liệu?"
            : "Learn about your privacy"
      }
      relatedDesc={
        billingVisible
          ? vi
            ? "Xem cách StreamKeeper bảo vệ phiên đăng nhập và so sánh gói Dùng thử 7 ngày, Pro và Studio."
            : "Learn how StreamKeeper protects your session and compare our 7-Day Free Trial, Pro, and Studio plans."
          : vi
            ? "Xem cách StreamKeeper bảo vệ phiên đăng nhập và tách biệt dữ liệu theo từng tài khoản."
            : "Learn how StreamKeeper protects your login session and keeps every account's data isolated."
      }
    />
  );
}

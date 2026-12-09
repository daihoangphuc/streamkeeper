import { createFileRoute } from "@tanstack/react-router";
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
import { useMemo } from "react";

import {
  LegalDocumentPage,
  type LegalHighlight,
  type LegalSection,
} from "@/components/legal/legal-document-page";
import { useLang } from "@/lib/i18n";
import { useBillingVisibility } from "@/lib/use-billing-visibility";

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

function PrivacyPolicy() {
  const lang = useLang();
  const vi = lang === "vi";
  const { billingVisible } = useBillingVisibility();

  const highlights: readonly LegalHighlight[] = useMemo(
    () => [
      {
        icon: Lock,
        title: vi ? "Bảo mật phiên đăng nhập" : "Secure sessions",
        desc: vi
          ? "Phiên đăng nhập Google được mã hoá an toàn, không lưu mật khẩu hay thông tin nhạy cảm trên trình duyệt."
          : "Google sessions are securely encrypted without storing passwords or sensitive tokens in your browser.",
      },
      {
        icon: Database,
        title: vi ? "Dữ liệu riêng tư theo tài khoản" : "Private per-account data",
        desc: vi
          ? "Danh sách kênh và bản ghi được tách biệt hoàn toàn giữa các tài khoản."
          : "Monitored channels and recordings are strictly separated per account.",
      },
      {
        icon: EyeOff,
        title: vi ? "Không bán dữ liệu cá nhân" : "No data selling",
        desc: vi
          ? "Chỉ sử dụng email, tên và ảnh đại diện cơ bản để tạo và quản lý tài khoản của bạn."
          : "Only basic identity details (email, name, avatar) are used to run your account.",
      },
    ],
    [vi],
  );

  const sections: readonly LegalSection[] = useMemo(
    () =>
      vi
        ? [
            {
              id: "data-collected",
              icon: KeyRound,
              shortTitle: "Phạm vi & Dữ liệu thu thập",
              title: "Phạm vi áp dụng & Thông tin chúng tôi thu thập",
              paragraphs: [
                "Chính sách Bảo mật này áp dụng cho toàn bộ người dùng truy cập và sử dụng nền tảng StreamKeeper. Chúng tôi chỉ thu thập lượng thông tin tối thiểu cần thiết để vận hành dịch vụ ổn định và an toàn:",
              ],
              bullets: [
                "Thông tin tài khoản Google: địa chỉ email, tên hiển thị và ảnh đại diện để khởi tạo và định danh tài khoản của bạn.",
                "Dữ liệu hoạt động của bạn: danh sách kênh livestream theo dõi, tuỳ chọn ghi hình, lịch sử phiên ghi và danh sách bản ghi thuộc tài khoản.",
                ...(billingVisible
                  ? [
                      "Thông tin đơn hàng nâng cấp gói: mã đơn hàng thanh toán, gói dịch vụ, chu kỳ và mã tham chiếu giao dịch nếu bạn chủ động nâng cấp. StreamKeeper không thu thập hay lưu trữ số thẻ ngân hàng, mã CVV hoặc mật khẩu ngân hàng của bạn.",
                    ]
                  : []),
                "Thông tin kỹ thuật cơ bản: địa chỉ IP, loại trình duyệt và nhật ký truy cập phục vụ chống spam và hỗ trợ xử lý sự cố.",
              ],
            },
            {
              id: "data-usage",
              icon: FileCheck,
              shortTitle: "Mục đích sử dụng",
              title: "Mục đích sử dụng dữ liệu",
              paragraphs: [
                "Dữ liệu thu thập được sử dụng đúng cho các mục đích vận hành dịch vụ sau:",
              ],
              bullets: [
                billingVisible
                  ? "Xác thực danh tính, duy trì phiên đăng nhập an toàn và áp dụng đúng quyền lợi theo gói dịch vụ (Free Trial, Pro, Studio)."
                  : "Xác thực danh tính, duy trì phiên đăng nhập an toàn và áp dụng đúng hạn mức sử dụng của tài khoản.",
                "Thực thi tác vụ tự động phát hiện trạng thái trực tuyến, ghi hình, lưu trữ, xem lại trực tuyến và xuất tệp MP4 cho các kênh bạn đã thêm.",
                ...(billingVisible
                  ? [
                      "Đối soát và kích hoạt tự động các giao dịch nâng cấp gói hợp lệ, ngăn chặn gian lận hoặc lặp lại giao dịch.",
                    ]
                  : []),
                "Bảo vệ hệ thống trước các hành vi spam, quá tải tài nguyên hoặc truy cập trái phép.",
              ],
            },
            {
              id: "session-isolation",
              icon: Lock,
              shortTitle: "Bảo mật phiên & Cách ly",
              title: "Bảo mật phiên đăng nhập & Quyền riêng tư dữ liệu",
              paragraphs: [
                "Khi bạn đăng nhập qua Google, phiên làm việc được bảo vệ bằng cơ chế mã hoá cookie an toàn phía máy chủ.",
                "Trình duyệt không lưu mật khẩu hay thông tin xác thực nhạy cảm trong bộ nhớ cục bộ, giúp giảm thiểu tối đa nguy cơ rò rỉ tài khoản.",
                "Mọi kênh theo dõi và bản ghi đều gắn chặt theo từng tài khoản riêng biệt. Các liên kết phát lại video đều có thời hạn bảo vệ để tránh chia sẻ trái phép ra ngoài.",
                "Quản trị viên hệ thống chỉ truy cập dữ liệu kênh hoặc bản ghi ở chế độ chỉ đọc khi cần hỗ trợ xử lý sự cố kỹ thuật hoặc thực thi yêu cầu gỡ bỏ bản quyền (DMCA), và mọi lượt truy cập đều được ghi nhận nhật ký kiểm soát.",
              ],
            },
            {
              id: "third-parties",
              icon: Share2,
              shortTitle: "Hạ tầng bên thứ ba",
              title: "Chia sẻ dữ liệu với hạ tầng thiết yếu",
              paragraphs: [
                "StreamKeeper không bán, không cho thuê và không trao đổi dữ liệu cá nhân của bạn với bên thứ ba cho mục đích quảng cáo hay tiếp thị. Dữ liệu chỉ đi qua các nhà cung cấp hạ tầng thiết yếu để dịch vụ hoạt động:",
              ],
              bullets: [
                "Google Identity Services: xác thực đăng nhập bằng tài khoản Google khi bạn chọn đăng nhập.",
                "Hạ tầng bảo mật và phân phối nội dung toàn cầu: bảo vệ kết nối an toàn và tăng tốc độ tải video trên mọi thiết bị.",
                ...(billingVisible
                  ? [
                      "Đơn vị trung gian xác nhận thanh toán (khi bạn nâng cấp gói): chỉ tiếp nhận mã đơn hàng và số tiền giao dịch để xác nhận kích hoạt gói.",
                    ]
                  : []),
              ],
            },
            {
              id: "retention",
              icon: HardDrive,
              shortTitle: "Lưu giữ & Tự động dọn dẹp",
              title: "Lưu giữ bản ghi & Cơ chế tự động dọn dẹp",
              paragraphs: [
                "Các bản ghi livestream được lưu trữ trên hạ tầng đám mây phía máy chủ theo chính sách lưu giữ hiện hành của hệ thống. Để đảm bảo hiệu năng và dung lượng cho mọi người dùng, các bản ghi quá thời hạn lưu giữ hoặc các tệp tạm xuất MP4 đã hết hạn sẽ được dọn dẹp tự động.",
                "Khi bạn tự tay xóa một bản ghi hoặc ngừng theo dõi một kênh trong tài khoản, liên kết sở hữu của bạn được gỡ ngay lập tức; khi không còn tài khoản nào giữ liên kết tới bản ghi đó, hệ thống sẽ xóa vĩnh viễn tệp lưu trữ gốc.",
              ],
            },
            {
              id: "user-rights",
              icon: Trash2,
              shortTitle: "Quyền người dùng & DMCA",
              title: "Quyền của người dùng & Yêu cầu gỡ bỏ (DMCA)",
              paragraphs: [
                "Bạn luôn giữ quyền kiểm soát đối với dữ liệu của mình trên StreamKeeper:",
              ],
              bullets: [
                billingVisible
                  ? "Xem thông tin gói dịch vụ, hạn mức sử dụng và lịch sử đơn nâng cấp trực tiếp trên giao diện web."
                  : "Xem thông tin hạn mức kênh và trạng thái trải nghiệm trực tiếp trên giao diện web.",
                "Chủ động thêm, tạm dừng hoặc xóa bất kỳ kênh theo dõi và bản ghi nào gắn với tài khoản của bạn.",
                "Yêu cầu xóa hoàn toàn tài khoản và toàn bộ dữ liệu cá nhân liên quan bằng cách liên hệ trực tiếp với quản trị viên hệ thống.",
                "Gửi yêu cầu gỡ bỏ nội dung vi phạm bản quyền (DMCA) tới quản trị viên StreamKeeper kèm đường dẫn hoặc thông tin nhận diện cụ thể để được xem xét và xử lý kịp thời.",
              ],
            },
            {
              id: "policy-updates",
              icon: RefreshCw,
              shortTitle: "Cập nhật & Liên hệ",
              title: "Cập nhật chính sách & Liên hệ quản trị viên",
              paragraphs: [
                "Chính sách Bảo mật này có thể được cập nhật định kỳ khi StreamKeeper bổ sung tính năng mới hoặc nâng cấp hạ tầng dịch vụ. Phiên bản hiệu lực mới nhất luôn được công bố công khai ngay tại trang này.",
                "Nếu có câu hỏi về bảo mật dữ liệu, yêu cầu xóa tài khoản hoặc thông báo bản quyền, vui lòng liên hệ trực tiếp với quản trị viên vận hành StreamKeeper qua kênh hỗ trợ chính thức của dự án.",
              ],
            },
          ]
        : [
            {
              id: "data-collected",
              icon: KeyRound,
              shortTitle: "Scope & Data Collected",
              title: "Scope & Information We Collect",
              paragraphs: [
                "This Privacy Policy applies to all visitors and users accessing StreamKeeper. We collect only the minimum data strictly necessary to operate the platform securely:",
              ],
              bullets: [
                "Google account profile: email address, display name, and profile picture used to create and identify your account.",
                "Workspace activity: monitored livestream channels, recording preferences, capture history, and recordings linked to your account.",
                ...(billingVisible
                  ? [
                      "Billing order records: payment order code, selected plan tier, billing cycle, and transaction reference when you initiate an upgrade. StreamKeeper never collects or stores credit card numbers, CVVs, or banking passwords.",
                    ]
                  : []),
                "Basic technical logs: IP address, browser type, and access diagnostics for abuse prevention and troubleshooting.",
              ],
            },
            {
              id: "data-usage",
              icon: FileCheck,
              shortTitle: "How We Use Data",
              title: "How We Use Collected Information",
              paragraphs: [
                "Collected information is used strictly to deliver and protect the service:",
              ],
              bullets: [
                billingVisible
                  ? "Authenticate sessions securely and apply your subscription limits (Free Trial, Pro, Studio)."
                  : "Authenticate sessions securely and apply your account usage quotas.",
                "Monitor broadcast status, record live streams, provide online playback, and generate MP4 downloads for your configured channels.",
                ...(billingVisible
                  ? [
                      "Verify and activate valid plan upgrades accurately and prevent duplicate transactions.",
                    ]
                  : []),
                "Protect system infrastructure against automated spam and unauthorized access.",
              ],
            },
            {
              id: "session-isolation",
              icon: Lock,
              shortTitle: "Sessions & Isolation",
              title: "Session Security & Account Privacy",
              paragraphs: [
                "When you sign in with Google, your session is protected using encrypted server-managed secure cookies.",
                "No passwords or sensitive credentials are stored in browser local storage, minimizing account exposure.",
                "Monitored channels and saved recordings are strictly scoped to your account, and video playback links automatically expire to prevent unauthorized sharing.",
                "Platform administrators only inspect workspace channels or recordings in read-only mode when providing technical support or enforcing valid DMCA/compliance requests, with every access logged for audit accountability.",
              ],
            },
            {
              id: "third-parties",
              icon: Share2,
              shortTitle: "Third-Party Processors",
              title: "Essential Infrastructure Providers",
              paragraphs: [
                "StreamKeeper never sells, rents, or trades your personal information for advertising. Data flows only through essential infrastructure required to run the service:",
              ],
              bullets: [
                "Google Identity Services: authenticates your Google account when you choose to sign in.",
                "Global network security & content delivery: protects connections and speeds up video loading across devices.",
                ...(billingVisible
                  ? [
                      "Payment verification partners (when upgrading): receive only the order code and amount required to confirm upgrades.",
                    ]
                  : []),
              ],
            },
            {
              id: "retention",
              icon: HardDrive,
              shortTitle: "Retention & Cleanup",
              title: "Recording Retention & Automated Cleanup",
              paragraphs: [
                "Archived recordings are stored on managed cloud storage according to active platform retention policies. Expired temporary MP4 exports and recordings past retention windows are purged automatically.",
                "When you delete a recording or remove a channel in your account, your ownership link is removed immediately; underlying storage files are permanently deleted once no remaining account references them.",
              ],
            },
            {
              id: "user-rights",
              icon: Trash2,
              shortTitle: "Your Rights & DMCA",
              title: "Your Rights & Takedown Requests (DMCA)",
              paragraphs: ["You remain in control of your account data on StreamKeeper:"],
              bullets: [
                billingVisible
                  ? "Inspect your active plan entitlements, channel quota usage, and recent upgrade orders directly in the web app."
                  : "Inspect your active trial status and channel quota usage directly in the web app.",
                "Add, pause, or delete monitored channels and recordings linked to your account at any time.",
                "Request permanent deletion of your account and associated records by contacting the StreamKeeper administrator.",
                "Submit copyright takedown (DMCA) notices with specific channel or recording links for prompt review and removal.",
              ],
            },
            {
              id: "policy-updates",
              icon: RefreshCw,
              shortTitle: "Updates & Contact",
              title: "Policy Updates & Administrator Contact",
              paragraphs: [
                "This Privacy Policy may be updated periodically as new features or service improvements are introduced. The current effective version is always published here.",
                "For privacy inquiries, full account deletion requests, or copyright takedown notices, please reach out directly to the StreamKeeper platform administrator.",
              ],
            },
          ],
    [vi, billingVisible],
  );

  return (
    <LegalDocumentPage
      docId="privacy"
      title={vi ? "Chính sách Bảo mật" : "Privacy Policy"}
      lead={
        vi
          ? "StreamKeeper chỉ thu thập thông tin tối thiểu cần thiết, bảo mật chặt chẽ phiên đăng nhập và tách biệt dữ liệu giữa các tài khoản."
          : "StreamKeeper collects only essential account information, secures your login sessions, and keeps every user's data private."
      }
      highlights={highlights}
      sections={sections}
      relatedTitle={
        billingVisible
          ? vi
            ? "Xem thêm Điều khoản Dịch vụ và Bảng giá"
            : "Explore Terms and Pricing"
          : vi
            ? "Xem thêm Điều khoản Dịch vụ"
            : "Explore Terms of Service"
      }
      relatedDesc={
        billingVisible
          ? vi
            ? "Tìm hiểu quy định sử dụng công bằng, bản quyền nội dung và các gói dịch vụ hiện có."
            : "Review fair-use guidelines, content ownership rules, and available subscription tiers."
          : vi
            ? "Tìm hiểu quy định sử dụng công bằng, hạn mức trải nghiệm và bản quyền nội dung."
            : "Review fair-use guidelines, trial quotas, and content ownership rules."
      }
    />
  );
}

import type { LandingCopy } from "./types";

const viLanding: LandingCopy = {
  workspaceAdmin: "Vào bảng điều khiển",
  workspaceUser: "Quản lý kênh theo dõi",
  heroEyebrow: "Ghi hình livestream tự động",
  heroTitle: "Tự động ghi hình mọi buổi livestream, không bỏ lỡ khung hình nào.",
  heroDescription:
    "Theo dõi kênh TikTok Live 24/7, tự động ghi hình chất lượng gốc khi lên sóng, xem lại ngay trên trình duyệt và tải về MP4 khi cần — không cần tự cài đặt máy chủ.",
  ctaStartTrial: "Dùng thử 7 ngày miễn phí",
  ctaViewPricing: "Xem bảng giá",
  ctaSignIn: "Đăng nhập",
  stat1Desc: "Chất lượng gốc sắc nét",
  stat2Title: "Xem & Tải MP4",
  stat2Desc: "Xem trực tuyến hoặc tải về máy",
  stat3Desc: "Tự động phát hiện lên sóng",
  flowAria: "Quy trình ghi hình tự động",
  flowTitle: "Quy trình ghi hình tự động",
  flowStatus: "Hoạt động 24/7",
  flowMetricFreeTrial: "7 ngày",
  pipelineStages: [
    {
      title: "Phát hiện lên sóng",
      subtitle: "Tự động theo dõi trạng thái kênh",
      badge: "Tự động",
      metric: "24/7",
    },
    {
      title: "Tự động ghi hình",
      subtitle: "Bắt đầu ghi ngay khi kênh phát sóng",
      badge: "Ghi hình",
      metric: "1080p60",
    },
    {
      title: "Xem lại trực tuyến",
      subtitle: "Phát mượt mà trên điện thoại và máy tính",
      badge: "Xem ngay",
      metric: "Mọi thiết bị",
    },
    {
      title: "Tải video MP4",
      subtitle: "Xuất tệp sắc nét, giữ nguyên chất lượng",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "Cách hoạt động",
  howSubtitle: "Thiết lập một lần, toàn bộ quá trình theo dõi và lưu trữ chạy hoàn toàn tự động.",
  steps: [
    {
      title: "Thêm kênh theo dõi",
      desc: "Nhập @username hoặc tìm nhanh trong mục Khám phá để hệ thống đưa kênh vào danh sách theo dõi.",
    },
    {
      title: "Tự động phát hiện và ghi hình",
      desc: "Hệ thống theo dõi tín hiệu 24/7 và bắt đầu ghi hình chất lượng gốc ngay khi kênh lên sóng.",
    },
    {
      title: "Xem lại trực tuyến và tải MP4",
      desc: "Xem lại mượt mà ngay trên trình duyệt mọi lúc mọi nơi, hoặc tải file MP4 về máy chỉ với một chạm ở gói Pro.",
    },
  ],
  step3DescNoBilling:
    "Xem lại mượt mà ngay trên trình duyệt mọi lúc mọi nơi, hoặc tải file MP4 về máy chỉ với một chạm.",
  capabilitiesTitle: "Sẵn sàng lưu trữ mọi buổi phát sóng",
  capabilitiesSubtitle:
    "Từ lúc kênh lên sóng tới khi xem lại hay tải MP4, mọi bước đều mượt mà và ổn định.",
  capabilities: [
    {
      title: "Ghi hình chất lượng gốc 1080p60",
      desc: "Giữ nguyên độ phân giải và âm thanh sắc nét nhất từ buổi phát sóng gốc, không làm giảm chất lượng.",
    },
    {
      title: "Lưu trữ đám mây tự động",
      desc: "Mọi bản ghi được lưu trữ an toàn và sắp xếp gọn gàng theo từng kênh — không cần tự thuê máy chủ hay cài đặt phức tạp.",
    },
    {
      title: "Riêng tư & an toàn theo tài khoản",
      desc: "Danh sách kênh và kho video tách biệt hoàn toàn theo từng tài khoản, đăng nhập nhanh và bảo mật qua Google.",
    },
    {
      title: "Mượt mà trên máy tính và điện thoại",
      desc: "Giao diện và trình phát video thích ứng linh hoạt với mọi màn hình, hỗ trợ đầy đủ chế độ sáng và tối.",
    },
  ],
  pricingTitle: "Lựa chọn gói phù hợp nhu cầu",
  pricingSubtitle:
    "Dùng thử miễn phí 7 ngày với 2 kênh tự động, nâng cấp Pro hoặc Studio bất cứ lúc nào để ghi tiếp và tải MP4.",
  pricingCompare: "So sánh chi tiết bảng giá",
  choosePlan: "Chọn gói {plan}",
  planPreviews: [
    {
      id: "free",
      name: "Free Trial",
      period: "/ 7 ngày",
      summary: "Dùng thử 7 ngày · 2 kênh",
      bullets: [
        "Ghi hình 24/7 chất lượng gốc trong 7 ngày",
        "Xem lại trực tuyến trên mọi thiết bị, không cần thẻ",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ tháng",
      summary: "10 kênh + Xuất MP4 không giới hạn",
      bullets: ["Tải video MP4 không giới hạn", "Ưu tiên ghi hình chất lượng gốc 1080p60"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ tháng",
      summary: "35 kênh + Hàng đợi MP4 ưu tiên",
      bullets: ["Dành cho Agency và Team biên tập", "Toàn bộ quyền lợi gói Pro + hỗ trợ ưu tiên"],
    },
  ],
  freeCtaEyebrow: "Trải nghiệm miễn phí 7 ngày · Không cần thẻ",
  freeCtaTitle: "Bắt đầu ghi hình livestream tự động ngay hôm nay",
  freeCtaDesc:
    "Đăng nhập nhanh bằng Google để theo dõi miễn phí 2 kênh tự động 24/7 trong 7 ngày, xem lại mượt mà trên trình duyệt và tải video MP4 chất lượng gốc.",
};

export default viLanding;

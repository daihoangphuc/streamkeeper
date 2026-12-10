import type { TermsLegalCopy } from "../types";

const viTerms: TermsLegalCopy = {
  title: "Điều khoản Dịch vụ",
  leadBilling:
    "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và quyền lợi theo từng gói sử dụng tại StreamKeeper.",
  leadNoBilling:
    "Các nguyên tắc rõ ràng về phạm vi dịch vụ, trách nhiệm bản quyền và hạn mức sử dụng tại StreamKeeper.",
  highlights: {
    personal: {
      title: "Lưu trữ cá nhân & Creator",
      desc: "Công cụ tự động sao lưu các buổi phát sóng công khai phục vụ quản lý nội dung.",
    },
    limitsBilling: {
      title: "Gói dịch vụ minh bạch",
      desc: "Hạn mức kênh, thời hạn dùng thử 7 ngày và quyền xuất MP4 áp dụng rõ ràng theo từng gói.",
    },
    limitsNoBilling: {
      title: "Hạn mức sử dụng minh bạch",
      desc: "Hạn mức 2 kênh và thời hạn trải nghiệm miễn phí 7 ngày giúp hệ thống ghi hình luôn ổn định cho mọi người dùng.",
    },
    copyright: {
      title: "Tôn trọng bản quyền",
      desc: "Người dùng chịu trách nhiệm đảm bảo quyền hợp pháp với nội dung mình lưu trữ.",
    },
  },
  sections: {
    scope: {
      shortTitle: "Phạm vi dịch vụ",
      title: "Chấp nhận điều khoản & Phạm vi dịch vụ",
      paragraphs: [
        "Khi tạo tài khoản, đăng nhập hoặc sử dụng bất kỳ tính năng nào trên StreamKeeper, bạn xác nhận đã đọc, hiểu và đồng ý tuân thủ các Điều khoản Dịch vụ dưới đây.",
        "StreamKeeper cung cấp nền tảng tự động theo dõi trạng thái trực tuyến, ghi hình, xem lại trực tuyến và xuất tệp MP4 đối với các buổi phát sóng công khai nhằm phục vụ sao lưu cá nhân, biên tập nội dung cho Creator và lưu trữ cá nhân.",
      ],
    },
    accountSecurity: {
      shortTitle: "Tài khoản & Bảo mật",
      title: "Tài khoản, Đăng nhập & Trách nhiệm bảo mật",
      intro: "Bạn chịu trách nhiệm quản lý hoạt động phát sinh từ tài khoản của mình:",
      bullets: [
        "Không chia sẻ trái phép liên kết phát video riêng tư hoặc phiên đăng nhập cho bên thứ ba.",
        "Không tự động tạo hàng loạt tài khoản để lách giới hạn dùng thử 7 ngày hoặc chiếm dụng tài nguyên ghi hình dùng chung.",
        "Thông báo ngay cho quản trị viên nếu phát hiện tài khoản của bạn có dấu hiệu bị truy cập trái phép.",
      ],
    },
    userResponsibility: {
      shortTitle: "Bản quyền & DMCA",
      title: "Bản quyền nội dung & Quy trình gỡ bỏ (DMCA)",
      paragraphs: [
        "Bạn hoàn toàn chịu trách nhiệm pháp lý đối với danh sách kênh bạn thêm vào hệ thống và mục đích sử dụng các bản ghi thu được. StreamKeeper đóng vai trò công cụ kỹ thuật tự động theo tuỳ chọn của người dùng.",
        "Nghiêm cấm sử dụng StreamKeeper để sao chép, phân phối hoặc thương mại hóa trái phép nội dung vi phạm bản quyền, nội dung vi phạm pháp luật hoặc xâm phạm quyền riêng tư của cá nhân/tổ chức khác.",
        "Khi nhận được yêu cầu gỡ bỏ bản quyền (DMCA) hợp lệ, quản trị viên có quyền vô hiệu hóa theo dõi kênh hoặc xóa bản ghi liên quan ngay lập tức.",
      ],
    },
    plansBilling: {
      shortTitleBilling: "Gói dịch vụ & Thanh toán",
      shortTitleNoBilling: "Hạn mức & Trải nghiệm",
      titleBilling: "Gói dịch vụ, Hạn mức & Thanh toán",
      titleNoBilling: "Hạn mức sử dụng & Thời gian trải nghiệm",
      introBilling: "Quyền lợi và chu kỳ thanh toán được công bố công khai trên trang Bảng giá:",
      introNoBilling:
        "Để đảm bảo băng thông và chất lượng ghi hình ổn định trên hạ tầng dùng chung, mỗi tài khoản áp dụng hạn mức sử dụng minh bạch sau:",
      bulletsBilling: [
        "Gói Dùng thử 7 ngày ($0 / 7 ngày): tối đa 2 kênh theo dõi tự động trong 7 ngày đầu, xem lại trực tuyến trên trình duyệt, không bao gồm xuất/tải MP4.",
        "Gói Pro ($5.99/tháng): tối đa 10 kênh theo dõi, mở khóa xuất & tải MP4 không giới hạn, ưu tiên chất lượng gốc 1080p60.",
        "Gói Studio ($14.99/tháng): tối đa 35 kênh theo dõi (đảm bảo ổn định hệ thống) cùng toàn bộ quyền lợi của gói Pro và hỗ trợ ưu tiên.",
        "Thanh toán toàn cầu: giao dịch USD được xử lý an toàn qua Polar.sh (Merchant of Record). Gói được kích hoạt tự động ngay sau khi Polar xác nhận thanh toán.",
        "Hết hạn & gia hạn: khi gói dùng thử 7 ngày hoặc gói trả phí hết hạn/bị huỷ, các kênh theo dõi tự động sẽ tạm dừng để tiết kiệm tài nguyên nhưng toàn bộ bản ghi hiện có vẫn được giữ nguyên để xem lại trong thời hạn lưu trữ.",
      ],
      bulletsNoBilling: [
        "Trải nghiệm miễn phí 7 ngày: mỗi tài khoản mới có thể theo dõi tự động tối đa 2 kênh, xem lại trực tuyến trên trình duyệt và xuất/tải tệp MP4 trong 7 ngày đầu.",
        "Hết hạn trải nghiệm: sau 7 ngày, các kênh theo dõi tự động và tính năng xuất MP4 mới sẽ tạm dừng để tối ưu tài nguyên máy chủ, nhưng toàn bộ bản ghi hiện có vẫn giữ nguyên để bạn xem lại trực tuyến trong thời hạn lưu trữ.",
        "Cập nhật chính sách: khi hệ thống mở thêm các gói hạn mức cao hơn trong tương lai, thông tin chi tiết sẽ được thông báo rõ ràng trước khi áp dụng.",
      ],
    },
    fairUse: {
      shortTitle: "Sử dụng công bằng",
      title: "Chính sách sử dụng công bằng & Bảo vệ hệ thống",
      intro:
        "Để bảo đảm chất lượng ghi hình ổn định cho toàn bộ người dùng, StreamKeeper áp dụng các cơ chế bảo vệ tài nguyên hợp lý:",
      bullets: [
        "Giới hạn tần suất truy cập hợp lý và tối đa 5 đơn thanh toán đang chờ cùng lúc cho mỗi tài khoản.",
        "Nghiêm cấm mọi hành vi tấn công hệ thống, dò quét lỗ hổng, khai thác lỗi xuất file hoặc giả mạo giao dịch thanh toán.",
        "Hệ thống có thể áp dụng hàng đợi xử lý công bằng cho tác vụ xuất MP4 vào giờ cao điểm.",
      ],
      bulletsNoBilling: [
        "Giới hạn tần suất truy cập hợp lý để bảo đảm hệ thống ghi hình luôn ổn định cho mọi người dùng.",
        "Nghiêm cấm mọi hành vi tấn công hệ thống, dò quét lỗ hổng hoặc lạm dụng tính năng xuất tệp tự động.",
        "Hệ thống có thể áp dụng hàng đợi xử lý công bằng cho tác vụ xuất MP4 vào giờ cao điểm.",
      ],
    },
    availability: {
      shortTitle: "Tính sẵn sàng & Miễn trừ",
      title: "Tính sẵn sàng & Giới hạn trách nhiệm",
      paragraphs: [
        "Dịch vụ được cung cấp theo nguyên trạng (“as-is”). Chúng tôi luôn tối ưu hệ thống máy chủ ghi hình và cơ chế thử lại tự động để giảm thiểu mất dữ liệu, nhưng không cam kết tuyệt đối 100% không gián đoạn khi nền tảng phát sóng nguồn thay đổi kỹ thuật hoặc gặp sự cố bất khả kháng.",
        "Trong phạm vi tối đa pháp luật cho phép, StreamKeeper không chịu trách nhiệm đối với các thiệt hại gián tiếp phát sinh từ việc lỡ một phần buổi phát sóng hoặc hết hạn lưu trữ theo chính sách.",
      ],
    },
    enforcement: {
      shortTitle: "Tạm ngưng & Sửa đổi",
      title: "Tạm ngưng tài khoản & Sửa đổi điều khoản",
      paragraphs: [
        "Quản trị viên có quyền tạm khóa, thu hồi quyền ghi hình hoặc chấm dứt tài khoản vi phạm nghiêm trọng các điều khoản sử dụng, cố tình gian lận thanh toán hoặc gây nguy hại cho sự ổn định của hệ thống.",
        "Điều khoản Dịch vụ có thể được sửa đổi và cập nhật bất kỳ lúc nào để phù hợp với quy mô vận hành mới. Việc bạn tiếp tục sử dụng StreamKeeper sau khi bản cập nhật có hiệu lực đồng nghĩa với việc bạn chấp thuận phiên bản điều khoản mới nhất.",
      ],
      paragraphsNoBilling: [
        "Quản trị viên có quyền tạm khóa, thu hồi quyền ghi hình hoặc chấm dứt tài khoản vi phạm nghiêm trọng các điều khoản sử dụng, lạm dụng tài nguyên ghi hình dùng chung hoặc gây nguy hại cho sự ổn định của hệ thống.",
        "Điều khoản Dịch vụ có thể được sửa đổi và cập nhật định kỳ để phù hợp với quy mô vận hành mới. Khi có thay đổi quan trọng về xử lý dữ liệu cá nhân, hệ thống sẽ yêu cầu bạn xác nhận đồng ý lại một cách rõ ràng.",
      ],
    },
  },
  relatedTitleBilling: "Quan tâm đến quyền riêng tư hoặc nâng cấp gói?",
  relatedTitleNoBilling: "Quan tâm đến quyền riêng tư dữ liệu?",
  relatedDescBilling:
    "Xem cách StreamKeeper bảo vệ phiên đăng nhập và so sánh gói Dùng thử 7 ngày, Pro và Studio.",
  relatedDescNoBilling:
    "Xem cách StreamKeeper bảo vệ phiên đăng nhập và tách biệt dữ liệu theo từng tài khoản.",
};

export default viTerms;

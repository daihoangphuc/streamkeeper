import type { PrivacyLegalCopy } from "../types";

const viPrivacy: PrivacyLegalCopy = {
  title: "Chính sách Bảo mật",
  lead: "StreamKeeper chỉ thu thập thông tin tối thiểu cần thiết, bảo mật chặt chẽ phiên đăng nhập và tách biệt dữ liệu giữa các tài khoản.",
  highlights: [
    {
      title: "Bảo mật phiên đăng nhập",
      desc: "Phiên đăng nhập Google được mã hoá an toàn, không lưu mật khẩu hay thông tin nhạy cảm trên trình duyệt.",
    },
    {
      title: "Dữ liệu riêng tư theo tài khoản",
      desc: "Danh sách kênh và bản ghi được tách biệt hoàn toàn giữa các tài khoản.",
    },
    {
      title: "Không bán dữ liệu cá nhân",
      desc: "Chỉ sử dụng email, tên và ảnh đại diện cơ bản để tạo và quản lý tài khoản của bạn.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Phạm vi & Dữ liệu thu thập",
      title: "Phạm vi áp dụng & Thông tin chúng tôi thu thập",
      intro:
        "Chính sách Bảo mật này áp dụng cho toàn bộ người dùng truy cập và sử dụng nền tảng StreamKeeper. Chúng tôi chỉ thu thập dữ liệu cá nhân cơ bản ở mức tối thiểu cần thiết để vận hành dịch vụ an toàn (không thu thập dữ liệu cá nhân nhạy cảm hay hồ sơ theo dõi hành vi quảng cáo):",
      bulletGoogle:
        "Thông tin tài khoản Google: địa chỉ email, tên hiển thị và ảnh đại diện để khởi tạo và định danh tài khoản của bạn.",
      bulletActivity:
        "Dữ liệu hoạt động của bạn: danh sách kênh livestream theo dõi, tuỳ chọn ghi hình, lịch sử phiên ghi và danh sách bản ghi thuộc tài khoản.",
      bulletBilling:
        "Thông tin đơn hàng nâng cấp gói: mã đơn hàng thanh toán, gói dịch vụ, chu kỳ và mã tham chiếu giao dịch nếu bạn chủ động nâng cấp. StreamKeeper không thu thập hay lưu trữ số thẻ ngân hàng, mã CVV hoặc mật khẩu ngân hàng của bạn.",
      bulletTech:
        "Thông tin kỹ thuật cơ bản: địa chỉ IP, loại trình duyệt và nhật ký truy cập phục vụ chống spam và hỗ trợ xử lý sự cố.",
    },
    dataUsage: {
      shortTitle: "Mục đích sử dụng",
      title: "Mục đích sử dụng dữ liệu",
      intro: "Dữ liệu thu thập được sử dụng đúng cho các mục đích vận hành dịch vụ sau:",
      bulletAuthBilling:
        "Xác thực danh tính, duy trì phiên đăng nhập an toàn và áp dụng đúng quyền lợi theo gói dịch vụ (Free Trial, Pro, Studio).",
      bulletAuthNoBilling:
        "Xác thực danh tính, duy trì phiên đăng nhập an toàn và áp dụng đúng hạn mức sử dụng của tài khoản.",
      bulletCore:
        "Thực thi tác vụ tự động phát hiện trạng thái trực tuyến, ghi hình, lưu trữ, xem lại trực tuyến và xuất tệp MP4 cho các kênh bạn đã thêm.",
      bulletBillingVerify:
        "Đối soát và kích hoạt tự động các giao dịch nâng cấp gói hợp lệ, ngăn chặn gian lận hoặc lặp lại giao dịch.",
      bulletProtect:
        "Bảo vệ hệ thống trước các hành vi spam, quá tải tài nguyên hoặc truy cập trái phép.",
    },
    sessionIsolation: {
      shortTitle: "Bảo mật phiên & Cách ly",
      title: "Bảo mật phiên đăng nhập & Quyền riêng tư dữ liệu",
      paragraphs: [
        "Khi bạn đăng nhập qua Google, phiên làm việc được bảo vệ bằng cơ chế mã hoá cookie an toàn phía máy chủ.",
        "Trình duyệt không lưu mật khẩu hay thông tin xác thực nhạy cảm trong bộ nhớ cục bộ, giúp giảm thiểu tối đa nguy cơ rò rỉ tài khoản.",
        "Mọi kênh theo dõi và bản ghi đều gắn chặt theo từng tài khoản riêng biệt. Các liên kết phát lại video đều có thời hạn bảo vệ để tránh chia sẻ trái phép ra ngoài.",
        "Quản trị viên hệ thống chỉ truy cập dữ liệu kênh hoặc bản ghi ở chế độ chỉ đọc khi cần hỗ trợ xử lý sự cố kỹ thuật hoặc thực thi yêu cầu gỡ bỏ bản quyền (DMCA), và mọi lượt truy cập đều được ghi nhận nhật ký kiểm soát.",
      ],
    },
    thirdParties: {
      shortTitle: "Hạ tầng bên thứ ba",
      title: "Chia sẻ dữ liệu với hạ tầng thiết yếu",
      intro:
        "StreamKeeper không bán, không cho thuê và không trao đổi dữ liệu cá nhân của bạn với bên thứ ba cho mục đích quảng cáo hay tiếp thị. Dữ liệu chỉ đi qua các nhà cung cấp hạ tầng thiết yếu để dịch vụ hoạt động:",
      bulletGoogle:
        "Google Identity Services: xác thực đăng nhập bằng tài khoản Google khi bạn chọn đăng nhập.",
      bulletNetwork:
        "Hạ tầng bảo mật mạng và điện toán đám mây toàn cầu: bảo vệ kết nối, tăng tốc phát video đa khu vực và có thể xử lý hoặc lưu trữ dữ liệu trên máy chủ đám mây quốc tế với mã hóa TLS/AES-256-GCM.",
      bulletPayment:
        "Đơn vị trung gian xác nhận thanh toán (khi bạn nâng cấp gói): chỉ tiếp nhận mã đơn hàng và số tiền giao dịch để xác nhận kích hoạt gói.",
    },
    retention: {
      shortTitle: "Lưu giữ & Tự động dọn dẹp",
      title: "Lưu giữ bản ghi & Cơ chế tự động dọn dẹp",
      paragraphs: [
        "Các bản ghi livestream được lưu trữ theo chính sách lưu giữ hiện hành (mặc định 7 ngày). Các bản ghi quá hạn lưu trữ, tệp tạm xuất MP4 hết hạn và các tài khoản dùng thử miễn phí hết hạn không còn hoạt động (sau 30 ngày kể từ khi hết hạn) sẽ được hệ thống tự động dọn dẹp.",
        "Khi bạn tự xóa bản ghi, gỡ kênh hoặc xóa tài khoản tại Tài khoản → Quyền riêng tư & Dữ liệu, dữ liệu cá nhân và liên kết sở hữu của bạn được xóa ngay lập tức; tệp lưu trữ gốc sẽ bị xóa vĩnh viễn khi không còn tài khoản nào tham chiếu.",
      ],
    },
    userRights: {
      shortTitle: "Quyền người dùng & DMCA",
      title: "Quyền của người dùng & Yêu cầu gỡ bỏ (DMCA)",
      intro: "Bạn luôn giữ quyền kiểm soát đối với dữ liệu của mình trên StreamKeeper:",
      bulletInspectBilling:
        "Xem thông tin gói dịch vụ, hạn mức sử dụng và lịch sử đơn nâng cấp trực tiếp trên giao diện web.",
      bulletInspectNoBilling:
        "Xem thông tin hạn mức kênh và trạng thái trải nghiệm trực tiếp trên giao diện web.",
      bulletManage:
        "Chủ động thêm, tạm dừng hoặc xóa bất kỳ kênh theo dõi và bản ghi nào gắn với tài khoản của bạn.",
      bulletDelete:
        "Chủ động tải bản sao JSON dữ liệu cá nhân, chỉnh sửa tên hiển thị, hoặc rút lại sự đồng ý và xóa vĩnh viễn tài khoản ngay lập tức tại mục Tài khoản → Quyền riêng tư & Dữ liệu. Các yêu cầu gửi quản trị viên được phản hồi trong vòng 2 ngày làm việc.",
      bulletDmca:
        "Gửi yêu cầu gỡ bỏ nội dung vi phạm bản quyền (DMCA) tới quản trị viên StreamKeeper kèm đường dẫn hoặc thông tin nhận diện cụ thể để được xem xét và xử lý kịp thời.",
    },
    policyUpdates: {
      shortTitle: "Cập nhật & Liên hệ",
      title: "Cập nhật chính sách & Liên hệ quản trị viên",
      paragraphs: [
        "Chính sách Bảo mật này có thể được cập nhật định kỳ khi StreamKeeper bổ sung tính năng mới hoặc nâng cấp hạ tầng dịch vụ. Phiên bản hiệu lực mới nhất luôn được công bố công khai ngay tại trang này.",
        "Nếu có câu hỏi về bảo mật dữ liệu, yêu cầu xóa tài khoản hoặc thông báo bản quyền, vui lòng liên hệ trực tiếp với quản trị viên vận hành StreamKeeper qua kênh hỗ trợ chính thức của dự án.",
      ],
    },
  },
  relatedTitleBilling: "Xem thêm Điều khoản Dịch vụ và Bảng giá",
  relatedTitleNoBilling: "Xem thêm Điều khoản Dịch vụ",
  relatedDescBilling:
    "Tìm hiểu quy định sử dụng công bằng, bản quyền nội dung và các gói dịch vụ hiện có.",
  relatedDescNoBilling:
    "Tìm hiểu quy định sử dụng công bằng, hạn mức trải nghiệm và bản quyền nội dung.",
};

export default viPrivacy;

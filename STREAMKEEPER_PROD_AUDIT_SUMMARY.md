# STREAMKEEPER — BÁO CÁO AUDIT SẴN SÀNG PRODUCTION (MULTI-USER)
**Người thực hiện**: Senior Site Reliability Engineer & Staff Software Architect  
**Mục tiêu**: Đánh giá toàn diện kiến trúc Backend & Frontend trên hạ tầng VPS 1GB RAM  
**Câu hỏi kiểm định**: *"Hệ thống hiện tại đã đủ tiêu chuẩn production cho NHIỀU người dùng cùng lúc hay chưa?"*

---

## 1. KẾT LUẬN CUỐI CÙNG

> ### ⛔ KẾT LUẬN: CHƯA SẴN SÀNG CHO MULTI-USER PRODUCTION
> Hệ thống hiện tại được thiết kế theo mô hình **Single-Tenant / Multi-Operator** (nhiều người cùng quản trị một hệ thống chung), **HOÀN TOÀN CHƯA CÔ LẬP DỮ LIỆU (Multi-tenant Isolation)**. Nếu mở cho nhiều người dùng độc lập sử dụng ngay lúc này, sẽ xảy ra tình trạng **rò rỉ dữ liệu, can thiệp chéo, xoá nhầm video của nhau**, và **nghẽn hệ thống (DoS nội bộ)**.

---

## 2. BẢNG TỔNG HỢP 6 NHÓM TIÊU CHÍ

| Nhóm Tiêu Chí | Trạng Thái Đánh Giá | Tóm Tắt Tình Trạng Kỹ Thuật |
| :--- | :---: | :--- |
| **A. Concurrency & Resource Contention (Backend)** | ⚠️ **CẦN SỬA TRƯỚC KHI PROD** | SQLite WAL mode tốt cho ít người, nhưng Single-Writer Lock sẽ tắc nghẽn khi nhiều user cùng ghi. Thiếu quota per-user khiến 1 user có thể chiếm sạch 5 slot ghi của cả hệ thống. |
| **B. Authentication & Multi-tenant Isolation** | 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)** | **Lỗ hổng kiến trúc cốt lõi**: Target và Recording không có khóa ngoại `user_id`. Hai user cùng theo dõi 1 kênh sẽ dùng chung bản ghi; User A xóa recording sẽ làm mất video của User B; video bị upload nhầm sang kênh Telegram của user khác. Không có rate limiting. |
| **C. Data Integrity & Storage** | 🟢 **ĐẠT** | Pipeline HLS + Telegram upload thiết kế xuất sắc: streaming upload cắt đỉnh dung lượng scratch, idempotent retry tự phục hồi khi 429 Flood Wait, chia nhỏ file >18MB, backup SQLite định kỳ 6h. |
| **D. Observability & Failure Recovery** | 🟢 **ĐẠT** | Structured logging chi tiết, healthcheck script 10 bước bao quát, auto-restart supervisor cho 9 vòng lặp nền, cơ chế cứu footage mồ côi (`recover_orphans`) sau crash rất an toàn. |
| **E. Frontend Readiness for Multi-user** | 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)** | **Lộ lọt dữ liệu phiên cũ**: Khi đăng xuất hoặc đổi tài khoản, frontend KHÔNG clear TanStack Query cache (`gcTime=10 phút`), user sau sẽ nhìn thấy toàn bộ target/recording của user trước. Broadcaster SSE tạo gánh nặng query DB quá lớn nếu nhiều tab mở cùng lúc. |
| **F. Deployment & Rollback Safety** | ⚠️ **CẦN SỬA TRƯỚC KHI PROD** | CI/CD GHCR + SSH triển khai mượt mà, secret được bảo vệ tốt (`chmod 600`). Tuy nhiên quá trình deploy có gián đoạn ngắn (downtime vài giây tới 1 phút) làm đứt phiên live, rollback chưa hỗ trợ tự động downgrade migration DB. |

---

## 3. TOP 4 BLOCKER (RỦI RO NGHIÊM TRỌNG) BẮT BUỘC PHẢI FIX

### 🔴 Blocker 1: Xóa chéo và phá hoại dữ liệu giữa các người dùng (Cross-Tenant Data Destruction)
- **Rủi ro thực tế**: Khi Người dùng A và Người dùng B cùng theo dõi một idol TikTok (ví dụ: `@baoboipham18`), hệ thống chỉ tạo 1 bản ghi duy nhất. Khi Người dùng A bấm xóa video đó trên giao diện của mình, hệ thống lập tức ra lệnh xóa file gốc trên Telegram. Kết quả là **Người dùng B bị mất hoàn toàn video đó** mà không hề hay biết. Tương tự, nếu Người dùng A bấm "Tạm dừng theo dõi", phiên ghi hình của Người dùng B cũng **bị dừng ngay lập tức**.

### 🔴 Blocker 2: Video bị upload nhầm vào kênh Telegram của người khác
- **Rủi ro thực tế**: Hệ thống cho phép mỗi người dùng cài đặt một kênh Telegram riêng để chứa video. Tuy nhiên, khi một streamer được nhiều người cùng theo dõi phát sóng, thuật toán lưu trữ chỉ bốc ngẫu nhiên thông tin kênh của người dùng đầu tiên tìm thấy trong cơ sở dữ liệu (`.first()`). Toàn bộ video của buổi live sẽ được gửi thẳng vào Telegram của người đó, trong khi người dùng còn lại **hoàn toàn không nhận được video nào** về kênh của mình.

### 🔴 Blocker 3: Lộ dữ liệu cá nhân giữa các phiên đăng nhập trên trình duyệt (Cache Leakage)
- **Rủi ro thực tế**: Khi Người dùng A đăng xuất khỏi máy tính và Người dùng B đăng nhập vào bằng API key của họ, ứng dụng Frontend không hề dọn dẹp bộ nhớ đệm (TanStack Query Cache có thời gian sống 10 phút). Người dùng B sẽ **nhìn thấy ngay lập tức danh sách kênh theo dõi, lịch sử bản ghi và nhật ký hoạt động của Người dùng A** trên màn hình dashboard.

### 🔴 Blocker 4: Một người dùng có thể chiếm dụng toàn bộ máy chủ (No Quota / DoS nội bộ)
- **Rủi ro thực tế**: Máy chủ VPS 1GB RAM chỉ chịu được tối đa 5 phiên ghi đồng thời. Do hoàn toàn không có hạn mức theo từng tài khoản (quota per-user), một người dùng chỉ cần thêm 10-20 streamer là có thể **chiếm trọn 100% tài nguyên ghi hình và đĩa cứng**, khiến tất cả người dùng khác trên hệ thống bị tê liệt hoàn toàn, không thể ghi thêm bất kỳ video nào.

---

## 4. KẾ HOẠCH HÀNH ĐỘNG VÀ CHI PHÍ THỰC HIỆN

| Hạng mục cần xử lý | Mức độ ưu tiên | Ước tính công sức (Giờ) | Mục tiêu đạt được |
| :--- | :---: | :---: | :--- |
| **1. Tách biệt quyền sở hữu Target & Recording (Multi-tenant DB)** | P0 (Bắt buộc) | 16 - 24 giờ | Thêm `user_id` vào `RecordingSession`/`RecordingFile`, tách trạng thái theo dõi theo `UserTarget`. |
| **2. Định tuyến upload Telegram đa kênh (Per-user Storage Dispatch)** | P0 (Bắt buộc) | 8 - 12 giờ | Khi nhiều user cùng xem 1 stream, bản ghi được upload độc lập hoặc chia sẻ an toàn không bị xóa chéo. |
| **3. Sửa lỗi lộ Cache trên Frontend (TanStack Query Purge)** | P0 (Bắt buộc) | 2 - 4 giờ | Gọi `queryClient.clear()` khi logout/login và gắn `userId` vào Query Key. |
| **4. Bổ sung Quota per-user & Rate Limiting** | P1 (Cần thiết) | 6 - 8 giờ | Giới hạn mỗi user tối đa 2-3 stream ghi cùng lúc, tránh độc chiếm VPS. |
| **5. Tối ưu hóa SSE Broadcaster & SQLite Concurrency** | P1 (Cần thiết) | 6 - 8 giờ | Giảm tần suất query DB của SSE, chuyển sang pub/sub in-memory nhẹ. |
| **TỔNG CỘNG** | | **38 - 56 giờ công** | **Sẵn sàng đưa vào khai thác thương mại đa người dùng.** |

---
*Chi tiết kỹ thuật, bằng chứng số dòng code cụ thể và giải pháp kiến trúc được trình bày đầy đủ tại:*  
👉 `STREAMKEEPER_PROD_AUDIT_DETAIL.md`

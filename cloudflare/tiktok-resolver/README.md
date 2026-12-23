# StreamKeeper TikTok Edge Resolver (Cloudflare Workers Free)

Cloudflare Worker nhẹ (chạy trong hạn mức **Free 100.000 request/ngày, \$0/tháng**) đóng vai trò **"tai mắt" ở rìa mạng** cho StreamKeeper Master VPS và toàn bộ Edge Worker Nodes (`/nodes`):

- **Check live & cross-verify `room_id` tại Cloudflare Edge:** Trả về `room_checked: true` giúp VPS Master **không cần gọi lại `webcast.tiktok.com` từ IP VPS** khi kênh đang offline.
- **Trả đầy đủ `stream_urls` đa chất lượng (FLV + HLS):** Khi kênh lên live, Master & Edge Node lấy luôn danh sách luồng tốt nhất mà không đốt IP VPS.
- **Edge Cache thông minh:** Cache 15s khi đang live / 30s khi offline (bỏ qua cache khi cần với `&nocache=1`).
- **Tự động chia sẻ cho Edge Nodes:** Master tự đẩy `TIKTOK_WORKER_RESOLVER_URL` xuống mọi Edge Node trong `/api/v1/nodes/register` và `/heartbeat`.
- **Bảo vệ chống dùng chùa quota (tuỳ chọn):** Hỗ trợ header `X-Resolver-Key` với so sánh hằng thời gian (`SHA-256 + timingSafeEqual`).
- **Hỗ trợ đa Worker (Round-Robin + Failover):** Đặt nhiều URL cách nhau bởi dấu phẩy trong `TIKTOK_WORKER_RESOLVER_URL`.

---

## 1. Deploy / Nâng cấp Worker `tiktok-resolver` hiện có

### Cách A: Deploy bằng Wrangler CLI
```bash
cd cloudflare/tiktok-resolver
npx wrangler login
npx wrangler deploy
```

### Cách B: Dán trực tiếp trên Cloudflare Dashboard
1. Mở **Cloudflare Dashboard → Workers & Pages → `tiktok-resolver` → Edit code**.
2. Copy nội dung `src/index.ts` (hoặc biên dịch sang JS) và bấm **Deploy**.

Kiểm tra sau khi deploy:
```bash
curl "https://tiktok-resolver.<subdomain>.workers.dev/health"
curl "https://tiktok-resolver.<subdomain>.workers.dev/?username=tiktok"
```

---

## 2. Khóa Worker bằng `RESOLVER_API_KEY` (Khuyên dùng)

Tránh người lạ tìm thấy URL `*.workers.dev` và đốt hết 100.000 request/ngày miễn phí:

1. Tạo một chuỗi ngẫu nhiên (ví dụ `python -c "import secrets; print(secrets.token_urlsafe(32))"`).
2. Cài secret lên Cloudflare Worker:
   ```bash
   cd cloudflare/tiktok-resolver
   npx wrangler secret put RESOLVER_API_KEY
   ```
3. Thêm biến tương ứng vào `docker/.env` (hoặc GitHub Secret `ENV_DOCKER`) trên VPS Master:
   ```dotenv
   TIKTOK_WORKER_RESOLVER_URL=https://tiktok-resolver.<subdomain>.workers.dev
   TIKTOK_WORKER_RESOLVER_KEY=<chuỗi-vừa-tạo>
   ```
   *(Nếu chưa đặt `RESOLVER_API_KEY` trên Worker thì Worker vẫn hoạt động tương thích ngược 100% với cấu hình cũ.)*

### Cookie cho Worker (quan trọng nếu log trả `success: true` nhưng `room_id: null`, `room_checked: false`)

Worker chạy trên IP Cloudflare Edge, không dùng chung cookie với VPS. Cần đặt **cùng full cookie header** lên Worker:

```bash
cd cloudflare/tiktok-resolver
npx wrangler secret list                      # chỉ xem tên secret, không lộ giá trị
npx wrangler secret put TIKTOK_COOKIE_SESSION # dán full cookie header: ttwid=...; sessionid=...; ...
npx wrangler deploy
```

Kiểm tra phản hồi có `diagnostics` để biết bước nào lỗi (`api_live`, `html_room_found`, `room_info`). Nếu `api_live: false` và `room_info: false`, TikTok đang chặn IP edge/thiếu cookie — hãy làm mới cookie và kiểm tra secret trên Worker. Worker cũng hỗ trợ `&nocache=1` để bỏ qua edge cache (backend tự gửi khi gọi `resolve_via_worker(use_cache=False)`).

---

## 3. Chạy xoay vòng nhiều Worker (tăng quota / chống chặn vùng)

Chỉ cần điền nhiều URL cách nhau bởi dấu phẩy trong `docker/.env`:
```dotenv
TIKTOK_WORKER_RESOLVER_URL=https://tiktok-resolver-1.a.workers.dev,https://tiktok-resolver-2.b.workers.dev
```
`TikTokClient` và `EdgeWorkerNode` sẽ tự xoay vòng (round-robin) và tự chuyển dự phòng nếu một Worker gặp lỗi hoặc bị TikTok giới hạn.

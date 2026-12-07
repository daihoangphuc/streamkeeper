# Hướng Dẫn Kích Hoạt 6 Nâng Cấp Cloudflare Free Tier — StreamKeeper

Toàn bộ mã nguồn cho 6 dịch vụ miễn phí của Cloudflare đã được tích hợp sẵn theo cơ chế **fail-safe / opt-in** (deploy lên production không ảnh hưởng hệ thống hiện tại kể cả khi bạn chưa bật từng dịch vụ).

---

## 1. Cài đặt tự động 1 lệnh (WAF + Rate Limit + Zero Trust + Web Analytics + R2 + Turnstile)

Bạn có thể xem trước kế hoạch (**Dry-Run**, không ghi gì lên Cloudflare):

```powershell
python scripts/cloudflare_setup.py --admin-emails "you@example.com"
```

Khi đã kiểm tra xong, xuất 3 biến môi trường của Cloudflare API Token (cấp quyền Zone Firewall/WAF, Account Access, R2, Turnstile, RUM) và chạy `--apply`:

```powershell
$env:CLOUDFLARE_API_TOKEN  = "<your-api-token>"
$env:CLOUDFLARE_ACCOUNT_ID = "<your-account-id>"
$env:CLOUDFLARE_ZONE_ID    = "<your-zone-id>"
python scripts/cloudflare_setup.py --apply --admin-emails "you@example.com"
```

---

## 2. Kích hoạt từng dịch vụ & cấu hình Secret

### A. Cloudflare Cron Triggers + Durable Edge State (`SK_EDGE_STATE` KV / R2 Fallback)
- Đã khai báo `"triggers": { "crons": ["*/5 * * * *"] }` trong `frontend/wrangler.jsonc` và `frontend/worker-uptime.ts`.
- Trạng thái cảnh báo (chống spam khi isolate Worker restart) được lưu bền vững theo thứ tự ưu tiên:
  1. **Cloudflare Workers KV** binding `SK_EDGE_STATE` (tạo tự động bằng `scripts/cloudflare_setup.py --apply`).
  2. **R2 fallback tự động** (`_state/uptime-origin.json` trên `R2_ASSETS`) nếu chưa gắn KV — chỉ ghi khi đổi trạng thái hoặc gửi cảnh báo (0 lượt ghi khi VPS khoẻ).
- Khi gắn `SK_EDGE_STATE`, Edge BFF (`frontend/worker-bff.ts`) đồng thời kích hoạt thu hồi phiên tức thời khi `POST /bff/logout` (`revoked:sess:<sha256>`) và danh sách cấm email tức thời (`ban:email:<sha256>`).
- Để nhận cảnh báo Telegram khi VPS chết/mất kết nối `cloudflared` (và thông báo 🟢 khi phục hồi):
  ```powershell
  cd frontend
  npx wrangler secret put UPTIME_TELEGRAM_BOT_TOKEN
  npx wrangler secret put UPTIME_TELEGRAM_CHAT_ID
  ```
- *(Tùy chọn)* Thêm biến `UPTIME_ALERT_COOLDOWN_SECONDS=900` (15 phút) trong Cloudflare Worker Settings → Variables.

### B. Cloudflare Turnstile — CAPTCHA ẩn miễn phí cho đăng nhập API Key
1. Tạo widget **Managed** cho `streamkeeper.dpdns.org` (bằng script mục 1 hoặc **Dashboard → Turnstile → Add widget**).
2. Gắn biến & secret vào Worker `streamkeeper-console`:
   - Variable `TURNSTILE_SITE_KEY`: `<site-key>` (Dashboard → Workers → `streamkeeper-console` → Settings → Variables)
   - Secret `TURNSTILE_SECRET_KEY`: chạy `npx wrangler secret put TURNSTILE_SECRET_KEY`
3. Khi đủ cả 2 biến, `/login` sẽ tự hiển thị widget Turnstile và Edge BFF sẽ kiểm tra `siteverify` + `hostname` trước khi chạm tới VPS.

### C. Cloudflare Web Analytics — Đo Core Web Vitals (miễn phí, không cookie)
1. Lấy `site_tag` (chuỗi 32 ký tự hex) từ kết quả mục 1 hoặc **Dashboard → Analytics & Logs → Web Analytics → Add a site**.
2. Đặt Variable `CF_WEB_ANALYTICS_TOKEN=<32-hex-token>` trên Worker `streamkeeper-console` (không cần rebuild frontend!).

### D. Cloudflare R2 (Free: 10 GB storage, $0 egress) — Thumbnail, Hot Segments, Direct Exports & SQLite Backup
1. Kích hoạt R2 (Free Tier) trong Cloudflare Dashboard và tạo bucket (hoặc để `scripts/cloudflare_setup.py --apply` tự tạo kèm 3 luật **R2 Lifecycle** tự xoá: `hot/` sau 5 ngày, `exports/` sau 24 giờ, `backups/` sau 14 ngày):
   ```powershell
   npx wrangler r2 bucket create streamkeeper-assets
   ```
2. **Phía VPS Backend** (thêm vào GitHub Secret `ENV_DOCKER` hoặc `docker/.env`):
   ```env
   R2_ACCOUNT_ID=<cloudflare-account-id>
   R2_ACCESS_KEY_ID=<r2-s3-api-access-key-id>
   R2_SECRET_ACCESS_KEY=<r2-s3-api-secret-access-key>
   R2_BUCKET=streamkeeper-assets
   R2_OFFLOAD_THUMBNAILS=true
   R2_OFFLOAD_BACKUPS=true
   R2_OFFLOAD_EARLY_SEGMENTS=2
   R2_OFFLOAD_EXPORTS=true
   ```
   *(Tạo R2 API Token quyền `Object Read & Write` chỉ cho bucket `streamkeeper-assets` tại **Dashboard → R2 → Manage R2 API Tokens**.)*
3. **Phía Cloudflare Worker (phục vụ thẳng thumbnail, `hot/<key>` early HLS segments và `exports/<job_id>.mp4` từ R2 ở Edge với 0 lưu lượng VPS)**:
   - Bỏ comment khối `"r2_buckets"` (và tuỳ chọn `"kv_namespaces"` cho `SK_EDGE_STATE`) trong `frontend/wrangler.jsonc`.
   - Chạy `npx wrangler secret put MEDIA_SIGNING_SECRET` và nhập đúng giá trị `SECRET_KEY` của VPS.
4. Xem thêm hướng dẫn sao lưu 3-2-1 với Backblaze B2, Litestream 60s RPO và diễn tập DR hàng tuần tại [`docs/SUSTAINABILITY_GUIDE.md`](SUSTAINABILITY_GUIDE.md).

### E. Cloudflare WAF (5 Custom Rules) + Edge Rate Limiting (1 Rule)
- Đã tích hợp sẵn trong `scripts/cloudflare_setup.py`:
  1. Chặn truy cập công khai `/metrics`, `/docs`, `/redoc`, `/openapi.json`.
  2. Chặn quét `/.env`, `/.git`, `..`, `/wp-admin`, `/wp-login`, `/phpmyadmin`.
  3. Chỉ cho phép `POST` trên `/api/v1/billing/webhook/*`.
  4. Managed Challenge với request đáng ngờ vào `/bff/login*`.
  5. Chặn User-Agent rỗng trên `/api/*` & `/bff/*` (trừ webhook & edge nodes).
  6. Rate Limit Free Tier: tối đa **10 request / 10 giây / IP** trên `/bff/login*` và `POST /api/v1/billing/orders`.

### F. Cloudflare Zero Trust Access cho Staging (Free tối đa 50 user)
- Chạy `scripts/cloudflare_setup.py --apply --admin-emails "email1@...,email2@..."` (hoặc tạo thủ công tại **Zero Trust → Access → Applications → Add an application → Self-hosted** cho `staging.streamkeeper.dpdns.org`).

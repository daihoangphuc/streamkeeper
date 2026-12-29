# Hướng Dẫn Vận Hành Bền Vững (Sustainability Guide) — StreamKeeper

Tài liệu này mô tả toàn bộ kiến trúc **bền vững dài hạn** đã tích hợp vào StreamKeeper: không khoá chặt nhà cung cấp (zero vendor lock-in), không phát sinh chi phí bất ngờ (\$0/tháng trên free tier), chạy nhẹ trên **VPS 1 GB RAM**, và tự kiểm thử phục hồi thảm hoạ định kỳ.

---

## 1. Sao lưu SQLite 3-2-1, Dọn rác DB tự động & Litestream (RPO 60 giây)

### A. Sửa giới hạn 18 MB & Sao lưu đa cloud độc lập (R2 + Backblaze B2)
- Trước đây nếu bản dump `.db.gz` vượt ngưỡng 18 MB của Telegram Bot API, toàn bộ chu kỳ sao lưu bị bỏ qua âm thầm. Hiện tại **Cloudflare R2** và **Backblaze B2** chạy độc lập hoàn toàn với Telegram và không bị giới hạn 18 MB.
- **Backblaze B2** cung cấp **10 GB lưu trữ miễn phí vĩnh viễn** (không cần thẻ tín dụng, tương thích chuẩn S3v4). Cấu hình trong `docker/.env` hoặc GitHub Secret `ENV_DOCKER`:

```dotenv
# Cloudflare R2 (Bản sao ngoài VPS #1)
R2_ACCOUNT_ID=<cloudflare-account-id>
R2_ACCESS_KEY_ID=<r2-access-key>
R2_SECRET_ACCESS_KEY=<r2-secret-key>
R2_BUCKET=streamkeeper-assets
R2_OFFLOAD_BACKUPS=true

# Backblaze B2 (Bản sao ngoài VPS #2 — độc lập cloud provider)
B2_ENDPOINT_URL=https://s3.us-west-004.backblazeb2.com
B2_REGION=us-west-004
B2_ACCESS_KEY_ID=<b2-key-id>
B2_SECRET_ACCESS_KEY=<b2-application-key>
B2_BUCKET=<b2-bucket-name>
B2_OFFLOAD_BACKUPS=true
```

### B. Tự động dọn rác bảng tăng trưởng vô hạn (DB TTL Pruning)
- Vòng bảo trì SQLite tự động xoá theo từng lô nhỏ (`500` dòng/lô, tránh khoá WAL) các dữ liệu cũ:
  - `DB_PRUNE_DELETED_OBJECTS_DAYS=30`: bản ghi `telegram_objects` trạng thái `deleted` quá 30 ngày.
  - `DB_PRUNE_WEBHOOK_EVENTS_DAYS=30`: nhật ký webhook thanh toán đã xử lý quá 30 ngày.
  - `DB_PRUNE_AUDIT_LOGS_DAYS=180`: `audit_logs` quá 180 ngày.

### C. Litestream WAL Replication liên tục (RPO 60 giây, giới hạn 96 MB RAM)
- Cách đơn giản nhất (không cần SSH tay, tự giữ sống qua mọi lần CI deploy): thêm dòng `LITESTREAM_ENABLED=true` vào GitHub Secret `ENV_DOCKER` (cùng bộ `R2_*` đã có). Workflow `.github/workflows/deploy.yml` sẽ tự động copy `docker/litestream.yml` + `docker/docker-compose.litestream.yml`, dừng gọn khi migrate và bật lại `litestream` tự động.
- Hoặc bật thủ công bằng tay trên VPS:

```bash
docker compose \
  -f docker/docker-compose.sqlite.yml \
  -f docker/docker-compose.sqlite.prod.yml \
  -f docker/docker-compose.litestream.yml \
  up -d
```

- File cấu hình nằm tại `docker/litestream.yml` (`sync-interval: 60s`, `snapshot-interval: 24h`, giữ snapshot + WAL 24 giờ — RPO vẫn 60 giây, ~0,9 GB thay vì ~5,9 GB). Khi cần khôi phục sau sự cố mất VPS:

```bash
docker run --rm -v streamkeeper_sqlite_data:/data \
  -e LITESTREAM_ACCESS_KEY_ID=$R2_ACCESS_KEY_ID \
  -e LITESTREAM_SECRET_ACCESS_KEY=$R2_SECRET_ACCESS_KEY \
  -e LITESTREAM_BUCKET=$R2_BUCKET \
  -e LITESTREAM_ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com" \
  litestream/litestream:0.3.13 restore -o /data/streamkeeper.db s3://${R2_BUCKET}/litestream/streamkeeper.db
```

### D. Diễn tập Phục hồi Thảm hoạ hàng tuần (Weekly Automated DR Drill)
- Workflow `.github/workflows/backup-dr-drill.yml` tự động chạy mỗi Chủ Nhật (`03:17 UTC`) hoặc kích hoạt thủ công qua `workflow_dispatch`.
- Script `scripts/verify_sqlite_backup.py` (thuần Python stdlib, không cần cài thư viện ngoài) tải bản backup mới nhất từ R2/B2, giải nén `.db.gz`, chạy `PRAGMA integrity_check` + `PRAGMA foreign_key_check`, kiểm tra độ tươi (`--max-age-hours 48`), và tự gửi cảnh báo nếu lỗi.
- Tự kiểm thử cục bộ bất cứ lúc nào:

```bash
python scripts/verify_sqlite_backup.py --self-test
```

---

## 2. Cloudflare Edge State Bền Vững, R2 Lifecycle & Hot/Export Tier

### A. Trạng thái Edge bền vững (Workers KV + Fallback R2 tự động)
- `frontend/worker-uptime.ts` lưu trạng thái sự cố VPS vào Workers KV (`SK_EDGE_STATE`), hoặc tự động fallback sang `_state/uptime-origin.json` trên `R2_ASSETS` nếu chưa gắn KV — **chỉ ghi khi trạng thái chuyển đổi hoặc gửi cảnh báo** (0 lượt ghi khi hệ thống bình thường, đảm bảo luôn nằm gọn trong hạn mức miễn phí).
- `frontend/worker-bff.ts` hỗ trợ **thu hồi phiên tức thời ở Edge** (`POST /bff/logout` ghi `revoked:sess:<sha256>` vào `SK_EDGE_STATE`) và danh sách cấm email tức thời (`ban:email:<sha256>`) với bộ nhớ đệm 30 giây trong isolate.

### B. Vòng đời R2 tự động (R2 Lifecycle Rules)
- Chạy `scripts/cloudflare_setup.py --apply` tự động tạo namespace `streamkeeper-edge-state` và áp dụng luật hết hạn cho các prefix tạm để dung lượng R2 luôn dưới trần **10 GB miễn phí**:
  - `exports/` → tự xoá sau **24 giờ** (file MP4 export trung chuyển).
  - `backups/` → tự xoá sau **3 ngày** (dump SQLite `.db.gz` mỗi 6 giờ → giữ ~12 bản gần nhất, tiết kiệm ~4,4 GB).
  - `hot/` → **không** đặt TTL cố định: object `hot/<storage_key>` sống theo vòng đời recording (xoá cùng recording/clip qua pipeline deletion; race-deletion khi mirror cũng xoá object vừa upload). Nhờ vậy bản ghi cũ còn lưu trữ vẫn phát/seek được thay vì mất segment sau 5 ngày. Dung lượng được khống chế bởi budget `R2_OFFLOAD_FULL_MAX_GB` (mặc định 2 GB) và xoá theo recording.

### C. R2 Hot-Tier & Direct-to-R2 Export (Vượt giới hạn 100 MB Cloudflare Tunnel)
- **Early HLS segments** (`R2_OFFLOAD_SEGMENTS_MODE=early`, `R2_OFFLOAD_EARLY_SEGMENTS=2`): 2 segment `.ts` đầu tiên được phản chiếu best-effort sang `hot/<key>` trên R2 và phục vụ trực tiếp tại Cloudflare Edge (`X-StreamKeeper-Media-Source: r2-hot-edge`), giảm TTFF xuống mức tối thiểu và tiết kiệm băng thông VPS.
- **Full HLS mirror** (`R2_OFFLOAD_SEGMENTS_MODE=full` + Worker var `R2_SEGMENT_MODE=full`): upload Telegram chỉ đánh dấu `TelegramObject.r2_state=pending` (không chặn critical path); vòng lặp worker `r2_mirror` mirror nền mọi `seg_*.ts/m4s` + `init*.mp4` dưới budget `R2_OFFLOAD_FULL_MAX_GB` (mặc định 2 GB, 0 = không giới hạn), concurrency 1, tối đa 5 lần thử; Worker serve mọi segment đã mirror từ R2, bỏ qua warm/seek origin khi cả cửa sổ đã mirrored. Retention vẫn theo vòng đời recording (không có lifecycle `hot/` cố định). Backfill chọn lọc: `python -m apps.r2_backfill <recording_id> [--force] [--drain]`.
- **Tối ưu VPS 2 vCPU / 1 GB**: prewarm sau finalize mặc định chỉ 8 segment (`TELEGRAM_POST_FINALIZE_PREWARM_MAX_SEGMENTS`, bỏ qua khi full R2), cache-on-repeat copy local Bot API sau `TELEGRAM_CACHE_COPY_ON_REPEAT_MIN_HITS=2` lượt, hủy eviction cho prefix đang có viewer, và cảnh báo log dung lượng `TELEGRAM_BOT_API_VOLUME_WARN_GB=20` / `TELEGRAM_CACHE_WARN_GB=15` (không tự xoá volume).
- **Direct-to-R2 Distributed Export** (`R2_OFFLOAD_EXPORTS=true`): khi Rust `edge-worker` ghép MP4 xong, API cấp sẵn presigned S3v4 `PUT` URL ngắn hạn (15 phút). Edge worker tải trực tiếp lên `exports/<job_id>.mp4` bằng HTTP client sạch (không rò rỉ `x-node-auth`), vượt hoàn toàn giới hạn body 100 MB của Cloudflare Tunnel Free; nếu lỗi tự động fallback về `/api/v1/nodes/upload-export-file`.

---

## 3. Zero-Server Client-Side HLS → MP4 Remuxer

- Khi người dùng bấm **Xuất MP4** trên bản ghi HLS, trình duyệt tự động lazy-load module thuần TypeScript (`frontend/src/lib/client-mp4-remuxer.ts`, **0 dependency bên ngoài**):
  - Giải đóng gói MPEG-TS 188-byte (xử lý tràn đồng hồ PTS/DTS 33-bit), đọc H.264 SPS/PPS và ADTS AAC, ghép thành **Fragmented MP4 (`fMP4`)** đa track chuẩn ISO-BMFF ngay trên máy người dùng (**0% CPU/RAM/đĩa VPS**).
  - Với file lớn (> 300 MB) trên trình duyệt Chromium hỗ trợ File System Access API (`showSaveFilePicker`), dữ liệu được stream thẳng xuống đĩa với RAM phẳng.
  - Huỷ tức thời qua `AbortController`. Nếu stream dùng HEVC (`0x24`), mã hoá `#EXT-X-KEY`, `#EXT-X-DISCONTINUITY`, hoặc vượt giới hạn bộ nhớ trình duyệt không có File Picker, giao diện **tự động chuyển sang Server Export FFmpeg** hoàn toàn trong suốt.

---

## 4. Lưu trữ Chuẩn Mở S3-Compatible BYOS (Zero Vendor Lock-in)

- Quản trị viên và người dùng có thể kết nối bucket S3v4 riêng (**Cloudflare R2**, **Backblaze B2**, **AWS S3**, **Wasabi**, …) trong **Settings → Lưu trữ S3 cá nhân** (hoặc API `GET/PUT/POST /api/v1/users/me/storage/s3`).
- Khoá `access_key_id` và `secret_access_key` được mã hoá Fernet (`enc:v1:`) trước khi lưu SQLite, che giấu khi hiển thị, và mọi endpoint bị ép buộc HTTPS công khai kèm **SSRF IP pinning** (chặn RFC1918, loopback, metadata `169.254.169.254` và DNS rebinding).
- Sau mỗi lần finalize bản ghi, hệ thống sao lưu best-effort file metadata chuẩn mở `.recording-<id>.json`, manifest, thumbnail và các segment đang có trên đĩa mà không bao giờ làm gián đoạn luồng ghi chính.

---

## 5. Thông báo Chuẩn Mở (Discord / Slack / ntfy) & Installable PWA

### A. Webhook đa định dạng tự động + Nút Gửi thử 1 chạm
- `backend/apps/postprocess_worker/notify.py` tự động nhận diện URL đích để định dạng thông báo trực quan:
  - **Discord** (`https://discord.com/api/webhooks/...`): Rich Embeds có màu theo trạng thái sự kiện.
  - **Slack** (`https://hooks.slack.com/...`): Slack Block Kit có tiêu đề & trường chi tiết.
  - **ntfy** (`https://ntfy.sh/<topic>` hoặc thêm `?format=ntfy` cho server tự host): gửi header `Title`, `Priority`, `Tags` + nội dung UTF-8 gọn nhẹ (miễn phí, mã nguồn mở, có app iOS/Android).
  - **HTTPS JSON chung**: giữ nguyên cấu trúc JSON chuẩn kèm chữ ký `X-StreamKeeper-Signature` (HMAC-SHA256).
- Mỗi webhook trên trang `/webhooks` có nút **Gửi thử (Test)** gọi `POST /api/v1/webhooks/{id}/test` để kiểm tra tức thời.

### B. Ứng dụng Web Cài đặt được (Installable PWA)
- File `frontend/public/manifest.webmanifest` được phục vụ đúng chuẩn `Content-Type: application/manifest+json; charset=utf-8` trên cả Pingora Gateway và Cloudflare Static Assets.
- Menu tài khoản tự động hiển thị mục **Cài đặt ứng dụng** khi trình duyệt hỗ trợ và chưa chạy ở chế độ `standalone`.

---

## 6. Dịch vụ Miễn phí Độc lập Khuyến nghị (Zero-Code / Zero-Maintenance)

Để tăng độ bền vững hạ tầng mà không cần viết thêm code bảo trì:

1. **Better Stack Uptime (Free Tier — độc lập với Cloudflare & GitHub)**:
   - Tạo 1 monitor HTTP GET tới `https://<domain>/healthz` (chu kỳ 3 phút) và bật **Public Status Page** miễn phí.
   - Đảm bảo bạn vẫn nhận cảnh báo ngay cả khi toàn bộ tài khoản Cloudflare hoặc GitHub Actions gặp sự cố cùng lúc.
2. **Tailscale (Personal Free — tối đa 100 thiết bị)**:
   - Nối mạng WireGuard riêng tư (mesh P2P, không cần mở port public) giữa Core VPS và các node Rust `edge-worker` chạy trên Oracle Cloud Free / máy cá nhân / VPS phụ.
   - Trỏ `API_URL` của `edge-worker` qua địa chỉ Tailscale nội bộ (`http://100.x.y.z:8080`) để cắt bỏ hoàn toàn chi phí và giới hạn của Cloudflare Tunnel trên luồng điều khiển nội bộ.

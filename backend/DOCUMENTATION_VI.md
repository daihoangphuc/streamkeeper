# StreamKeeper — Tài liệu hệ thống (Tiếng Việt)

> Trình ghi hình tự động livestream đa nền tảng, **ưu tiên TikTok**. Production hiện lưu HLS lên Telegram, có dashboard React và API FastAPI. Storage local vẫn có trong code để phát triển; cấu hình production được mô tả bên dưới.

> Production dùng `docker/docker-compose.sqlite.yml` +
> `docker/docker-compose.sqlite.prod.yml`: SQLite WAL, Telegram cold storage,
> một unified worker, Rust Pingora Gateway (`caddy` service) và Local Bot API Server;
> Edge Worker từ xa (binary Rust độc lập tại `edge-worker/`) là tùy chọn.

Tài liệu này bổ sung cho `README.md` (tiếng Anh) và tập trung vào **vận hành, triển khai, cấu hình và khắc phục sự cố** thực tế.

---

## Mục lục

1. [Tổng quan kiến trúc](#1-tổng-quan-kiến-trúc)
2. [Yêu cầu môi trường](#2-yêu-cầu-môi-trường)
3. [Cấu hình & biến môi trường (.env)](#3-cấu-hình--biến-môi-trường-env)
4. [Triển khai](#4-triển-khai)
5. [Khởi động lần đầu](#5-khởi-động-lần-đầu)
6. [Lưu trữ file (storage backend)](#6-lưu-trữ-file-storage-backend)
7. [Đổi port truy cập](#7-đổi-port-truy-cập)
8. [Vận hành thường ngày](#8-vận-hành-thường-ngày)
9. [API tham chiếu (v1)](#9-api-tham-chiếu-v1)
10. [Đa ngôn ngữ (EN/VI)](#10-đa-ngôn-ngữ-envi)
11. [Thêm nền tảng mới](#11-thêm-nền-tảng-mới)
12. [Khắc phục sự cố](#12-khắc-phục-sự-cố)
13. [Ghi chú pháp lý](#13-ghi-chú-pháp-lý)

---

## 1. Tổng quan kiến trúc

Production dùng `docker/docker-compose.sqlite.yml` cùng overlay
`docker/docker-compose.sqlite.prod.yml`:

| Thành phần | Vai trò |
|---|---|
| `api` | FastAPI, SQLite WAL, Dual-Auth (Google OIDC RS256 JWKS + API key) và media URL signing. |
| `worker` | Một unified async process chạy Smart Tiered Poller (10s tick), recorder (tối đa 8+ luồng song song, `-threads 1`), post-process, retention, backup và reconcile loops. |
| `telegram-bot-api` | Local Bot API Server phục vụ file lớn và cache path trên volume dùng chung. |
| `caddy` *(Pingora Gateway)* | Binary Rust xây trên Cloudflare Pingora (HTTP-only, `32 MiB` cap): serve SPA nén sẵn, verify HMAC `/media/*` trực tiếp không qua Python, trả byte `Range` 206 từ `tg_cache` và proxy `/api`/SSE unbuffered. |

Các volume `sqlite_data`, `scratch`, `tg_cache` và `tg_bot_api_data` giữ dữ liệu qua lần cập nhật container. Compose đặt giới hạn RAM riêng cho từng service (`api 128m + worker 448m + bot-api 96m + gateway 32m = 704 MiB` trên VPS 2 vCPU / 1 GiB RAM, khuyến nghị chạy kèm `scripts/setup_vps_swap.sh` để bật zram + swapfile).

Poller phân tầng Hot/Warm/Cold ghi trạng thái vào SQLite; unified worker ghi HLS segments (`20s`) vào scratch và upload dần lên Telegram với adaptive pacing. Khi hoàn tất, backend tạo manifest VOD/thumbnail. Pingora gateway xác thực HMAC in-process để phục vụ cache hit trực tiếp, còn API chỉ xử lý cache miss, `.m3u8` và `dl=1`.

> Sơ đồ PostgreSQL/Redis/Garage và nhiều worker trong các phần lịch sử là topology phát triển cũ, không phải stack production hiện tại.

---

## 2. Yêu cầu môi trường

- **Docker** + **Docker Compose v2** (khuyến nghị Docker Desktop trên Windows/macOS, hoặc Docker Engine trên Linux/VPS).
- Máy chạy được FFmpeg (đã đóng gói sẵn trong image, không cần cài riêng).
- Nếu ghi TikTok: nên có **cookie `sessionid`** hợp lệ (đặt vào `TIKTOK_COOKIE_SESSION`) để ổn định hơn.
- Production mục tiêu là VPS 1–2 vCPU / 1 GiB RAM; giữ concurrency ghi hình hợp lý và theo dõi `docker stats` trước khi tăng tải.

---

## 3. Cấu hình & biến môi trường (.env)

### Hai file `.env` — vì sao có hai?

| File | Ai đọc | Khi nào có tác dụng |
|---|---|---|
| `docker/.env` | **Docker Compose** | Khi chạy bằng Docker (đây là file bạn dùng). Compose tự đọc file `.env` **cùng thư mục với `docker-compose.yml`** để điền các chỗ `${...}`. |
| `backend/.env` | **App Python (pydantic-settings)** | Chỉ khi chạy app **trực tiếp KHÔNG qua Docker** (dev local). Trong Docker file này KHÔNG được copy vào image nên vô tác dụng. |
| `.env.example` | — | File mẫu, dùng `cp .env.example .env`. |

➡️ **Chạy bằng Docker thì chỉ cần `docker/.env`.** Giữ cả hai cũng an toàn, không xung đột (trong Docker chỉ `docker/.env` có hiệu lực).

### Các biến quan trọng trong production

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `ENV` | `production` | Môi trường chạy. |
| `TRUSTED_HOSTS` | `streamkeeper.loc.cc,origin.streamkeeper.loc.cc,localhost,127.0.0.1,api` | Danh sách hostname được API chấp nhận, phân cách bằng dấu phẩy. Cập nhật nếu đổi domain public. |
| `SECRET_KEY` | không có trong production | Bắt buộc; dùng giá trị ngẫu nhiên mạnh, giữ riêng tư. |
| `DATABASE_URL` | `sqlite+aiosqlite:////data/streamkeeper/streamkeeper.db` | SQLite WAL trong volume `sqlite_data`. |
| `DEFAULT_LANGUAGE` | `en` | Ngôn ngữ mặc định (`en`/`vi`). |
| `STORAGE_BACKEND` | `telegram` | Compose production dùng Telegram cold storage. |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | không có | Bắt buộc; truyền qua `docker/.env`/GitHub secret, không commit. |
| `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` | rỗng | Cấu hình Local Bot API Server khi cần. |
| `RECORDER_MAX_CONCURRENT_SESSIONS` | `8` trong compose | Số luồng FFmpeg ghi hình đồng thời trên VPS 2 vCPU / 1 GiB. |
| `MAX_TARGETS_PER_USER` | `200` trong compose | Số target tối đa mỗi user (`<= 0` = không giới hạn). Hỗ trợ thêm hàng loạt qua `POST /api/v1/targets/bulk`. |
| `HLS_SEGMENT_SECONDS` | `8` trong compose | Độ dài mỗi segment HLS (giây); 8s giữ segment dưới giới hạn 18 MB của Telegram kể cả bitrate cao. |
| `RETENTION_DAYS` | `7` trong compose | Số ngày giữ trước khi maintenance dọn theo chính sách cấu hình. |
| `TELEGRAM_CACHE_MAX_GB` | `20.0` trong compose | Giới hạn cache playback cục bộ (mặc định 20 GiB; hạ theo dung lượng ổ trống thực tế); cache không phải archive gốc. |
| `RECORDER_LOCAL_SCRATCH_DIR` | `/data/tmp` | Scratch volume cho segment tạm và reconcile. |
| `SCRATCH_MAX_AGE_HOURS` | `6` trong compose | Tuổi dọn scratch orphan; session lỗi có thời hạn giữ riêng. |

SQLite production không dùng Redis, PostgreSQL hoặc S3. Các biến khác và giá trị mặc định được khai báo trong `packages/core/settings.py` và compose file.

---

## 4. Triển khai

### 4.1. Chạy stack SQLite trên máy local

```powershell
docker compose -f docker/docker-compose.sqlite.yml up -d --build
```
Tạo `docker/.env` trước với `SECRET_KEY`, `TELEGRAM_BOT_TOKEN` và `TELEGRAM_CHAT_ID`. Stack khởi chạy SQLite bootstrap, API, unified worker, Local Bot API Server và Pingora Gateway (`caddy`).

Mở dashboard tại `http://localhost:8080`.

### 4.2. Production trên VPS (24/7)

Production deploy qua GitHub Actions: CI build image backend và Pingora Gateway + SPA (`streamkeeper-caddy`), đẩy GHCR, rồi VPS pull image và chạy hai compose file. VPS không build image từ source.

1. Cấu hình GitHub Actions secrets theo mục CI/CD trong root `README.md`.
2. Chạy workflow deploy và kiểm tra migration/healthcheck trên Actions.
3. Compose production bind Pingora Gateway (`caddy`) vào `127.0.0.1:8080`; expose qua Cloudflare Tunnel hoặc reverse proxy TLS đang quản lý domain.
4. Không build trên VPS và không xóa volume khi cập nhật.

---

## 5. Khởi động lần đầu

### 5.1. Tạo user + API key

**Nếu stack production đang chạy:**
```bash
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml exec api python -m apps.bootstrap create-user you@example.com
```

Khi chưa có stack chạy, khởi tạo theo hướng dẫn production trong root `README.md`; luôn truyền cả compose base và prod overlay.

API key chỉ hiển thị **một lần** — lưu lại ngay. Nếu sau này chạy `docker compose down -v` (xóa volume) thì DB bị xóa → phải tạo lại user và sẽ có **key mới**.

### 5.2. Thêm một target TikTok

Qua giao diện web, hoặc bằng API:
```bash
curl -X POST localhost:8080/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

Poller sẽ tự phát hiện khi creator lên sóng và bắt đầu ghi.

### 5.3. Dừng ghi thủ công

Bấm **"Stop recording now"** trên UI, hoặc:
```bash
curl -X POST localhost:8080/api/v1/targets/<target_id>/stop \
  -H "Authorization: Bearer $API_KEY"
```
API ghi yêu cầu dừng vào SQLite; worker kết thúc FFmpeg, finalize phần đã quay và đưa target về trạng thái `paused`.

---

## 6. Lưu trữ file (storage backend)

### Production: `STORAGE_BACKEND=telegram`

Production upload HLS segments vào Telegram. Local Bot API Server chạy cùng stack để file lớn không phải qua cloud Bot API download cap. Volume `tg_bot_api_data` lưu file của Bot API; `tg_cache` là cache playback LRU (mặc định 20 GiB), được API và Pingora Gateway (`caddy`) mount. Sau khi finalize, worker prewarm cửa sổ mở đầu HLS vào `tg_cache` (tối đa 60 segment/60% ngân sách cache, tắt bằng `TELEGRAM_POST_FINALIZE_PREWARM=false`) và dùng chung accounting/eviction. Cache không phải archive gốc.

Compose đặt `TELEGRAM_LOCAL=true`, `RECORDING_FORMAT=hls` và `HLS_MAX_SEGMENT_MB=18`. Credentials được truyền qua env secrets; không đưa token vào URL hoặc log.

### Storage local (phát triển)

`STORAGE_BACKEND=local` ghi vào `LOCAL_MEDIA_ROOT` (mặc định `/data/media`). Compose production gắn `./media`, nhưng SQLite production dùng Telegram; không coi bind mount đó là archive production.

---

## 7. Đổi port truy cập

Có **2 tầng port**: Pingora Gateway nghe `:80` **bên trong** container (`caddy`), còn `docker-compose` ánh xạ ra host. Để đổi port truy cập, **chỉ sửa ánh xạ `ports` ở compose**.

Trong `docker/docker-compose.sqlite.yml`, service `caddy`:
```yaml
    ports:
      - "9000:80"    # chỉ dùng nếu muốn đổi port local
```
Cú pháp: `"<port_host>:<port_container>"`. Đổi số bên trái để đổi port truy cập.

> Production mặc định bind `127.0.0.1:8080`; TLS kết thúc ở Cloudflare Tunnel/reverse proxy. Không expose thẳng cổng container nếu chưa cấu hình TLS và firewall.

---

## 8. Vận hành thường ngày

| Việc | Lệnh |
|---|---|
| Xem trạng thái | `docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml ps` |
| Xem log | `docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml logs -f api worker` |
| Restart service | `docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml restart api worker` |
| Kiểm tra sức khỏe | `bash scripts/healthcheck.sh` |
| Đo RAM/CPU/latency | `bash scripts/measure.sh <run_label>` |
| Kiểm thử tải | `API_KEY=sk_... BASE_URL=http://127.0.0.1:8080 bash scripts/loadtest.sh` |
| Bật zram + swap VPS | `bash scripts/setup_vps_swap.sh` |
| Diễn tập restore/rollback | `python scripts/rehearse_rollback.py` |
| Cập nhật production | Chạy GitHub Actions deploy; không build trên VPS |

Máy local có thể dùng `docker compose -f docker/docker-compose.sqlite.yml up -d --build`. Production chỉ dùng image build sẵn trong CI; không chạy build trên VPS.

Các lệnh `down -v` hoặc `docker volume rm` có thể xóa database/archive/cache. Không dùng chúng trong quy trình deploy hoặc xử lý sự cố thông thường.

---

## 9. API tham chiếu (v1)

Các route người dùng yêu cầu `Authorization: Bearer <api-key-or-google-id-token>`; node worker dùng token riêng, còn media playback dùng URL ký hạn ngắn.

| Method | Path | Ghi chú |
|---|---|---|
| POST | `/api/v1/targets` | Thêm target |
| GET | `/api/v1/targets` | Liệt kê target của bạn |
| GET | `/api/v1/targets/{id}` | Trạng thái từng target (đang live?, lần kiểm tra cuối) |
| PATCH | `/api/v1/targets/{id}` | Bật/tắt, chất lượng, chu kỳ kiểm tra |
| DELETE | `/api/v1/targets/{id}` | Ngừng theo dõi |
| POST | `/api/v1/targets/{id}/stop` | Dừng ghi ngay (thủ công) |
| GET | `/api/v1/targets/{id}/sessions` | Các session ghi |
| GET | `/api/v1/sessions/{id}` | Chi tiết session |
| GET | `/api/v1/recordings` | Danh sách bản ghi (lọc + phân trang) |
| GET | `/api/v1/recordings/{id}` | Chi tiết bản ghi |
| GET | `/api/v1/recordings/{id}/download` | File đơn: 302 hoặc JSON URL (`redirect=false`); HLS: 409, dùng export job |
| DELETE | `/api/v1/recordings/{id}` | Xóa bản ghi |
| POST/GET/DELETE | `/api/v1/webhooks` | Quản lý webhook |
| GET | `/api/v1/platforms` | Nền tảng đã đăng ký |
| GET | `/healthz` `/readyz` `/metrics` | Ops/giám sát |

Dashboard: `http://localhost:8080/?lang=vi`. Production đặt `ENV=production` nên `/docs`, `/redoc` và `/openapi.json` bị tắt; API docs chỉ bật trong development.

---

## 10. Đa ngôn ngữ (EN/VI)

- Câu chữ nằm trong `locales/en.json` và `locales/vi.json`.
- `packages/core/i18n.py` phân giải ngôn ngữ và format thông điệp.
- Middleware chọn ngôn ngữ theo từng request; response có header `Content-Language`.
- Chọn ngôn ngữ qua `?lang=en`/`?lang=vi`, header `Accept-Language`, hoặc biến `DEFAULT_LANGUAGE`.
- Thêm ngôn ngữ: bỏ file `locales/<code>.json` và mở rộng `SUPPORTED`.

---

## 11. Thêm nền tảng mới

Chỉ cần **3 thứ**, không đụng poller/recorder/DB/API (xem `ADAPTER_GUIDE.md`):

1. **Viết adapter**: `packages/adapters/<platform>/adapter.py`, kế thừa `BaseAdapter`, cài đặt `resolve_target`, `check_live`, `get_stream_renditions`.
2. **Thêm 1 dòng vào bảng `platforms`**:
   ```sql
   INSERT INTO platforms (code, display_name, adapter_class)
   VALUES ('dummy', 'Dummy', 'packages.adapters.dummy.adapter.DummyAdapter');
   ```
3. **Dùng ngay** qua API với `"platform": "<code>"`.

Adapter `dummy` đóng gói sẵn cho phép chạy thử toàn bộ pipeline **offline, không mạng, không cần DB thật**.

---

## 12. Khắc phục sự cố

### API hoặc worker không healthy sau cập nhật

Kiểm tra `docker compose ... ps` và log `api`, `worker`, `sqlite-bootstrap`. Deploy chạy `alembic upgrade head` trước khi thay service; lỗi schema phải làm API dừng khởi động thay vì phục vụ trên DB chưa xác minh. Không xóa volume để xử lý migration.

### Playback bị chậm ở lần xem đầu

Segment chưa có trong `tg_cache` cần được materialize từ Local Bot API Server. Những request tiếp theo có thể được phục vụ trực tiếp bởi Pingora Gateway (`caddy`) từ cache. Kiểm tra dung lượng cache và `telegram-bot-api`/`api` logs; không xóa volume `tg_bot_api_data` vì đây là file Telegram đang lưu cục bộ.

### Migration báo không ở HEAD

Chạy `alembic current` trong API container và so với revision head trong `backend/packages/db/migrations/versions/`. Healthcheck kiểm tra marker Alembic `(head)`; nó không phụ thuộc vào số revision cố định.

---

## 13. Ghi chú pháp lý

StreamKeeper là công cụ **không chính thức**, **không liên kết** với TikTok hay bất kỳ nền tảng nào. Được thiết kế để lưu trữ/backup các buổi phát công khai cho mục đích cá nhân, không nhằm truy cập nội dung riêng tư/hạn chế hay vượt kiểm soát truy cập.

**Trách nhiệm người vận hành:** ToS của TikTok hạn chế truy cập tự động phi chính thức và nền tảng có phòng vệ chống bot. Bạn **chịu trách nhiệm hoàn toàn** trong việc tuân thủ ToS của từng nền tảng và luật pháp nơi bạn ở (bản quyền, quyền riêng tư, bảo vệ dữ liệu). **Chỉ ghi nội dung bạn được phép ghi.**

Chi tiết xem `NOTICE.md`.

---

*Tài liệu này mô tả trạng thái hệ thống tại thời điểm biên soạn. Khi thay đổi cấu hình/mã nguồn, hãy cập nhật lại các mục tương ứng.*

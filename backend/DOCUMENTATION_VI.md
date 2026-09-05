# StreamKeeper — Tài liệu hệ thống (Tiếng Việt)

> Trình ghi hình tự động livestream đa nền tảng, **ưu tiên TikTok**. Thêm một creator bằng username; khi họ lên sóng, hệ thống tự ghi trọn buổi ra file MP4 seek được (kèm thumbnail + metadata), lưu vào thư mục cục bộ hoặc object storage S3, và expose qua REST API. Thêm nền tảng mới = **1 adapter module + 1 dòng trong bảng `platforms`**, không đụng vào core.

> **Lưu ý thực tế triển khai (2026-09):** stack production hiện tại là
> `docker/docker-compose.sqlite.yml` + `.sqlite.prod.yml` — **SQLite (WAL) +
> Telegram cold storage + MỘT unified worker** chạy poller, recorder,
> post-process và các vòng bảo trì trong cùng một process, cùng các Edge Worker
> node từ xa (tùy chọn). Kiến trúc PostgreSQL/Redis/Garage/2× recorder-worker
> mô tả ở mục 1 dưới đây là thiết kế gốc mà code recorder vẫn hỗ trợ (nhánh
> `FOR UPDATE SKIP LOCKED`), không phải cấu hình đang chạy thực tế.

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

Hệ thống gồm **5 thành phần chạy độc lập** (khai báo trong `docker/docker-compose.yml`):

| Thành phần | Thư mục | Vai trò |
|---|---|---|
| **API** | `apps/api` | CRUD REST + xác thực API key. Không chứa logic nền tảng. Phục vụ luôn giao diện web tĩnh. |
| **Poller** | `apps/poller` | Kiểm tra định kỳ xem creator có đang live không; khi chuyển offline→live thì mở một session ghi hình. |
| **Recorder workers** | `apps/recorder_worker` | Giành session bằng `SELECT ... FOR UPDATE SKIP LOCKED`, spawn & giám sát FFmpeg, heartbeat, ghi tiếp khi URL hết hạn, phục hồi session mồ côi khi khởi động lại. Mặc định chạy 2 bản. |
| **Post-process workers** | `apps/postprocess_worker` | Job ARQ: ghép/remux (`+faststart`), tạo thumbnail, ffprobe, upload, gửi webhook, dọn dữ liệu hết hạn. |
| **Adapters** | `packages/adapters` | Toàn bộ kiến thức riêng của từng nền tảng (HTTP, parse, chống bot...). |

Hạ tầng phụ trợ: **PostgreSQL 18** (dữ liệu), **Redis 7** (hàng đợi ARQ + tín hiệu), **Caddy 2** (reverse proxy), tùy chọn **Garage** (object storage S3, mặc định đang tắt).

### Luồng hoạt động

```
Poller  ──kiểm tra live──▶  TikTok webcast API
  │ (offline→live)
  ▼
DB: tạo session "pending"
  │  SELECT ... FOR UPDATE SKIP LOCKED
  ▼
Recorder worker ──chọn rendition (ưu tiên FLV)──▶ spawn FFmpeg ──ghi .mkv──▶ scratch disk
  │ (khi dừng)
  ▼  ARQ enqueue qua Redis
Post-process worker ──ghép + remux .mp4 + thumb + ffprobe + upload──▶ media / S3
  │
  ▼
DB: recording "completed"  ──▶  webhook (tùy chọn)
```

---

## 2. Yêu cầu môi trường

- **Docker** + **Docker Compose v2** (khuyến nghị Docker Desktop trên Windows/macOS, hoặc Docker Engine trên Linux/VPS).
- Máy chạy được FFmpeg (đã đóng gói sẵn trong image, không cần cài riêng).
- Nếu ghi TikTok: nên có **cookie `sessionid`** hợp lệ (đặt vào `TIKTOK_COOKIE_SESSION`) để ổn định hơn.
- RAM tối thiểu ~1–2GB cho cấu hình local; nhiều hơn nếu ghi song song nhiều luồng.

---

## 3. Cấu hình & biến môi trường (.env)

### Hai file `.env` — vì sao có hai?

| File | Ai đọc | Khi nào có tác dụng |
|---|---|---|
| `docker/.env` | **Docker Compose** | Khi chạy bằng Docker (đây là file bạn dùng). Compose tự đọc file `.env` **cùng thư mục với `docker-compose.yml`** để điền các chỗ `${...}`. |
| `.env` (thư mục gốc) | **App Python (pydantic-settings)** | Chỉ khi chạy app **trực tiếp KHÔNG qua Docker** (dev local). Trong Docker file này KHÔNG được copy vào image nên vô tác dụng. |
| `.env.example` | — | File mẫu, dùng `cp .env.example .env`. |

➡️ **Chạy bằng Docker thì chỉ cần `docker/.env`.** Giữ cả hai cũng an toàn, không xung đột (trong Docker chỉ `docker/.env` có hiệu lực).

### Bảng biến môi trường đầy đủ

| Biến | Mặc định | Ý nghĩa |
|---|---|---|
| `ENV` | `production` | Môi trường chạy. |
| `SECRET_KEY` | `change-me` | Khóa bí mật — **đổi khi lên production**. |
| `DATABASE_URL` | `postgresql+asyncpg://streamkeeper:streamkeeper@postgres:5432/streamkeeper` | Kết nối PostgreSQL. |
| `REDIS_URL` | `redis://redis:6379/0` | Kết nối Redis. |
| `DEFAULT_LANGUAGE` | `en` | Ngôn ngữ mặc định (`en`/`vi`). |
| `STORAGE_BACKEND` | `local` | `local` (lưu vào thư mục mount) hoặc `s3` (Garage/R2/B2). |
| `LOCAL_MEDIA_ROOT` | `/data/media` | Thư mục lưu file trong container khi dùng `local`. |
| `S3_ENDPOINT_URL` | `http://garage:3900` | Endpoint S3 (khi `STORAGE_BACKEND=s3`). |
| `S3_REGION` | `garage` | Region S3. |
| `S3_ACCESS_KEY` / `S3_SECRET_KEY` | (rỗng) | Khóa truy cập S3. |
| `S3_BUCKET` | `recordings` | Bucket chứa bản ghi. |
| `S3_PRESIGN_EXPIRY_SECONDS` | `3600` | Hạn của link tải presigned. |
| `TIKTOK_COOKIE_SESSION` | (rỗng) | Cookie `sessionid` của TikTok — nên đặt để ổn định. |
| `TIKTOK_PROXY_POOL_URL` | (rỗng) | Danh sách proxy (phân tách bằng dấu phẩy), chọn ngẫu nhiên. |
| `TIKTOK_MANAGED_API_PROVIDER` | (rỗng) | Nhà cung cấp API ký/chống bot có phí (tùy chọn). |
| `RECORDER_MAX_CONCURRENT_SESSIONS` | `20` | Số session ghi song song tối đa mỗi worker. |
| `RECORDER_LOCAL_SCRATCH_DIR` | `/data/tmp` | Thư mục tạm ghi `.mkv`. |
| `RECORDER_MIN_FREE_DISK_GB` | `10` | Ngưỡng đĩa trống tối thiểu. |
| `RECORDER_HEARTBEAT_INTERVAL_SECONDS` | `12` | Chu kỳ heartbeat. |
| `RECORDER_ORPHAN_STALE_SECONDS` | `90` | Ngưỡng coi session là mồ côi. |
| `POLLER_MAX_CONCURRENCY` | `40` | Số kiểm tra live song song. |
| `POLLER_DEFAULT_INTERVAL_SECONDS` | `60` | Chu kỳ kiểm tra live mặc định. |
| `POLLER_CIRCUIT_BREAKER_THRESHOLD` | `5` | Ngưỡng ngắt mạch khi lỗi liên tục. |
| `RETENTION_DAYS` | `30` | Số ngày giữ bản ghi trước khi dọn. |
| `DEFAULT_WEBHOOK_SECRET` | (rỗng) | Bí mật ký webhook mặc định. |

---

## 4. Triển khai

### 4.1. Chạy local / máy nhà (Windows Docker Desktop)

```powershell
cd docker
docker compose up -d --build
```
Stack sẽ dựng: postgres, redis, migrate, api, poller, 2× recorder-worker, postprocess-worker, caddy.

Truy cập: `http://localhost:9000` (theo cấu hình port hiện tại của bạn — xem mục 7).

### 4.2. Chạy trên server / Codespaces

Giống hệt local. Đã kiểm chứng chạy tốt trên GitHub Codespaces (IP datacenter) — **ghi hình FLV thành công**, chứng minh TikTok KHÔNG chặn theo IP (xem mục 12).

### 4.3. Chạy trên VPS (24/7)

1. Cài Docker + Compose v2.
2. Copy source lên VPS, vào `docker/`, tạo `docker/.env` với `SECRET_KEY`, `TIKTOK_COOKIE_SESSION`...
3. `docker compose up -d --build`.
4. (Tùy chọn) Mở port hoặc gắn domain qua Caddy để bật HTTPS tự động (xem mục 7).
5. (Tùy chọn) Dọn cảnh báo Redis: `sudo sysctl -w vm.overcommit_memory=1` + thêm `vm.overcommit_memory = 1` vào `/etc/sysctl.conf`.

> Vì Codespaces (IP datacenter) đã ghi được FLV, VPS gần như chắc chắn cũng ghi được. Giữ cookie hợp lệ; nếu một CDN nào đó chặn thì dùng proxy qua `TIKTOK_PROXY_POOL_URL`.

---

## 5. Khởi động lần đầu

### 5.1. Tạo user + API key

**Nếu stack ĐANG chạy** (khuyến nghị — sạch, không sinh container thừa):
```bash
docker compose exec api python -m apps.bootstrap create-user you@example.com
```

**Nếu stack CHƯA chạy:**
```bash
docker compose run --rm api python -m apps.bootstrap create-user you@example.com
```
> `run` sẽ tự bật các dịch vụ phụ thuộc (redis/postgres/migrate) rồi chạy lệnh — đây là **hành vi bình thường, không phải lỗi**. `--rm` tự dọn container tạm sau khi xong.

API key chỉ hiển thị **một lần** — lưu lại ngay. Nếu sau này chạy `docker compose down -v` (xóa volume) thì DB bị xóa → phải tạo lại user và sẽ có **key mới**.

### 5.2. Thêm một target TikTok

Qua giao diện web, hoặc bằng API:
```bash
curl -X POST localhost:9000/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

Poller sẽ tự phát hiện khi creator lên sóng và bắt đầu ghi.

### 5.3. Dừng ghi thủ công

Bấm **"Stop recording now"** trên UI, hoặc:
```bash
curl -X POST localhost:9000/api/v1/targets/<target_id>/stop \
  -H "Authorization: Bearer $API_KEY"
```
Hệ thống đặt cờ dừng trong Redis; recorder kết thúc FFmpeg, finalize phần đã quay, và đưa target về trạng thái `paused`.

---

## 6. Lưu trữ file (storage backend)

### `STORAGE_BACKEND=local` (mặc định)

File lưu tại `LOCAL_MEDIA_ROOT` (`/data/media` trong container), theo cấu trúc:
```
/data/media/<platform>/<username>/<session_id>/final.mp4
/data/media/<platform>/<username>/<session_id>/thumb.jpg
```
Link tải là URL cùng-origin có chữ ký HMAC + hết hạn, hoạt động với `<a>`/`<img>` như S3.

### Lấy file ra máy host — bind mount (đang dùng)

Cấu hình hiện tại của bạn đã **bind-mount** `./media` trên host vào `/data/media` trong container (ở cả `api` và `postprocess-worker`). Nhờ đó file hiện ra thẳng ở:
```
<thư mục docker>/media/tiktok/<username>/<session_id>/final.mp4
```
Ví dụ trên máy bạn: `D:\Tools\streamkeeper\docker\media\tiktok\<username>\<session_id>\final.mp4`.

### `STORAGE_BACKEND=s3`

Đặt các biến `S3_*` trỏ tới Garage/Cloudflare R2/Backblaze B2. Không cần đổi code. (Không dùng MinIO — đã archived 2026.)

### `STORAGE_BACKEND=telegram`

Hệ thống hỗ trợ lưu trữ lạnh (cold archive) thông qua Bot Telegram. Bản ghi HLS được upload dưới dạng các segment MPEG-TS (.ts) lên Telegram chat (khuyến nghị dùng **Channel riêng tư** vì group bị rate-limit tin nhắn rất chặt).

Khi phát lại, hệ thống sử dụng một lớp cache cục bộ (LRU) trên đĩa để lưu trữ tạm thời các file tải về từ Telegram, giúp play mượt mà và tránh tải lại nhiều lần.

Cấu hình bắt buộc trong `docker/.env`:
- `STORAGE_BACKEND=telegram`
- `RECORDING_FORMAT=hls`
- `HLS_MAX_SEGMENT_MB=18` (Bot API getFile giới hạn cứng tải file tối đa 20 MB; đặt 18 MB để chừa biên an toàn cho MPEG-TS muxer overhead khi split).
- `TELEGRAM_BOT_TOKEN=123456:ABC-DEF...`
- `TELEGRAM_CHAT_ID=-1001234567890`
- `TELEGRAM_CACHE_DIR=/data/tg-cache`
- `TELEGRAM_CACHE_MAX_GB=2.0`
- `TELEGRAM_PREFETCH_SEGMENTS=3` (Số lượng segment tự động prefetch trước về cache khi người dùng đang xem).

---

## 7. Đổi port truy cập

Có **2 tầng port**: Caddy nghe `:80` **bên trong** container, còn `docker-compose` ánh xạ ra host. Để đổi port truy cập, **chỉ sửa ánh xạ ở compose, KHÔNG đụng Caddyfile**.

Trong `docker/docker-compose.yml`, service `caddy`:
```yaml
    ports:
      - "9000:80"    # host 9000 → container 80 (Caddy). Truy cập http://localhost:9000
      - "443:443"    # chỉ cần khi dùng HTTPS; local có thể bỏ
```
Cú pháp: `"<port_host>:<port_container>"`. Đổi số bên trái để đổi port truy cập.

> `:80` trong `Caddyfile` là port nội bộ — **giữ nguyên**. Chỉ khi gắn **domain thật** mới sửa `:80` thành hostname trong Caddyfile (khi đó Caddy tự cấp SSL) và map `80:80` + `443:443`.

---

## 8. Vận hành thường ngày

| Việc | Lệnh |
|---|---|
| Khởi động (build nếu cần) | `docker compose up -d --build` |
| Xem log realtime | `docker compose logs -f` |
| Dừng (giữ dữ liệu) | `docker compose stop` |
| Khởi động lại | `docker compose start` |
| Gỡ container (giữ volume/dữ liệu) | `docker compose down` |
| Gỡ + **XÓA dữ liệu** (DB, cache) | `docker compose down -v` ⚠️ mất user/API key |
| Build lại nhanh (có cache) | `docker compose up -d --build` |
| Build lại **không cache** | `docker compose build --no-cache` rồi `docker compose up -d` |
| Dọn cache build trên đĩa | `docker builder prune -f` |
| Ép tạo lại container | `docker compose up -d --force-recreate` |
| **Kiểm tra sức khỏe hệ thống (One-shot)** | `bash scripts/healthcheck.sh` |
| **Đo RAM/CPU/Latency hệ thống** | `bash scripts/measure.sh <run_label>` |

**Về cache build:** lệnh thường `up -d --build` **vẫn luôn lấy code mới nhất** (khi file nguồn đổi, Docker tự build lại từ đúng chỗ đó). Chỉ cần `--no-cache` khi đổi `pyproject.toml` (thêm/bớt thư viện) hoặc nghi cache bị kẹt. `--no-cache` không cần đi kèm `--pull` (`--pull` chỉ để tải lại base image, chậm hơn, không liên quan tới code của bạn).

**Build lại KHÔNG mất dữ liệu:** volume (DB `pgdata`, thư mục `media`) vẫn còn nguyên. Chỉ `down -v` mới xóa volume.

---

## 9. API tham chiếu (v1)

Mọi route thay đổi dữ liệu cần header `Authorization: Bearer <api-key>`.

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
| GET | `/api/v1/recordings/{id}/download` | 302 → link presigned |
| DELETE | `/api/v1/recordings/{id}` | Xóa bản ghi |
| POST/GET/DELETE | `/api/v1/webhooks` | Quản lý webhook |
| GET | `/api/v1/platforms` | Nền tảng đã đăng ký |
| GET | `/healthz` `/readyz` `/metrics` | Ops/giám sát |

Swagger UI: `http://localhost:9000/docs`. Trang trạng thái tiếng Việt: `http://localhost:9000/?lang=vi`.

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

### File ghi ra rỗng / `.ts End of file` / `segment.empty` (ĐÃ FIX)
**Nguyên nhân gốc (đã xác định):** logic cũ ép chọn chất lượng `source`, mà với các luồng này `source` chỉ tồn tại dưới dạng HLS `/stage/` chập chờn (`.ts` rỗng). **KHÔNG phải do TikTok chặn IP.**
**Cách fix (đã áp dụng):** ưu tiên chọn luồng **FLV** trên toàn hệ thống. Bằng chứng trong log:
```
renditions.inventory available=["fhd:flv","sd:flv","source:hls","sd:hls","fhd:hls","audio_only:flv"]
renditions.selected quality:fhd protocol:flv
segment.captured bytes:20265562   ← ghi thật, ~20MB
session.stopped parts:1 → finalize.completed
```
`source` chỉ có ở HLS; FLV có ở fhd/sd/audio_only → logic mới chọn đúng `fhd:flv`. Đã kiểm chứng chạy tốt trên **cả máy nhà lẫn Codespaces (IP datacenter)**.

### Cảnh báo Redis `Memory overcommit must be enabled!`
Vô hại. Là tham số kernel host. Fix: `sudo sysctl -w vm.overcommit_memory=1` (+ `/etc/sysctl.conf`), hoặc thêm init-container privileged trong compose (xem hướng dẫn kèm theo). Trên Codespaces có thể bỏ qua.

### `Network streamkeeper_default Resource is still in use`
Do còn sót container tạm `streamkeeper-api-run-*` từ `docker compose run` (không kèm `--rm`). Dọn:
```bash
docker rm -f $(docker ps -aq --filter "name=streamkeeper")
docker network rm streamkeeper_default
# hoặc gọn:
docker compose down -v --remove-orphans
```
Tránh tái diễn: luôn dùng `--rm` với `run`, hoặc dùng `exec` khi stack đang chạy.

### `docker compose run` sinh thêm container redis/postgres/migrate
**Không phải lỗi.** `api` khai báo `depends_on` nên Compose bật/kiểm tra các dịch vụ phụ thuộc trước khi chạy lệnh một lần. Muốn tránh: dùng `docker compose exec api ...` khi stack đang chạy.

### Mất API key sau khi chạy `down -v`
`down -v` xóa volume `pgdata` → DB reset → user & key cũ mất. Phải tạo lại user (sẽ có key mới). Muốn giữ dữ liệu: dùng `docker compose stop/start` hoặc `down` (không `-v`).

### Cảnh báo `DeprecationWarning: Call to deprecated close. (Use aclose() instead)`
Vô hại, chỉ là cảnh báo của thư viện redis ở `recorder_worker/main.py`. Có thể đổi `await redis.aclose()` → `await redis.aclose()` để tắt, nhưng không bắt buộc.

---

## 13. Ghi chú pháp lý

StreamKeeper là công cụ **không chính thức**, **không liên kết** với TikTok hay bất kỳ nền tảng nào. Được thiết kế để lưu trữ/backup các buổi phát công khai cho mục đích cá nhân, không nhằm truy cập nội dung riêng tư/hạn chế hay vượt kiểm soát truy cập.

**Trách nhiệm người vận hành:** ToS của TikTok hạn chế truy cập tự động phi chính thức và nền tảng có phòng vệ chống bot. Bạn **chịu trách nhiệm hoàn toàn** trong việc tuân thủ ToS của từng nền tảng và luật pháp nơi bạn ở (bản quyền, quyền riêng tư, bảo vệ dữ liệu). **Chỉ ghi nội dung bạn được phép ghi.**

Chi tiết xem `NOTICE.md`.

---

*Tài liệu này mô tả trạng thái hệ thống tại thời điểm biên soạn. Khi thay đổi cấu hình/mã nguồn, hãy cập nhật lại các mục tương ứng.*

<div align="center">

  <img src="frontend/public/logo-icon.svg" alt="StreamKeeper" width="96" />

  # StreamKeeper

  **Never miss a broadcast.**

  Hệ thống tự động phát hiện và ghi hình livestream đa nền tảng (**TikTok-first**) với **Native Rust Transmuxer**, **Distributed Rust Edge Workers**, **Cloudflare Edge BFF** (R2 / KV / Queues / Cron) và dashboard realtime song ngữ **Việt Nam / English**.

  [![Build & Deploy VPS](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy.yml/badge.svg)](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy.yml)
  [![Deploy FE Cloudflare](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy-cloudflare.yml/badge.svg)](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy-cloudflare.yml)
  [![Rust Edge Worker](https://github.com/daihoangphuc/streamkeeper/actions/workflows/edge-worker.yml/badge.svg)](https://github.com/daihoangphuc/streamkeeper/actions/workflows/edge-worker.yml)
  [![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=daihoangphuc_streamkeeper&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=daihoangphuc_streamkeeper)
  [![Stars](https://img.shields.io/github/stars/daihoangphuc/streamkeeper?style=social)](https://github.com/daihoangphuc/streamkeeper/stargazers)

  ![Python](https://img.shields.io/badge/Python-3.13%2B-3776AB?logo=python&logoColor=white)
  ![FastAPI](https://img.shields.io/badge/FastAPI-0.115%2B-009485?logo=fastapi&logoColor=white)
  ![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
  ![Rust](https://img.shields.io/badge/Rust-Pingora%20%7C%20Transmuxer%20%7C%20Edge-DEA584?logo=rust&logoColor=white)
  ![Cloudflare](https://img.shields.io/badge/Cloudflare-Workers%20%7C%20R2%20%7C%20KV%20%7C%20Queues-F38020?logo=cloudflare&logoColor=white)
  ![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
  ![i18n](https://img.shields.io/badge/i18n-VI%20%2F%20EN-blueviolet)

  <p>
    <a href="#-screenshots">🖼️ Screenshots</a> ·
    <a href="#-quick-start">🚀 Quick Start</a> ·
    <a href="#-architecture">🏗️ Architecture</a> ·
    <a href="#-distributed-edge-nodes">🌐 Edge Nodes</a> ·
    <a href="#-deployment--cicd">🚢 Deployment</a> ·
    <a href="#-documentation">📚 Docs</a>
  </p>

</div>

---

## ✨ Features

| | Tính năng | Mô tả |
| :---: | :--- | :--- |
| 🎯 | **TikTok-first, kiến trúc Adapter** | Mỗi nền tảng là một adapter module trong `backend/packages/adapters/` gắn với bảng `platforms` — mở rộng nền tảng mới không đụng vào core. Kèm **Discovery**, **Proxies & Anti-Bot** và captcha solver. |
| 🦀 | **Native Rust Transmuxer (`transmuxer/`)** | Engine ghi hình FLV/HLS → MPEG-TS/HLS viết bằng **100% safe Rust** (`#![forbid(unsafe_code)]`), chạy daemon dùng chung tốn chỉ **~2–4 MiB RAM/luồng** (thay vì ~35–45 MiB/tiến trình FFmpeg). Bật qua `RECORDER_ENGINE=auto` (mặc định), tự fallback về FFmpeg khi gặp codec đặc thù. |
| 🌐 | **Distributed Rust Edge Workers (`edge-worker/`)** | Binary agent độc lập `v2.0.0-rust` tích hợp sẵn `transmuxer/`, tốn **~4–15 MiB RAM**, giao tiếp qua Node API với scoped token (`x-node-auth`). Hỗ trợ triển khai 3 chế độ ngay trên `/nodes`: **Docker multi-arch**, **1-Shot Linux SSH (`install-edge.sh` + CLI `sk-edge`)**, và **PaaS** (Northflank / Railway / Render) kèm auto-redeploy đa tài khoản qua `ENV_NORTHFLANK`. |
| ⚡ | **Cloudflare Edge Stack** | Frontend chạy trên **Cloudflare Workers Static Assets + Edge BFF** (`frontend/worker*.ts`): Google OAuth 2.0 PKCE + cookie `HttpOnly` AES-256-GCM, Turnstile, **R2 Edge Media** (serve thumbnail/storyboard/hot HLS segments $0 egress), **Workers KV** (`SK_EDGE_STATE` cho logout tức thời, banlist email & Cron Uptime), **Cloudflare Queues** (hứng webhook Polar.sh tự retry khi VPS restart) và **TikTok Edge Resolver** (`cloudflare/tiktok-resolver/`) 100k req/ngày miễn phí. |
| ☁️ | **Lưu trữ lai & Zero Vendor Lock-in** | Telegram cold storage (chunked, deduplicated) + **Cloudflare R2 Hot-Tier** (thumbnail, storyboard, 2 segment đầu, Direct-to-R2 export vượt giới hạn 100 MB Tunnel) + **S3-Compatible BYOS Archive** (Cloudflare R2 / Backblaze B2 / AWS S3 cá nhân, mã hoá Fernet & bảo vệ SSRF). |
| 🛡️ | **Sao lưu 3-2-1, Litestream & DR Drill** | Tự động backup SQLite lên **R2 + Backblaze B2** (không bị chặn trần 18 MB), tự dọn rác DB theo TTL, hỗ trợ overlay **Litestream 60s RPO** (`docker-compose.litestream.yml`) và workflow **Weekly SQLite Backup DR Drill** kiểm tra toàn vẹn tự động mỗi Chủ Nhật. |
| 🎬 | **Zero-Server Client MP4 Remux, Storyboard & PWA** | Ghép HLS → Fragmented MP4 (`fMP4`) trực tiếp trên trình duyệt (0% CPU/RAM VPS, stream xuống đĩa qua File System Access API, tự fallback về FFmpeg server), tua nhanh xem trước bằng storyboard sprite và hỗ trợ **Installable PWA**. |
| 💳 | **Multi-User & Polar.sh Billing** | Phân quyền `admin` / `user` với 2 giao diện riêng biệt (`PublicPageShell` cho khách/user thường & Admin console có sidebar), tích hợp **Polar.sh** có cờ rollout từng giai đoạn (`BILLING_MODE=hidden\|beta\|enabled`), gộp/khoá tài khoản và hoàn tiền từ `/dashboard`. |
| 🔔 | **Thông báo chuẩn mở** | Tự động định dạng webhook cho **Discord** (Rich Embeds), **Slack** (Block Kit), **ntfy** (`ntfy.sh` / `?format=ntfy`) và HTTPS JSON kèm HMAC-SHA256 + nút gửi thử 1 chạm. |
| 🪶 | **Pingora Edge Gateway (Rust)** | `gateway/` (service `caddy`, non-root UID 10001) verify chữ ký HMAC in-process, phục vụ `Range` 206 từ đĩa `tg_cache`, enforce rate/upload limit, proxy `/api` và SSE không buffer — tối ưu cho **VPS 2 vCPU / 1 GB RAM**. |
| 📊 | **Dashboard Realtime & Song ngữ VI/EN** | React 19 + TanStack Router/Query + Tailwind v4, SSE live events, biểu đồ dung lượng lưu trữ, trang `/system` cho admin (CPU/RAM/disk/DB/heartbeat, settings mask secret, error log & live log stream). |

### How it works

1. **Detect** — Live poller gọi `check_live` qua adapter (ưu tiên **Cloudflare TikTok Edge Resolver** để không đốt IP VPS).
2. **Claim & Record** — Unified worker trên Master hoặc **Distributed Rust Edge Worker** (`/nodes`) nhận session, kéo FLV/HLS qua **Native Rust Transmuxer** (tự fallback về FFmpeg khi cần) và cắt segment `.ts`.
3. **Post-process & Store** — Finalize metadata, tạo thumbnail/storyboard, đẩy hot assets lên **Cloudflare R2**, lưu dài hạn lên **Telegram** (chunked, deduplicated) hoặc **S3 BYOS** của user.
4. **Playback & Export** — Client xem HLS trực tiếp qua **R2 Edge Media** / **Pingora Gateway** (verify HMAC in-process) và ghép xuất MP4 ngay trên trình duyệt bằng **Client MP4 Remuxer** (hoặc server/distributed export).

---

## 🖼️ Screenshots

Giao diện hỗ trợ đầy đủ **Dark mode & Light mode**, tách riêng **Public/User Workspace** (thanh điều hướng ngang gọn nhẹ) và **Admin Console** (sidebar quản trị đầy đủ):

| Admin Overview — Dark Mode | Admin Overview — Light Mode |
| :---: | :---: |
| ![Admin Overview Dark](docs/screenshots/admin-dashboard-dark.webp) | ![Admin Overview Light](docs/screenshots/admin-dashboard-light.webp) |

| Public Landing Page (Light) | User Recordings Library (Light) |
| :---: | :---: |
| ![Public Landing Light](docs/screenshots/landing-light.webp) | ![User Recordings Light](docs/screenshots/user-recordings-light.webp) |

| Online Playback & MP4 Export (Dark) | Distributed Edge Nodes Fleet (Dark) |
| :---: | :---: |
| ![Recording Player Dark](docs/screenshots/user-player-dark.webp) | ![Edge Nodes Dark](docs/screenshots/admin-nodes-dark.webp) |

---

## 🏗️ Architecture

```mermaid
flowchart LR
    Client["Browser / Installable PWA"] -->|"HTTPS + OAuth PKCE / API Key"| CF["Cloudflare Workers Edge (SPA · BFF · R2 · KV · Queues · Cron)"]
    CF -->|"Signed /media/* hit"| R2[("Cloudflare R2 (Hot Assets & Backups)")]
    CF -->|"Tunnel -> /api/* + SSE"| Gateway["Pingora Gateway (Rust: HMAC · Range 206 · Rate Limit)"]
    Gateway --> API["FastAPI API (Python 3.13)"]
    API --> DB[("SQLite WAL")]

    Poller["Live Poller"] -->|"check_live"| Resolver["CF Worker: tiktok-resolver (Edge Cache + stream_urls)"]
    Resolver --> Platform["Platform Webcast API"]
    Poller --> DB

    DB -->|"claim session"| MasterW["Master Unified Worker"]
    MasterW -->|"UDS / TCP"| Transmux["Rust Transmuxer Daemon (fallback: FFmpeg)"]
    Transmux -->|"pull FLV/HLS"| Platform

    EdgeNode["Distributed Rust Edge Workers (Docker · Linux SSH · Northflank)"] -->|"Node API (x-node-auth)"| Gateway
    EdgeNode -->|"embedded Rust transmuxer"| Platform

    MasterW -->|"chunked archive"| TG["Telegram / S3 BYOS"]
    MasterW -->|"hot tier + 3-2-1 backup"| R2
    MasterW -->|"secondary backup"| B2[("Backblaze B2")]
    Gateway -->|"cache hit"| Cache[("tg_cache volume")]
```

```text
streamkeeper/
├── backend/       # FastAPI REST API, live poller, unified worker, SQLite/Alembic (Python 3.13 + uv)
├── transmuxer/    # Native Rust FLV/HLS -> MPEG-TS/HLS transmuxer crate & daemon (#![forbid(unsafe_code)])
├── edge-worker/   # Standalone Rust Edge Worker agent v2.0.0-rust (embeds transmuxer/, Docker/SSH/PaaS)
├── gateway/       # Cloudflare Pingora HTTP edge gateway (Rust, service `caddy` trong Compose)
├── frontend/      # React 19 + Vite SPA + Cloudflare Worker Edge BFF (worker*.ts, wrangler.jsonc)
├── cloudflare/    # Dedicated Cloudflare Workers (tiktok-resolver/ edge live & stream_urls resolver)
├── docker/        # Multi-stage Dockerfiles, SQLite Compose overlays (prod, staging, litestream)
├── docs/          # RUNBOOK, DEPLOY_CHECKLIST, CLOUDFLARE_EDGE_SETUP, SUSTAINABILITY_GUIDE & archive/
├── scripts/       # Ops scripts (healthcheck, measure, loadtest, swap, check_tg, DR verify, CF setup)
└── .github/       # 5 GitHub Actions workflows (VPS deploy, CF FE deploy, Edge Worker, DR drill, cleanup)
```

- **`backend/`** — REST API stateless, live poller, recorder/post-process workers, billing Polar.sh, S3 BYOS, Telegram/R2 storage. Xem [`backend/README.md`](backend/README.md).
- **`transmuxer/`** — Thư viện + daemon Rust transmuxer siêu nhẹ (~2–4 MiB/luồng), dùng chung cho cả Master VPS lẫn Edge Worker.
- **`edge-worker/`** — Binary Edge Worker độc lập (`streamkeeper-edge-worker`), chạy phân tán nhiều vùng địa lý, kèm mẫu auto-redeploy [`edge-worker/northflank.env.example`](edge-worker/northflank.env.example). Xem [`edge-worker/README.md`](edge-worker/README.md).
- **`gateway/`** — Service `caddy` trong Compose: verify HMAC in-process, `Range` 206 từ `tg_cache`, edge rate/upload limit, proxy `/api` + SSE.
- **`frontend/`** — React 19 SPA (clean DAG 0-cycle) + Cloudflare Worker Edge BFF (`worker.ts`, `worker-bff.ts`, `worker-r2.ts`, `worker-billing-queue.ts`, `worker-uptime.ts`) + installer 1 chạm [`frontend/public/install-edge.sh`](frontend/public/install-edge.sh). Xem [`frontend/README.md`](frontend/README.md).
- **`cloudflare/tiktok-resolver/`** — Cloudflare Worker Free kiểm tra live và giải mã `stream_urls` TikTok tại Edge. Xem [`cloudflare/tiktok-resolver/README.md`](cloudflare/tiktok-resolver/README.md).

---

## 🚀 Quick Start

> [!WARNING]
> Các lệnh dưới đây dành cho **máy local (Docker Desktop)**. Trên VPS production phải truyền **cả hai** file compose — xem mục [Deployment](#-deployment--cicd).

**Yêu cầu:** Docker Desktop. Tạo `docker/.env` (tham khảo [`docker/.env.example`](docker/.env.example)) trước khi chạy — stack SQLite sẽ không khởi động nếu thiếu:

```dotenv
SECRET_KEY=<random-string-32-chars+>
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_CHAT_ID=<your chat or channel id>
```

> [!NOTE]
> Stack SQLite mặc định dùng `STORAGE_BACKEND=telegram` (kèm tuỳ chọn R2 Hot-Tier / S3 BYOS) và `RECORDER_ENGINE=auto` (ưu tiên Native Rust Transmuxer, tự fallback về FFmpeg).

```bash
docker compose -f docker/docker-compose.sqlite.yml up --build -d
```

Lệnh này build `backend` (kèm `streamkeeper-transmuxer`) và `frontend`/Pingora gateway, rồi khởi động `sqlite-bootstrap`, `api`, `worker`, `telegram-bot-api` và `caddy` (non-root UID 10001).

Mở dashboard tại **http://localhost:8080**.

Tạo user + API key lần đầu:

```bash
docker compose -f docker/docker-compose.sqlite.yml exec api python -m apps.bootstrap create-user admin@example.com
```

Thêm target đầu tiên:

```bash
curl -X POST http://localhost:8080/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

**Lệnh Docker hữu ích:**

```bash
docker compose -f docker/docker-compose.sqlite.yml logs -f              # tail tất cả log
docker compose -f docker/docker-compose.sqlite.yml logs -f worker       # chỉ worker
docker compose -f docker/docker-compose.sqlite.yml down                 # dừng stack
docker compose -f docker/docker-compose.sqlite.yml up -d --build api    # rebuild riêng API
```

---

## 💻 Local Development (không dùng Docker)

### 1. Environment variables

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

### 2. Backend (Python 3.13+ & `uv`)

```bash
cd backend
uv sync --locked --extra dev

# Windows (PowerShell):
$env:ENV = "development"
$env:SECRET_KEY = "nhap-mot-key-ngau-nhien-du-32-ky-tu"
$env:DATABASE_URL = "sqlite+aiosqlite:///./streamkeeper.db"
$env:STORAGE_BACKEND = "local"
$env:REDIS_URL = ""

# Linux/macOS (Bash):
# export ENV="development"
# export SECRET_KEY="nhap-mot-key-ngau-nhien-du-32-ky-tu"
# export DATABASE_URL="sqlite+aiosqlite:///./streamkeeper.db"
# export STORAGE_BACKEND="local"
# export REDIS_URL=""

uv run python -m apps.bootstrap init-sqlite
uv run python -m apps.bootstrap create-user admin@example.com   # lưu API Key in ra
uv run uvicorn apps.api.main:app --reload --port 9000
```

### 3. Frontend (Node.js 22+)

```bash
cd frontend
npm ci
npm run dev          # tự động sinh route tree qua @tanstack/router-plugin & proxy /api -> :9000
```

Các lệnh kiểm tra chất lượng frontend:

```bash
npm run typecheck    # tsc --noEmit
npm run lint         # eslint .
npm test             # 8 bộ regression test (i18n, player, BFF, R2, MP4 remux, a11y, edge installer)
npm run build        # vite build
npm run generate:api # sinh lại src/lib/api-schema.gen.ts khi openapi.json thay đổi
```

### 4. Rust crates (`transmuxer/`, `edge-worker/`, `gateway/`)

```bash
cargo test --manifest-path transmuxer/Cargo.toml --locked
cargo test --manifest-path edge-worker/Cargo.toml --locked
cargo test --manifest-path gateway/Cargo.toml --locked
```

---

## 🌐 Distributed Edge Nodes

Trang quản trị **`/nodes`** (Admin) cho phép cấp phát token (`WORKER_AUTH_TOKEN`), theo dõi CPU/RAM/Disk/slots realtime, xoay token/thu hồi node và cung cấp sẵn 3 cách triển khai **Rust Edge Worker (`v2.0.0-rust`)**:

1. **Docker (VPS / Cloud / ARM64):** Kéo thẳng image multi-arch (`linux/amd64`, `linux/arm64`) từ GHCR:
   `ghcr.io/daihoangphuc/streamkeeper/streamkeeper-edge-worker:latest` (tích hợp sẵn static FFmpeg 8.0.1, chạy non-root UID 10001).
2. **Linux SSH / Container 1-Shot (`install-edge.sh`):** Không cần root, apt hay Docker — phù hợp VPS Linux, LXC, Pterodactyl/proot. Tự kéo static binary có xác thực SHA-256 từ GHCR OCI / GitHub Releases và cài sẵn CLI quản lý:
   ```bash
   sk-edge status | sk-edge logs | sk-edge restart | sk-edge stop
   ```
3. **PaaS (Northflank / Railway / Render):** Copy khối biến môi trường chuẩn từ tab **PaaS** trên `/nodes` (tối ưu `CLAIM_POLL_INTERVAL=12`, `RECORDER_ENGINE=auto`). Với **Northflank**, cấu hình thêm 1 GitHub Secret `ENV_NORTHFLANK` theo mẫu [`edge-worker/northflank.env.example`](edge-worker/northflank.env.example) để CI tự động redeploy hàng loạt nhiều tài khoản/service mỗi khi `edge-worker/` hoặc `transmuxer/` có bản mới.

---

## 🚢 Deployment & CI/CD

StreamKeeper tách riêng luồng triển khai **Backend/VPS**, **Frontend/Cloudflare Edge** và **Distributed Edge Worker**, tối ưu cho **VPS 2 vCPU / 1 GB RAM** (VPS không biên dịch code).

### GitHub Actions Workflows & Quality Gate

| Workflow | Trigger | Nhiệm vụ chính |
| :--- | :--- | :--- |
| [Build & Deploy to VPS](.github/workflows/deploy.yml) | Push `main` / PR / Manual | Chạy quality gate (`backend_quality`, `frontend_quality`, `gateway_quality`), build + Trivy scan 2 image GHCR (`streamkeeper-backend`, `streamkeeper-caddy`), deploy SSH/SCP lên VPS kèm auto-backup SQLite & auto-rollback nếu smoke test lỗi. |
| [Deploy FE to Cloudflare Workers](.github/workflows/deploy-cloudflare.yml) | Push `main` (`frontend/**`) / Manual | Chạy dependency audit, lint, typecheck, `npm test`, build SPA và deploy `streamkeeper-console` (Static Assets + Edge BFF + R2/KV/Queues/Cron) lên Cloudflare Workers. |
| [Build & Verify Rust Edge Worker](.github/workflows/edge-worker.yml) | Push `main` / PR (`edge-worker/**`, `transmuxer/**`) | Chạy `fmt`, `clippy -D warnings -D clippy::perf`, `cargo test`, `cargo audit`, build release binary `linux-amd64` + `linux-arm64` (GitHub Releases), push Docker image GHCR (Trivy scan) và tự redeploy Northflank qua `ENV_NORTHFLANK`. |
| [Weekly SQLite Backup DR Drill](.github/workflows/backup-dr-drill.yml) | Chủ Nhật `03:17 UTC` / Manual | Tự chạy self-test và tải kiểm chứng toàn vẹn bản `.db.gz` mới nhất trên **Cloudflare R2** và **Backblaze B2**, cảnh báo Telegram nếu lỗi hoặc quá hạn. |
| [Docker Image Cleanup (VPS)](.github/workflows/docker-cleanup.yml) | Hàng ngày `03:17 UTC` / Manual | Dọn image cũ trên VPS giữ lại tag đang chạy + `last-good` + `latest` để không đầy đĩa. |
| **SonarQube Cloud** | Tự động trên `main` / PR | Quét Security & Reliability Quality Gate toàn repo theo [`sonar-project.properties`](sonar-project.properties). |

### GitHub Secrets & Variables

Cấu hình tại **Settings → Secrets and variables → Actions** (và Environments `production` / `staging` / `cloudflare`):

| Tên | Phạm vi | Mô tả |
| :--- | :--- | :--- |
| `VPS_HOST`, `VPS_USER`, `VPS_KEY`, `VPS_SSH_FINGERPRINT` | Environment (`production`/`staging`) | Thông tin SSH & host fingerprint để deploy và dọn image trên VPS. |
| `ENV_DOCKER` | Environment (`production`/`staging`) | Nội dung `docker/.env` (bắt buộc `SECRET_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`; tuỳ chọn `RECORDER_ENGINE`, `R2_*`, `B2_*`, `TIKTOK_WORKER_RESOLVER_*`, `POLAR_*`, `DB_PRUNE_*`, `RETENTION_DAYS`). |
| `ENV_BACKEND`, `ENV_FRONTEND` | *(Tuỳ chọn)* | Override file `.env` riêng nếu cần. |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Environment `cloudflare` | Deploy SPA + Edge BFF Worker `streamkeeper-console`. |
| `CF_ORIGIN_URL`, `VITE_NODE_API_URL` *(Variables)* | Environment `cloudflare` | Origin HTTPS của VPS qua Cloudflare Tunnel (ví dụ `https://origin.example.com`) dùng cho Edge BFF proxy và cấu hình `MASTER_API_URL` trên `/nodes`. |
| `ENV_NORTHFLANK` | Repository Secret *(tuỳ chọn)* | Danh sách nhiều dòng `project_id\|service1,service2\|api_token` để `edge-worker.yml` tự redeploy các node Northflank. |
| `R2_*`, `B2_*`, `UPTIME_TELEGRAM_BOT_TOKEN`, `UPTIME_TELEGRAM_CHAT_ID` | Repository Secrets *(tuỳ chọn)* | Dùng cho workflow **Weekly SQLite Backup DR Drill** và cảnh báo sự cố. |

> [!NOTE]
> Xác thực GHCR dùng sẵn `GITHUB_TOKEN` của GitHub Actions — không cần tạo PAT riêng.

### Vận hành & Rollback trên VPS

> [!IMPORTANT]
> Trên VPS luôn truyền **cả hai** file compose vì file prod đổi project name thành `streamkeeper` (tránh báo `service "api" is not running`).

```bash
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"

$COMPOSE ps                                                        # trạng thái container
$COMPOSE logs -f worker | grep -E "finalize|upload_progress|locked"
$COMPOSE exec api python -m apps.bootstrap create-user admin@example.com
$COMPOSE exec api python -m apps.bootstrap list-users
$COMPOSE exec api python -m apps.bootstrap restore-backup /path/to/backup.db.gz
$COMPOSE restart api worker
```

- **Litestream 60s RPO (tuỳ chọn):** gộp thêm `-f docker/docker-compose.litestream.yml` (cấu hình trong [`docker/litestream.yml`](docker/litestream.yml)).
- **Port & TLS:** Pingora gateway (`caddy`) mặc định chỉ lắng nghe loopback `127.0.0.1:8080:80` (staging: `127.0.0.1:8088:80`) phía sau Cloudflare Tunnel hoặc reverse proxy TLS. Không mở port `8081` (`telegram-bot-api`) ra ngoài.
- **Rollback thủ công:** **Actions** → **Build & Deploy to VPS** → **Run workflow** → chọn `environment` và nhập commit SHA vào `rollback_tag`. Chi tiết xem [`docs/RUNBOOK.md`](docs/RUNBOOK.md).

**Ops scripts (`scripts/`):**

```bash
bash scripts/healthcheck.sh                                          # sanity check one-shot
API_KEY=sk_... BASE_URL=http://127.0.0.1:8080 bash scripts/loadtest.sh
bash scripts/measure.sh before && bash scripts/measure.sh after      # đo RAM/CPU/disk trước & sau
$COMPOSE exec -T api python - < scripts/check_tg.py                  # thống kê dung lượng trên Telegram
sudo bash scripts/setup_vps_swap.sh                                  # cấu hình zram + swap cho VPS 1GB
python scripts/rehearse_rollback.py                                  # diễn tập rollback SQLite
python scripts/verify_sqlite_backup.py --self-test                   # kiểm chứng DR backup SQLite
python scripts/cloudflare_setup.py --admin-emails you@example.com    # dry-run WAF, KV & R2 Lifecycle
python scripts/count_requests.py                                     # thống kê lượng request từ log
```

---

## 📚 Documentation

- [Cloudflare Edge & Free-Tier Setup](docs/CLOUDFLARE_EDGE_SETUP.md)
- [Sustainability Guide (3-2-1 Backup, Litestream, S3 BYOS, Edge & PWA)](docs/SUSTAINABILITY_GUIDE.md)
- [Operations & Incident Runbook](docs/RUNBOOK.md)
- [Deploy Checklist](docs/DEPLOY_CHECKLIST.md)
- [Rust Edge Worker Guide](edge-worker/README.md) · [Northflank Auto-Deploy Template](edge-worker/northflank.env.example)
- [Cloudflare TikTok Edge Resolver](cloudflare/tiktok-resolver/README.md)
- [Backend Guide](backend/README.md) · [API Documentation](backend/BACKEND_API_DOCUMENTATION.md) · [Operations](backend/OPERATIONS.md)
- [Adapter Guide](backend/ADAPTER_GUIDE.md) · [Tài liệu tiếng Việt](backend/DOCUMENTATION_VI.md)
- [Frontend Guide](frontend/README.md) · [Design System](frontend/DESIGN_SYSTEM.md)
- [NOTICE / Third-party References](backend/NOTICE.md)
- [Historical Audits (archive)](docs/archive/)

Mọi file secret (`docker/.env`, `backend/.env`, `frontend/.env`) đều nằm trong `.gitignore` và không bao giờ được commit.

---

## 🤝 Contributing

1. Fork repo và tạo branch (`feat/...`, `fix/...`).
2. Chạy đầy đủ quality gate trước khi mở PR:
   - **Backend:** `uv run --directory backend ruff check .` và `uv run --directory backend pytest -q`
   - **Frontend:** `cd frontend && npm run typecheck && npm run lint && npm test`
   - **Rust:** `cargo clippy --locked --all-targets -- -D warnings -D clippy::perf` và `cargo test --locked` cho `transmuxer/`, `edge-worker/`, `gateway/`
3. Giữ DAG frontend **0 import cycle** và tách component ra khỏi route file.
4. Mô tả rõ thay đổi & kiểm chứng trong PR — CI và SonarQube Cloud sẽ tự chạy kiểm tra bảo mật, dependency audit và container scan.

---

## ⚠️ Disclaimer

StreamKeeper là dự án **không chính thức**, không liên kết hay được bảo trợ bởi TikTok hoặc bất kỳ nền tảng phát sóng nào khác. Người vận hành **tự chịu trách nhiệm** tuân thủ điều khoản dịch vụ (ToS) của từng nền tảng và pháp luật hiện hành (bản quyền, quyền riêng tư, bảo vệ dữ liệu). Chỉ ghi hình nội dung bạn được phép ghi.

Chi tiết: [`backend/NOTICE.md`](backend/NOTICE.md). Repo hiện chưa có file `LICENSE` chính thức — liên hệ maintainer nếu cần làm rõ điều khoản sử dụng.

---

<div align="center">

**StreamKeeper** · *Never miss a broadcast.*

</div>

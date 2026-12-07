<div align="center">

  <img src="frontend/public/logo-icon.svg" alt="StreamKeeper" width="96" />

  # StreamKeeper

  **Never miss a broadcast.**

  Multi-platform live-stream auto-recorder (TikTok-first) với dashboard realtime.
  Tự động phát hiện target going live, ghi hình, xử lý file và lưu trữ lên
  Telegram (chunked, deduplicated) hoặc đĩa local. Giao diện **English / Việt Nam**.

  [![CI / Deploy](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy.yml/badge.svg)](https://github.com/daihoangphuc/streamkeeper/actions/workflows/deploy.yml)
  [![Stars](https://img.shields.io/github/stars/daihoangphuc/streamkeeper?style=social)](https://github.com/daihoangphuc/streamkeeper/stargazers)
  ![Python](https://img.shields.io/badge/Python-3.13%2B-3776AB?logo=python&logoColor=white)
  ![FastAPI](https://img.shields.io/badge/FastAPI-0.115%2B-009485?logo=fastapi&logoColor=white)
  ![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
  ![Rust](https://img.shields.io/badge/Rust-Pingora-DEA584?logo=rust&logoColor=white)
  ![Docker](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
  ![i18n](https://img.shields.io/badge/i18n-EN%20%2F%20VI-blueviolet)

  <p>
    <a href="#-quick-start">🚀 Quick Start</a> ·
    <a href="#-architecture">🏗️ Architecture</a> ·
    <a href="#-deployment--vps">🚢 Deployment</a> ·
    <a href="#-documentation">📚 Docs</a>
  </p>

</div>

---

## ✨ Features

| | Tính năng | Mô tả |
| :---: | :--- | :--- |
| 🎯 | **TikTok-first, dễ mở rộng** | Mỗi nền tảng là một adapter module + một dòng trong bảng `platforms` — thêm platform không đụng vào phần còn lại. |
| 🔴 | **Phát hiện live & tự ghi hình** | Poller kiểm tra định kỳ, unified worker claim session, spawn và giám sát FFmpeg. Tự phục hồi session mồ côi sau restart. |
| 🎞️ | **Post-processing pipeline** | HLS/FLV → finalize metadata, retention, backup, alerting và reconciliation — tất cả trong một tiến trình async. |
| ☁️ | **Lưu trữ lai bền vững & Zero Vendor Lock-in** | Telegram cold storage (chunked, deduplicated) + **Cloudflare R2 Hot-Tier** (thumbnail, 2 segment HLS đầu, Direct-to-R2 export vượt giới hạn 100 MB Tunnel) + **S3-Compatible BYOS Archive** (Cloudflare R2 / Backblaze B2 / AWS S3 cá nhân, mã hoá Fernet & bảo vệ SSRF). |
| 🛡️ | **Sao lưu 3-2-1, Litestream & DR Drill** | Tự động backup SQLite độc lập lên **R2 + Backblaze B2** (không bị chặn trần 18 MB), tự dọn rác DB theo TTL, hỗ trợ **Litestream 60s RPO** (`48 MB` RAM) và **GitHub Actions DR Drill** kiểm tra toàn vẹn mỗi tuần. |
| ⚡ | **Zero-Server Client MP4 Remux & PWA** | Ghép HLS → Fragmented MP4 (`fMP4`) trực tiếp trên trình duyệt (0% CPU/RAM VPS, stream xuống đĩa qua File System Access API, tự fallback về FFmpeg server), đi kèm ứng dụng web cài đặt được (**Installable PWA**). |
| 🔔 | **Thông báo chuẩn mở** | Tự động định dạng webhook cho **Discord** (Rich Embeds), **Slack** (Block Kit), **ntfy** (`ntfy.sh` / `?format=ntfy`) và HTTPS JSON kèm HMAC-SHA256 + nút **Gửi thử** 1 chạm. |
| 📊 | **Dashboard realtime** | React 19 + TanStack Router/Query + Tailwind v4, SSE logs, chart overview. Trang **System** cho owner/admin: CPU/RAM/disk/DB/heartbeat, settings (secret bị mask), errors và live log stream. |
| 🔐 | **Dual-Auth & Durable Edge State** | Google OIDC (RS256 JWKS qua Cloudflare Worker Edge BFF PKCE) song song API key `sk_...` (SHA-256), thu hồi phiên tức thời & banlist email tại Edge qua **Workers KV** (`SK_EDGE_STATE`) và Cron Uptime chống spam lưu bền vững (KV / R2 fallback). |
| 🪶 | **Edge gateway siêu nhẹ** | Rust + Cloudflare Pingora, chạy non-root (UID 10001), phục vụ SPA nén sẵn, verify HMAC in-process, enforce rate/upload limit, proxy `/api` và SSE không buffer. Tối ưu cho **VPS 1 GB RAM**. |
| 🌐 | **Song ngữ EN/VI** | Chọn theo `?lang=en` / `?lang=vi`, header `Accept-Language` hoặc biến `DEFAULT_LANGUAGE`. |

### How it works

1. **Detect** — poller gọi `check_live` qua adapter của từng nền tảng.
2. **Record** — worker claim session, FFmpeg kéo stream FLV/HLS về volume `scratch`.
3. **Post-process** — finalize, cập nhật DB, áp retention/backup.
4. **Store** — file được upload chunked lên Telegram (hoặc đĩa local tuỳ cấu hình).
5. **Playback** — gateway xác thực chữ ký HMAC và stream trực tiếp từ cache `tg_cache`.

---

## 🏗️ Architecture

```mermaid
flowchart LR
    Client["Dashboard / API client"] -->|"REST + Google OIDC / API key + SSE"| Gateway["Pingora Edge Gateway (Rust) + SPA"]
    Gateway --> API["API (FastAPI)"]
    API --> DB[("SQLite WAL")]
    Poller["Live poller"] -->|"check_live"| Platform["Platform webcast API"]
    Poller --> DB
    DB -->|"session claim"| Worker["Unified worker"]
    Worker -->|"spawn + supervise"| FF["FFmpeg"]
    FF -->|"pull FLV / HLS"| Platform
    Worker -->|"HLS segments"| Scratch[("scratch volume")]
    Worker -->|"chunked upload"| TG["Telegram archive"]
    Gateway -->|"HMAC verify + cache hit"| Cache[("tg_cache volume")]
    TG -->|"cache miss"| API
    Worker --> DB
```

```text
streamkeeper/
├── backend/     # FastAPI API + unified worker (Python 3.13)
├── edge-worker/ # Standalone distributed Edge Worker binary (Rust)
├── frontend/    # React 19 + Vite SPA (TanStack Router/Query, clean DAG 0-cycle)
├── gateway/     # Cloudflare Pingora HTTP-only edge gateway (Rust)
├── docker/      # SQLite Compose stack, Dockerfiles
├── docs/        # RUNBOOK, DEPLOY_CHECKLIST & archive/ (historical audits)
└── scripts/     # Ops scripts (healthcheck, measure, loadtest, swap, check_tg, rollback)
```

- **`backend/`** — REST API stateless, live poller, recorder workers, post-processing. Xem [`backend/README.md`](backend/README.md).
- **`edge-worker/`** — binary Edge Worker độc lập viết bằng 100% safe Rust (`streamkeeper-edge-worker`), chạy phân tán qua Node API. Xem [`edge-worker/README.md`](edge-worker/README.md).
- **`frontend/`** — SPA giao tiếp same-origin qua Bearer API key (Pingora gateway ở production, Vite dev server ở local).
- **`gateway/`** — service `caddy` trong Compose: SPA nén sẵn, HMAC media in-process, `Range` 206 từ disk, edge rate/upload limit, reverse-proxy `/api` + SSE.
- **`docker/`** — multi-stage images cho backend và gateway+SPA, kèm SQLite compose stack.
- **`scripts/`** — tiện ích vận hành VPS và đo hiệu năng.

---

## 🚀 Quick Start

> [!WARNING]
> Các lệnh dưới đây dành cho **máy local (Docker Desktop)**. Trên VPS phải truyền **cả hai** file compose — xem mục [Deployment](#-deployment--vps).

**Yêu cầu:** Docker Desktop. Tạo `docker/.env` trước — stack SQLite sẽ không khởi động nếu thiếu:

```dotenv
SECRET_KEY=<random-string>
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_CHAT_ID=<your chat or channel id>
```

> [!NOTE]
> Recordings được upload lên Telegram, không lưu trên đĩa local. Stack SQLite hardcode `STORAGE_BACKEND=telegram`.

```bash
docker compose -f docker/docker-compose.sqlite.yml up --build -d
```

Lệnh này build backend + frontend/Pingora gateway, rồi khởi động API, unified worker, local Bot API server và Pingora gateway (service `caddy`, non-root UID 10001). File SQLite được tạo tự động bởi `sqlite-bootstrap`.

Mở dashboard tại **http://localhost:8080**.

Tạo user + API key lần đầu (chỉ một lần):

```bash
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml exec api python -m apps.bootstrap create-user you@example.com
```

Thêm target đầu tiên:

```bash
curl -X POST localhost:8080/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

**System page** (`/system`, owner/admin): trạng thái server realtime (CPU/RAM/disk/DB/worker heartbeat), settings allowlisted với secret bị mask thành `******`, lỗi/cảnh báo gần đây (`/api/v1/system/errors`) và SSE log stream của tiến trình API. Worker logs xem qua `docker logs worker`.

**Lệnh hữu ích:**

```bash
docker compose -f docker/docker-compose.sqlite.yml logs -f                 # tail tất cả log
docker compose -f docker/docker-compose.sqlite.yml logs -f worker          # chỉ worker
docker compose -f docker/docker-compose.sqlite.yml down                   # dừng mọi thứ
docker compose -f docker/docker-compose.sqlite.yml up -d --build api      # rebuild riêng API
```

---

## 💻 Local Development (không dùng Docker)

### 1. Environment variables

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

### 2. Backend (Python 3.13+)

```bash
cd backend

python -m venv .venv
# Windows (PowerShell):
.\.venv\Scripts\Activate.ps1
# Linux/macOS:
# source .venv/bin/activate

pip install -e '.[dev]'

# Windows (PowerShell):
$env:ENV = "development"
$env:SECRET_KEY = "nhap-mot-key-ngau-nhien-bat-ky-vao-day"
$env:DATABASE_URL = "sqlite+aiosqlite:///./streamkeeper.db"
$env:STORAGE_BACKEND = "local"
$env:REDIS_URL = ""
# Linux/macOS (Bash):
# export ENV="development"
# export SECRET_KEY="nhap-mot-key-ngau-nhien-bat-ky-vao-day"
# export DATABASE_URL="sqlite+aiosqlite:///./streamkeeper.db"
# export STORAGE_BACKEND="local"
# export REDIS_URL=""

python -m apps.bootstrap init-sqlite
python -m apps.bootstrap create-user admin@example.com   # lưu API Key được in ra
uvicorn apps.api.main:app --reload --port 9000
```

### 3. Frontend

```bash
cd frontend
npm install
npm run generate:api   # sinh API client từ openapi.json  (bắt buộc)
npm run routes:gen     # sinh cấu trúc TanStack Router   (bắt buộc)
npm run typecheck      # tuỳ chọn
npm run dev
```

> [!TIP]
> Vite dev server mặc định proxy `/api` tới backend `http://localhost:9000` (cấu hình trong `vite.config.ts`).

---

## 🚢 Deployment / VPS

StreamKeeper dùng **GitHub Actions + GHCR + SSH/SCP** để deploy production, tối ưu cho **VPS 1 GB RAM**.

### Pipeline

1. **Build ở CI** — trên push tới `main` (hoặc `workflow_dispatch`), chạy quality gate (`backend_quality`, `frontend_quality`, `gateway_quality`) rồi build 2 image:
   - `streamkeeper-backend` — dùng chung cho `api`, `worker`, `sqlite-bootstrap`.
   - `streamkeeper-caddy` — SPA tĩnh nén sẵn + Pingora gateway Rust.

   Image được tag `:latest` và `:<sha>`, push lên GHCR.
2. **Deploy ở VPS** — workflow copy 2 file compose bằng `appleboy/scp-action` (không cần `git clone`), VPS pull image pre-built rồi chạy overlay Compose.
3. **Không tốn tài nguyên VPS** — VPS **KHÔNG** build/biên dịch gì, tiết kiệm 100% CPU & RAM lúc deploy.
4. **An toàn dữ liệu** — không xoá/ghi đè `sqlite_data`, `tg_bot_api_data`, `tg_cache`, `scratch`, `./media`; bootstrap chỉ cập nhật owner metadata để UID 10001 ghi được.

### GitHub Secrets

Cấu hình tại **Settings → Secrets and variables → Actions**:

| Secret | Mô tả |
| :--- | :--- |
| `VPS_HOST` | IP hoặc domain của VPS |
| `VPS_USER` | User SSH (vd. `root` / `ubuntu`) |
| `VPS_KEY` | SSH private key |
| `ENV_DOCKER` | Nội dung `docker/.env` — **bắt buộc** `SECRET_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Tuỳ chọn bền vững: `R2_*` (`R2_OFFLOAD_EARLY_SEGMENTS`, `R2_OFFLOAD_EXPORTS`, `R2_OFFLOAD_BACKUPS`), `B2_*` (Backblaze B2 3-2-1 backup), `DB_PRUNE_*`, `RETENTION_DAYS`, `IMAGE_REPO`, `IMAGE_TAG`. |
| `R2_*` / `B2_*` *(tuỳ chọn)* | Secrets cho workflow hàng tuần [Weekly SQLite Backup DR Drill](.github/workflows/backup-dr-drill.yml) tự tải và kiểm chứng bản `.db.gz` mới nhất từ R2 / Backblaze B2 (kèm `UPTIME_TELEGRAM_BOT_TOKEN` / `UPTIME_TELEGRAM_CHAT_ID` để báo lỗi). |
| `ENV_BACKEND` | Nội dung `backend/.env` (nếu có) |
| `ENV_FRONTEND` | Nội dung `frontend/.env` (nếu có) |

> [!NOTE]
> GHCR auth dùng sẵn `GITHUB_TOKEN` do GitHub cấp — không cần tạo secret riêng.

### First admin trên VPS

```bash
cd ~/streamkeeper
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml \
  exec api python -m apps.bootstrap create-user admin@example.com
```

### Rollback

Mỗi build trên GHCR có tag cố định theo commit SHA (`:${{ github.sha }}`). Pipeline tự backup SQLite sau khi dừng writer và tự khôi phục DB + tag cũ nếu smoke test thất bại.

Rollback thủ công: **Actions** → **Build & Deploy to VPS** → **Run workflow** → chọn `environment` (`production` / `staging`) và điền commit SHA vào `rollback_tag`. Chi tiết xem [`docs/RUNBOOK.md`](docs/RUNBOOK.md).

### Port & domain

Mặc định Pingora gateway (`caddy`) publish `127.0.0.1:8080:80` (hoặc `127.0.0.1:8088:80` trên staging) phía sau Cloudflare Tunnel hoặc Nginx/TLS terminator. **Không mở port `8081`** (`telegram-bot-api`) ra host. TLS được terminate ở edge, gateway chỉ nhận HTTP. Override mục `ports` trong `docker/docker-compose.sqlite.prod.yml` nếu cần đổi ánh xạ.

### Vận hành trên VPS

> [!IMPORTANT]
> Luôn truyền **cả hai** file compose: file prod đổi tên project thành `streamkeeper`. Nếu chỉ truyền một file, Docker Compose sẽ tìm project `streamkeeper-sqlite` và báo `service "api" is not running`.

```bash
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
$COMPOSE ps                                              # trạng thái container
$COMPOSE logs -f worker | grep -E "finalize|upload_progress|locked"
$COMPOSE exec api python -m apps.bootstrap create-user you@example.com
$COMPOSE restart api worker                              # khởi động lại
```

Biến `COMPOSE` chỉ tồn tại trong phiên SSH hiện tại — mở phiên mới phải khai báo lại.

**Ops scripts:**

```bash
bash scripts/healthcheck.sh                                          # sanity check one-shot
API_KEY=sk_... BASE_URL=http://127.0.0.1:8080 bash scripts/loadtest.sh  # tải tăng dần, p50/p95/p99
bash scripts/measure.sh before
bash scripts/measure.sh after
diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt
$COMPOSE exec -T api python - < scripts/check_tg.py                     # dung lượng đã đẩy lên Telegram
sudo bash scripts/setup_vps_swap.sh                                    # zram + swap cho VPS 1GB
python scripts/rehearse_rollback.py                                    # diễn tập rollback DB
python scripts/verify_sqlite_backup.py --self-test                     # tự kiểm chứng script DR backup SQLite
python scripts/cloudflare_setup.py --admin-emails you@example.com      # dry-run WAF, KV & R2 Lifecycle trên Cloudflare
```

### Dual-Auth & Edge nodes

- **Dual-Auth** — Google OIDC (RS256 JWKS) song song API key `sk_...` hash SHA-256, kèm phân quyền `owner` / `admin`.
- **Edge Worker độc lập** (`edge-worker/`) — binary Rust (`#![forbid(unsafe_code)]`) tách biệt hoàn toàn với DB/master settings, chỉ giao tiếp qua Node API với scoped token (`x-node-auth`).

---

## 📚 Documentation

- [Sustainability Guide (3-2-1 Backup, Litestream, S3 BYOS, Edge & PWA)](docs/SUSTAINABILITY_GUIDE.md)
- [Cloudflare Edge & Free-Tier Setup](docs/CLOUDFLARE_EDGE_SETUP.md)
- [Operations & Incident Runbook](docs/RUNBOOK.md)
- [Deploy Checklist](docs/DEPLOY_CHECKLIST.md)
- [Backend guide](backend/README.md)
- [Frontend guide](frontend/README.md)
- [Tài liệu tiếng Việt](backend/DOCUMENTATION_VI.md)
- [Adapter guide](backend/ADAPTER_GUIDE.md)
- [NOTICE / Third-party references](backend/NOTICE.md)
- [Historical audits (archive)](docs/archive/)

Secrets trong `docker/.env` (và `.env` của `backend/`, `frontend/`) đều được **git-ignored** — secret không bao giờ được commit.

---

## 🤝 Contributing

1. Fork repo và tạo branch (`feat/...`, `fix/...`).
2. Cài dependencies rồi chạy quality gate trước khi mở PR:
   `ruff check backend/`, `pytest -q`, `npm run typecheck && npm run lint && npm run test`, `cargo test`.
3. Giữ DAG frontend **0 import cycle** và tách component ra khỏi route file.
4. Mô tả rõ thay đổi + kiểm thử trong PR. Workflow CI sẽ chạy quality gate, dependency audit và image scan trước khi deploy.

---

## ⚠️ Disclaimer

StreamKeeper là dự án **không chính thức**, không liên kết hay được bảo trợ bởi TikTok hoặc bất kỳ nền tảng nào khác. Người vận hành **tự chịu trách nhiệm** tuân thủ ToS của từng nền tảng và pháp luật hiện hành (bản quyền, quyền riêng tư, bảo vệ dữ liệu). Chỉ ghi hình nội dung bạn được phép ghi.

Chi tiết: [`backend/NOTICE.md`](backend/NOTICE.md). Repo hiện chưa có file `LICENSE` chính thức — liên hệ maintainer nếu cần làm rõ điều khoản sử dụng.

---

<div align="center">

**StreamKeeper** · *Never miss a broadcast.*

</div>

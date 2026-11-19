# StreamKeeper

Multi-platform live-stream auto-recorder (TikTok-first) with a real-time React dashboard.
Detects when a target goes live, records the stream, post-processes the file, and stores it
to a Telegram bot (chunked, deduplicated) or local disk. English/Vietnamese UI.

## Architecture

```
streamkeeper/
├── backend/     # FastAPI API + poller + recorder/postprocess workers (Python 3.13)
├── frontend/    # React 19 + Vite SPA dashboard (TanStack Router/Query)
├── docker/      # SQLite Compose stack, Dockerfiles, Caddy
└── scripts/     # DevOps & benchmark scripts (healthcheck.sh, measure.sh)
```

- **backend/** — stateless REST API, live poller, recorder workers, and background
  post-processing. See [`backend/README.md`](backend/README.md).
- **frontend/** — single-page dashboard that talks to the API same-origin via a Bearer
  API key (served by Caddy in production, Vite dev server locally).
- **docker/** — one Caddy image serves the built SPA and reverse-proxies `/api`, `/media`,
  `/openapi.json`, and the SSE stream to the API.
- **scripts/** — operational utility scripts for VPS health check and performance measurement.

## Run the whole stack (one command)

> **Máy local (Docker Desktop) — không dùng cho VPS.**
> Lệnh trên VPS phải truyền cả hai file compose, xem mục "Vận hành trên VPS" bên dưới.

Requires Docker Desktop.

Create `docker/.env` first — the SQLite stack refuses to start without these:
```
SECRET_KEY=<random-string>
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_CHAT_ID=<your chat or channel id>
```
Recordings are uploaded to Telegram, not stored on local disk. The SQLite
stack hardcodes `STORAGE_BACKEND=telegram`.

```bash
docker compose -f docker/docker-compose.sqlite.yml up --build -d
```

This builds the backend + frontend images and starts the API, the unified worker,
and Caddy. The SQLite database file is created automatically by the `sqlite-bootstrap` service.

Open the dashboard at **http://localhost:8080**.

Admins (owner/admin) also have a **System** page at `/system`: live server
status (CPU/RAM/disk/DB), an allowlisted settings view with secrets masked as
`******`, and a real-time SSE log stream of the API process. The log stream uses
a short-lived HMAC ticket (never a raw API key in the URL); worker logs remain
available via `docker logs worker`.

Create your first user + API key (one time):

```bash
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml exec api python -m apps.bootstrap create-user you@example.com
```

Useful commands:

```bash
docker compose -f docker/docker-compose.sqlite.yml logs -f            # tail logs
docker compose -f docker/docker-compose.sqlite.yml logs -f worker     # worker only
docker compose -f docker/docker-compose.sqlite.yml down               # stop everything
docker compose -f docker/docker-compose.sqlite.yml up -d --build api  # rebuild API only
```

## Local development (without Docker)

### 1. Cấu hình biến môi trường (Environment Variables)

Sao chép file cấu hình mẫu ở cả hai thư mục:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

### 2. Thiết lập Backend

Yêu cầu Python 3.13+. Chạy các lệnh sau để tạo môi trường ảo, cài đặt thư viện, khởi tạo cơ sở dữ liệu phát triển local và chạy server:

```bash
cd backend

# Tạo và kích hoạt môi trường ảo Python
python -m venv .venv
# Trên Windows (PowerShell):
.\.venv\Scripts\Activate.ps1
# Trên Linux/macOS:
# source .venv/bin/activate

# Cài đặt các thư viện (phát triển)
pip install -e '.[dev]'

# Thiết lập các biến môi trường cho database SQLite local:
# Trên Windows (PowerShell):
$env:ENV = "development"
$env:SECRET_KEY = "nhap-mot-key-ngau-nhien-bat-ky-vao-day"
$env:DATABASE_URL = "sqlite+aiosqlite:///./streamkeeper.db"
$env:STORAGE_BACKEND = "local"
$env:REDIS_URL = ""

# Trên Linux/macOS (Bash):
# export ENV="development"
# export SECRET_KEY="nhap-mot-key-ngau-nhien-bat-ky-vao-day"
# export DATABASE_URL="sqlite+aiosqlite:///./streamkeeper.db"
# export STORAGE_BACKEND="local"
# export REDIS_URL=""

# Khởi tạo cơ sở dữ liệu SQLite
python -m apps.bootstrap init-sqlite

# Tạo tài khoản người dùng đầu tiên (lưu lại API Key được in ra để đăng nhập)
python -m apps.bootstrap create-user admin@example.com

# Khởi chạy server FastAPI
uvicorn apps.api.main:app --reload --port 9000
```

### 3. Thiết lập Frontend

Cài đặt thư viện Node, tạo API Client từ đặc tả openapi, sinh TanStack Routes và chạy server phát triển:

```bash
cd frontend

# Cài đặt các npm packages
npm install

# Sinh mã nguồn API client dựa trên đặc tả openapi.json (Quan trọng)
npm run generate:api

# Sinh cấu trúc routes (Quan trọng)
npm run routes:gen

# Kiểm tra kiểu dữ liệu TypeScript (Tùy chọn)
npm run typecheck

# Khởi chạy development server (Vite)
npm run dev
```

*Lưu ý: Mặc định Vite dev server cấu hình proxy chuyển tiếp `/api` đến backend tại `http://localhost:9000` (được định nghĩa trong `vite.config.ts`).*

## CI/CD & Deploy (Production VPS)

StreamKeeper sử dụng GitHub Actions kết hợp GitHub Container Registry (GHCR) và SSH để tự động hóa deploy sản xuất theo tiêu chí **siêu nhẹ cho VPS 1GB RAM**.

### Kiến trúc & Nguyên lý hoạt động

1. **Build ở CI (GitHub Actions)**: Mỗi khi push lên nhánh `main` (hoặc trigger thủ công qua `workflow_dispatch`), GitHub Actions tự động build 2 image Docker:
   - `streamkeeper-backend` (dùng chung cho `api`, `worker`, `sqlite-bootstrap`)
   - `streamkeeper-caddy` (gồm frontend static SPA đã build + Caddy reverse proxy)
   Image được gắn tag `:latest` và `:<sha>`, sau đó push lên GHCR.
2. **Deploy ở VPS (SCP + SSH)**: Workflow tự động copy 2 file compose (`docker/docker-compose.sqlite.yml` và `docker/docker-compose.sqlite.prod.yml`) lên VPS bằng `appleboy/scp-action` (không cần `git clone` toàn bộ repo trên VPS). Sau đó VPS kéo (pull) image pre-built từ GHCR và khởi chạy bằng Docker Compose overlay.
3. **Không tốn tài nguyên VPS**: VPS **KHÔNG** cần repository code, **KHÔNG** chạy bất kỳ câu lệnh `docker build` hay biên dịch mã nguồn nào, giúp tiết kiệm 100% CPU và RAM khi deploy.
4. **An toàn dữ liệu**: Deploy không xóa hoặc ghi đè nội dung trong `sqlite_data`, `tg_bot_api_data`, `tg_cache`, `scratch` hoặc `./media`. Trước khi migrate, bootstrap chỉ cập nhật owner metadata của `sqlite_data`, `scratch` và `tg_cache` để API/worker chạy bằng UID 10001 có thể ghi dữ liệu.

### Danh sách GitHub Secrets cần thiết

Cấu hình các Secrets sau tại **Settings > Secrets and variables > Actions** trong Repository trên GitHub:

| Tên Secret | Mô tả |
| :--- | :--- |
| `VPS_HOST` | Địa chỉ IP hoặc Domain của VPS |
| `VPS_USER` | Username đăng nhập SSH (ví dụ: `root` hoặc `ubuntu`) |
| `VPS_KEY` | SSH Private Key dùng để truy cập VPS |
| `ENV_DOCKER` | Nội dung file `docker/.env`. **Bắt buộc chứa**: `SECRET_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Tùy chọn: `RETENTION_DAYS`, `IMAGE_REPO`, `IMAGE_TAG`. Bộ SQLite đã ghi cứng `STORAGE_BACKEND=telegram` nên không cần khai báo lại. |
| `ENV_BACKEND` | Nội dung file `backend/.env` (nếu có) |
| `ENV_FRONTEND` | Nội dung file `frontend/.env` (nếu có) |

*Lưu ý: Authentication GHCR tự động sử dụng `GITHUB_TOKEN` do GitHub cấp sẵn, không cần tạo secret cá nhân.*

### Khởi tạo User & API Key lần đầu trên VPS

Sau khi deploy thành công lần đầu tiên, SSH vào VPS và chạy lệnh sau để tạo tài khoản quản trị:

```bash
cd ~/streamkeeper
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml exec api python -m apps.bootstrap create-user admin@example.com
```

Lệnh này sẽ in ra API Key dùng để đăng nhập trên Dashboard web.

### Quy trình Rollback phiên bản cũ

Mỗi bản build trên GHCR được gắn tag cố định theo Commit SHA (`:${{ github.sha }}`). Khi cần rollback về bản commit cũ:

1. Vào tab **Actions** trên GitHub Repository.
2. Chọn workflow **Build & Deploy to VPS**.
3. Nhấn **Run workflow** -> Chọn nhánh hoặc nhập commit SHA mong muốn.
4. Workflow sẽ kéo đúng tag image tương ứng với SHA đó và deploy lại trên VPS.

**Database revision khi rollback (migration 0022+)**: pipeline deploy luôn chạy
`alembic upgrade head` bằng image đang deploy. Nếu DB hiện ở revision `0022`
(trở lên) mà image đích cũ hơn (chỉ biết đến `0021`), bước này sẽ dừng với lỗi
`Can't locate revision identified by '0022'`. Vì vậy, **trước khi đổi tag về bản cũ**,
hãy hạ revision bằng chính image mới đang chạy:

```bash
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
# Chạy bằng image MỚI (có migration 0022), trước khi Run workflow với SHA cũ:
$COMPOSE run --rm --no-deps api alembic downgrade 0021
```

`0022.downgrade` chỉ tạo lại index `idx_recording_sessions_created_at_desc`
(`CREATE INDEX IF NOT EXISTS`), an toàn trên DB có dữ liệu và chạy lại nhiều lần.
Sau khi hạ xuống `0021`, image cũ có thể chạy `alembic upgrade head` bình thường.
Nếu rollback về bản còn cũ hơn nữa, hạ tiếp xuống head tương ứng của bản đó.

### Cấu hình Port & Tên miền công khai

Mặc định, Caddy publish cổng ở `127.0.0.1:8080:80` để dùng chung với Nginx/Cloudflare Tunnel hoặc reverse proxy sẵn có trên VPS.

Nếu muốn công khai Caddy trực tiếp ra ngoài Internet trên cổng 80/443:
- Sửa hoặc override phần `ports` của `caddy` trong `docker/docker-compose.sqlite.prod.yml`:
  ```yaml
  ports:
    - "80:80"
    - "443:443"
  ```
- Hoặc cấu hình thêm Domain name trong `docker/Caddyfile` để Caddy tự động cấp chứng chỉ SSL (Let's Encrypt).

### Vận hành trên VPS

Mọi lệnh trên VPS phải truyền CẢ HAI file compose, vì file prod ghi đè
tên project thành `streamkeeper`. Nếu chỉ truyền một file, Docker Compose
sẽ tìm project `streamkeeper-sqlite` và báo `service "api" is not running`.

```bash
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
$COMPOSE ps                                              # trạng thái container
$COMPOSE logs -f worker | grep -E "finalize|upload_progress|locked"
$COMPOSE exec api python -m apps.bootstrap create-user you@example.com
$COMPOSE restart api worker                              # khởi động lại
```

Biến `COMPOSE` chỉ tồn tại trong phiên SSH hiện tại; mở phiên mới phải
khai báo lại.

Kiểm tra sức khỏe hệ thống (one-shot sanity check):

```bash
bash scripts/healthcheck.sh
```

Đo ngưỡng chịu tải (tạo tải thật, tăng dần concurrency, đo p50/p95/p99):

```bash
API_KEY=sk_... BASE_URL=http://127.0.0.1:8080 bash scripts/loadtest.sh
```

Đo đạc và benchmark RAM / CPU / Latency hệ thống:

```bash
bash scripts/measure.sh before
bash scripts/measure.sh after
diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt
```

Kiểm tra dung lượng đã đẩy lên Telegram:

```bash
$COMPOSE exec -T api python - < scripts/check_tg.py
```

## Documentation

- [Backend guide](backend/README.md)
- [Tài liệu tiếng Việt](backend/DOCUMENTATION_VI.md)
- [Adapter guide](backend/ADAPTER_GUIDE.md)
- [Notice](backend/NOTICE.md)

## Configuration

Copy the example env files and fill in your values:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

Secrets in `docker/.env` are git-ignored and never committed.

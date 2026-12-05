# Deploy checklist — quy trình release chuẩn

> Chạy trên VPS trong thư mục triển khai (`~/streamkeeper` cho production hoặc `~/streamkeeper-staging` cho staging). Không đọc hoặc in nội dung file `.env`.

```bash
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
```

## a) Trước deploy (Staging & Kiểm tra cấu hình)

1. Xác thực cấu hình Compose offline:
   ```bash
   docker compose -f docker/docker-compose.sqlite.yml config -q
   docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml config -q
   docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.staging.yml config -q
   ```
2. Kiểm tra ngưỡng sức khỏe trước deploy và lưu baseline:
   ```bash
   bash scripts/measure.sh before
   bash scripts/healthcheck.sh
   ```
3. (Khuyến nghị cho thay đổi lớn) Chạy workflow **Build & Deploy to VPS** với `environment=staging` trước để kiểm chứng trên cổng `127.0.0.1:8088`.

## b) Deploy

Push `main` hoặc chạy thủ công **Actions → Build & Deploy to VPS**. Pipeline sẽ:
- Chạy đầy đủ quality gate (`ruff`, `pytest`, `pip-audit`, `npm lint/typecheck/test/audit`, `cargo clippy/test/audit`, Trivy CRITICAL/HIGH scan).
- Dừng `api` + `worker` cũ để lấy offline SQLite snapshot + kiểm tra `PRAGMA quick_check`.
- Chạy `sqlite-bootstrap` và `alembic upgrade head`.
- Chạy smoke test sau deploy (`/healthz`, `/readyz`, worker heartbeat, Gateway `/` và `/api/healthz`).

## c) Sau deploy

```bash
bash scripts/measure.sh after
diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt
$COMPOSE ps
bash scripts/healthcheck.sh
```

## d) Smoke test chức năng

1. Mở Dashboard qua Pingora Gateway (`http://127.0.0.1:8080/` hoặc `https://streamkeeper.dpdns.org/`), đăng nhập bằng Google OAuth hoặc API key.
2. Kiểm tra `/api/v1/system/status` (CPU/RAM/disk/worker heartbeat) và `/api/v1/system/errors` không có bất thường.
3. Mở một bản ghi HLS, xác nhận playback nạp `master.m3u8` và các `.ts` qua Pingora Gateway với Range `206`.

## e) Theo dõi 24–48h & Rollback

```bash
$COMPOSE logs worker | grep -E "locked|finalize|upload_progress|system.alert_fired"
docker stats --no-stream
```

Nếu phát hiện lỗi không đạt smoke test hoặc lỗi nghiêm trọng: xem quy trình tự động & thủ công trong [`docs/RUNBOOK.md`](RUNBOOK.md).

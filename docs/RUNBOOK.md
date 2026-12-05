# StreamKeeper Operations Runbook

> Tài liệu chuẩn vận hành cho hệ thống Production (`docker-compose.sqlite.yml` + `docker-compose.sqlite.prod.yml`) và Staging (`docker-compose.sqlite.staging.yml`).

---

## 1. Sở hữu On-Call, SLA & Ngưỡng SLO

| Hạng mục | Quy định vận hành |
|---|---|
| **Primary On-Call** | Platform / Backend Maintainer (nhận cảnh báo Telegram trực tiếp qua `ALERT_TELEGRAM_CHAT_ID` / `TELEGRAM_CHAT_ID` và cảnh báo GitHub Actions fail). |
| **Secondary Escalation** | Infrastructure / VPS Owner (nắm quyền SSH VPS, Cloudflare Tunnel/DNS, Google Cloud OAuth & GitHub Environments). |
| **SLA Phản hồi sự cố** | **P0** (mất dịch vụ / lỗi bảo mật / hỏng DB): `<= 15 phút`; **P1** (tắc ghi hình / đầy đĩa / worker kẹt): `<= 1 giờ`; **P2** (cảnh báo hiệu năng / cảnh báo phụ): trong ngày làm việc. |
| **Mục tiêu SLO** | API Availability `>= 99.5%`, API `p95 < 100 ms`, Worker heartbeat trễ `<= 120s`, 0 phiên ghi hình kẹt ở trạng thái active quá `5 phút` sau khi stream tắt. |

---

## 2. Quy trình Ứng phó Sự cố (Incident Playbooks)

### 2.1 Cảnh báo Đầy Đĩa (`low_disk_space` / `ENOSPC`)
- **Triệu chứng**: Alert `[CRITICAL] Low free disk space`, `/readyz` trả `503 low_disk_space`, recorder dừng nhận phiên mới.
- **Xử lý**:
  ```bash
  cd ~/streamkeeper
  COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
  df -h /
  docker system df
  # 1. Dọn image cũ (giữ tag hiện tại + last_good_tag)
  bash docker/scripts/cleanup_images.sh
  # 2. Kiểm tra scratch mồ côi & cache Telegram
  $COMPOSE exec -T worker sh -c 'du -sh /data/tmp /data/tg-cache /data/streamkeeper'
  # 3. Hạ trần TELEGRAM_CACHE_MAX_GB tạm thời nếu cần rồi khởi động lại api/worker
  ```

### 2.2 OOM hoặc RAM tăng cao bất thường (`api > 128m`, `worker > 448m`, `caddy` / Pingora Gateway `> 32m`)
- **Xử lý**:
  ```bash
  docker stats --no-stream
  $COMPOSE logs --tail=100 worker | grep -E "Killed|MemoryError|ffmpeg"
  # Giảm RECORDER_MAX_CONCURRENT_SESSIONS (vd 8 -> 4) trong ENV_BACKEND và redeploy / restart:
  $COMPOSE restart worker
  ```

### 2.3 Unified Worker chết / Heartbeat Stale (`worker_dead` hoặc `/readyz` 503)
- **Kiểm tra**:
  ```bash
  $COMPOSE ps worker
  $COMPOSE exec -T worker python -m apps.worker.healthcheck
  $COMPOSE logs --tail=200 worker
  ```
- **Khôi phục**:
  ```bash
  $COMPOSE restart worker
  # Kiểm tra GET /api/v1/system/errors bằng Bearer owner/admin token để xem stacktrace đã che secret
  ```
- Hệ thống tự phục hồi các phiên bị bỏ dở qua `recover_orphans()` trong `apps/recorder_worker/main.py` khi worker khởi động lại.

### 2.4 SQLite bị khóa hoặc nghi ngờ hỏng (`database is locked` / `/healthz` 503)
- **Kiểm tra**:
  ```bash
  $COMPOSE stop --timeout 120 api worker
  $COMPOSE run --rm --no-deps --entrypoint python api -c "
  import sqlite3; c=sqlite3.connect('/data/streamkeeper/streamkeeper.db')
  print(c.execute('PRAGMA integrity_check').fetchone())
  "
  ```
- Nếu trả `ok`: chạy `$COMPOSE run --rm --no-deps --entrypoint python api -c "import sqlite3; c=sqlite3.connect('/data/streamkeeper/streamkeeper.db'); c.execute('PRAGMA wal_checkpoint(TRUNCATE)'); c.close()"` rồi khởi động lại `api` và `worker`.
- Nếu lỗi hỏng DB: thực hiện mục **3 (Restore Backup)** ngay lập tức.

### 2.5 Lũ Request Telegram (`429 FloodWait`) hoặc lỗi Token
- `worker` tự động pause tải lên theo `retry_after` tối đa `12h` và tiếp tục finalize sau khi hết hạn.
- Không xóa `/data/tmp/<session_id>` khi có `TelegramFloodWaitError`; kiểm tra trạng thái qua `GET /api/v1/system/errors`.

### 2.6 TikTok WAF / Cạn Pool Proxy
- Kiểm tra pool qua `GET /api/v1/proxies` và chạy `POST /api/v1/proxies/test`.
- Cập nhật `TIKTOK_COOKIE_SESSION` hoặc bổ sung proxy sạch qua API `/api/v1/proxies`.

### 2.7 Sự cố Google OAuth / OIDC Outage (Break-Glass Admin Access)
- StreamKeeper hỗ trợ **Dual-Auth**: trong trường hợp Google OIDC/JWKS gặp sự cố, tài khoản `owner`/`admin` vẫn đăng nhập khẩn cấp qua `/login?apikey=1` hoặc gọi trực tiếp API quản trị bằng API Key nội bộ (`Authorization: Bearer sk_...`), hoặc cấp lại key qua CLI:
  ```bash
  $COMPOSE exec api python -m apps.bootstrap reset-key admin@example.com
  ```

---

## 3. Quy trình Backup & Diễn tập Restore SQLite

### 3.1 Kiểm tra bản backup tự động (chạy mỗi 6h lên Telegram)
```bash
$COMPOSE logs worker | grep -E "backup.success|backup.integrity_check_failed|backup.skipped_low_disk"
```
Mọi snapshot đều được chạy `VACUUM INTO` và kiểm tra `PRAGMA quick_check == ok` trước khi nén gzip và upload.

### 3.2 Quy trình Restore thực tế (Zero-Corruption WAL Swap)
> **BẮT BUỘC dừng `api` và `worker` trước khi replace file DB.**

```bash
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"

# 1. Dừng mọi writer
$COMPOSE stop --timeout 120 api worker

# 2. Chạy CLI restore-backup (tự giải nén .db.gz/.db, kiểm tra PRAGMA integrity_check,
#    xác minh đủ bảng cốt lõi, sao lưu file cũ sang .pre_restore.bak và xóa -wal/-shm cũ)
$COMPOSE run --rm --no-deps --user 0:0 api \
  python -m apps.bootstrap restore-backup /data/streamkeeper/backups/streamkeeper-YYYYMMDD_HHMMSS.db.gz

# 3. Khởi động lại toàn bộ stack và chạy smoke test
$COMPOSE up -d --no-deps --wait api
$COMPOSE up -d --no-deps --wait worker telegram-bot-api caddy
bash scripts/healthcheck.sh
```

---

## 4. Quy trình Rollback (Tự động & Thủ công)

1. **Rollback tự động trong CI/CD**: Khi post-deploy smoke test (`api /healthz`, `api /readyz`, `worker healthcheck`, Gateway `/` + `/api/healthz`) thất bại, workflow `.github/workflows/deploy.yml` tự động dừng container mới, kiểm tra nếu revision Alembic đã thay đổi (`PRE_REV != POST_REV`) thì gọi `python -m apps.bootstrap restore-backup` phục hồi bản backup sạch trước deploy, rồi kéo và khởi động lại `$PREV_TAG`.
2. **Rollback thủ công**:
   - Vào GitHub **Actions → Build & Deploy to VPS → Run workflow**.
   - Chọn `environment` (`production` hoặc `staging`) và nhập SHA commit cũ vào `rollback_tag`.
   - Nếu bản rollback cần hạ schema từ `head`:
     ```bash
     $COMPOSE stop --timeout 120 api worker
     $COMPOSE run --rm --no-deps api alembic downgrade <target_rev>
     ```
   - Chạy `python scripts/rehearse_rollback.py` định kỳ trong CI/local để diễn tập quy trình nâng cấp -> hỏng -> restore DB rollback.

---

## 5. Quy trình Kiểm thử Staging Trước Khi Lên Production

1. Chạy **Run workflow** trên GitHub Actions với `environment: staging`.
2. Pipeline triển khai vào `$HOME/streamkeeper-staging` với overlay `docker/docker-compose.sqlite.staging.yml` (cổng nội bộ `127.0.0.1:8088`).
3. Trên VPS, xác minh:
   ```bash
   cd ~/streamkeeper-staging
   TARGET_ENV=staging bash scripts/healthcheck.sh
   ```
4. Sau khi staging đạt `0 FAIL`, mới thúc đẩy (`push main` hoặc `workflow_dispatch environment=production`) lên Production.

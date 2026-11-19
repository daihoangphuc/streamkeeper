# Deploy checklist — release đóng băng hiệu năng

> Chạy trên VPS, trong thư mục có 2 file compose. Không đụng data dirs, không đọc `.env`.

```bash
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
```

## a) Trước deploy (trên bản đang chạy)

- **Caddy validate — ĐÃ XÁC MINH trên máy review** với đúng tag production `caddy:2.11.4-alpine`
  (từ `docker/frontend.Dockerfile:36`): kết quả `Valid configuration`. Warning
  "input is not formatted" là có sẵn từ trước (cũng xuất hiện ở `b91afff`), không phải lỗi.
  Lệnh để tự chạy lại:

  ```powershell
  docker run --rm -v "${PWD}\docker\Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.4-alpine `
    caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
  ```

- Đối chiếu tên volume rồi backup (tên thường là `streamkeeper_sqlite_data`):

  ```bash
  docker volume ls | grep sqlite_data
  mkdir -p backups
  docker run --rm -v streamkeeper_sqlite_data:/data -v "$(pwd)/backups:/backup" alpine \
    tar czf "/backup/sqlite_data-$(date +%F).tgz" -C /data .
  ```

- `bash scripts/measure.sh before` và `bash scripts/healthcheck.sh` — lưu kết quả để đối chiếu.

## b) Deploy

Push `main`, vào **Actions → Build & Deploy to VPS**, theo dõi đến khi xanh. Pipeline tự migrate; release này **không thêm migration** (head Alembic `0021`), rollback không cần downgrade DB.

## c) Sau deploy

```bash
bash scripts/measure.sh after
diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt
$COMPOSE ps
bash scripts/healthcheck.sh
```

## d) Smoke test

1. Đăng nhập dashboard bằng API key.
2. `PUT /api/v1/users/me/storage` đặt `telegram_chat_id`, so `is_configured=true`; xoá rồi so `false`; đối chiếu với `GET /api/v1/users/me/storage` ngay sau.
3. Mở `/system`, xem log realtime; đóng rồi mở lại tab (kiểm tra stale chunk tự reload).
4. Tiêu đề dùng IBM Plex Sans ở 600/700 phải đậm đúng (font biến thiên).
5. Chạy một phiên ghi thật tới khi segment/file lên Telegram.

## e) Theo dõi 24–48h

```bash
$COMPOSE logs worker | grep -E "locked|finalize|upload_progress"
docker stats
```

Xu hướng RAM api/worker phải phẳng; không có `database is locked` lặp lại.

## f) Rollback

Chạy lại workflow **Build & Deploy to VPS** với commit SHA cũ (không cần `alembic downgrade`).

Tiêu chí rollback: api không healthy, lỗi login, RAM tăng liên tục, hoặc `database is locked` lặp lại.

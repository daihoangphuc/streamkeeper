#!/usr/bin/env bash
# StreamKeeper — one-shot health check
# Chạy trong ~/streamkeeper: bash scripts/healthcheck.sh

set -uo pipefail

COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"

PASS=0
FAIL=0
ok()   { echo -e "  [ OK ]  $1"; PASS=$((PASS+1)); }
bad()  { echo -e "  [FAIL]  $1"; FAIL=$((FAIL+1)); }
info() { echo -e "\n=== $1 ==="; }

info "1. Container status"
services="api worker caddy"
for s in $services; do
  status=$($COMPOSE ps --format '{{.Service}} {{.Status}}' 2>/dev/null | grep -w "$s" || true)
  if echo "$status" | grep -qi "up"; then
    if echo "$status" | grep -qi "restarting"; then
      bad "$s đang restart loop -> $status"
    else
      ok "$s: $status"
    fi
  else
    bad "$s KHÔNG chạy -> ${status:-not found}"
  fi
done

info "2. Cùng một image tag (api/worker/caddy)"
# Only inspect the three compose-managed services. A standalone edge node (or
# any other container with "streamkeeper" in its name) may legitimately run a
# different tag and must not trigger a false alarm here.
tags=$(
  for svc in api worker caddy; do
    cid=$($COMPOSE ps -q "$svc" 2>/dev/null || true)
    if [ -n "$cid" ]; then
      docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null | sed 's/.*://'
    fi
  done | sort -u
)
tagcount=$(printf '%s\n' "$tags" | grep -c . || true)
if [ "$tagcount" -eq 1 ]; then
  ok "Tất cả image cùng tag: $tags"
else
  bad "Image tag không đồng bộ:\n$tags"
fi

info "3. Migration ở Alembic HEAD"
cur=$($COMPOSE exec -T api alembic current 2>/dev/null || true)
head_count=$(printf '%s\n' "$cur" | grep -Ec '^[^[:space:]]+ \(head\)$' || true)
if [ "$head_count" -eq 1 ]; then
  ok "Alembic: $cur"
else
  bad "Alembic KHÔNG ở head. Kết quả: $($COMPOSE exec -T api alembic current 2>&1 | tail -1)"
fi

info "4. API healthz (nội bộ container)"
api_health=$($COMPOSE exec -T api curl -fsS http://localhost:8000/healthz 2>/dev/null || true)
if echo "$api_health" | grep -qi '"status":"ok"'; then
  ok "API: $api_health"
else
  bad "API healthz lỗi: ${api_health:-no response}"
fi

info "5. Caddy phục vụ frontend (127.0.0.1:8080)"
caddy_resp=$(curl -fsS -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/ 2>/dev/null || true)
if [ "$caddy_resp" = "200" ]; then
  ok "Caddy trả HTTP 200 tại 127.0.0.1:8080"
else
  bad "Caddy không trả 200 (mã: ${caddy_resp:-none})"
fi

info "6. Caddy proxy /api vào backend"
# Phân biệt 3 trường hợp: 200 + JSON backend = proxy OK;
# 200 + HTML = SPA fallback (/api/* KHÔNG được proxy);
# 502/503 = Caddy/backend lỗi -> KHÔNG được tính là OK.
api_code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8080/api/healthz 2>/dev/null || true)
api_body=$(curl -s http://127.0.0.1:8080/api/healthz 2>/dev/null || true)
if [ "$api_code" = "200" ] && printf '%s' "$api_body" | grep -Eq '^[[:space:]]*\{"status"[[:space:]]*:[[:space:]]*"ok"'; then
  ok "Caddy proxy /api vào backend (mã 200, body: $api_body)"
elif [ "$api_code" = "200" ]; then
  bad "HTTP 200 nhưng body không phải JSON backend -> SPA fallback: ${api_body:0:80}"
elif [ -z "$api_code" ] || [ "$api_code" = "000" ]; then
  bad "Không kết nối được 127.0.0.1:8080/api/healthz (mã: ${api_code:-none})"
else
  bad "/api/healthz trả mã $api_code (502/503 = backend lỗi) -> KHÔNG tính là proxy OK"
fi

info "7. SQLite DB sẵn sàng"
db=$($COMPOSE exec -T api python -c "import sqlite3;c=sqlite3.connect('/data/streamkeeper/streamkeeper.db',timeout=5);print('users=%d files=%d tg=%d'%(c.execute('select count(*) from users').fetchone()[0],c.execute('select count(*) from recording_files').fetchone()[0],c.execute('select count(*) from telegram_objects').fetchone()[0]))" 2>/dev/null || true)
if echo "$db" | grep -q "users="; then
  ok "SQLite: $db"
else
  bad "SQLite không đọc được: ${db:-no response}"
fi

info "8. Quét log lỗi nghiêm trọng (200 dòng gần nhất)"
logs=$($COMPOSE logs --tail=200 api worker 2>/dev/null || true)
errpat="Traceback|database is locked|connection refused|permission denied|no such table|FATAL|CRITICAL"
hits=$(echo "$logs" | grep -Ei "$errpat" || true)
if [ -z "$hits" ]; then
  ok "Không có lỗi nghiêm trọng trong log"
else
  bad "Phát hiện dòng nghi vấn trong log:"
  echo "$hits" | tail -10 | sed 's/^/        /'
fi

info "9. RAM theo container (giới hạn thấp)"
docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}} ({{.MemPerc}})' \
  | grep streamkeeper || echo "  (không lấy được stats)"

info "10. RAM & disk hệ thống"
free -h | sed 's/^/  /'
echo ""
df -h / | sed 's/^/  /'

echo ""
echo "============================================"
echo "  KẾT QUẢ: $PASS OK / $FAIL FAIL"
if [ "$FAIL" -eq 0 ]; then
  echo "  ✅ HỆ THỐNG OK 100% — DONE"
  echo "============================================"
  exit 0
else
  echo "  ❌ CÓ $FAIL MỤC CẦN XEM LẠI (xem [FAIL] ở trên)"
  echo "============================================"
  exit 1
fi

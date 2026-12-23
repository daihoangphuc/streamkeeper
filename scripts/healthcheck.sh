#!/usr/bin/env bash
# StreamKeeper — one-shot health check
# Chạy trong ~/streamkeeper: bash scripts/healthcheck.sh

set -uo pipefail

TARGET_ENV="${TARGET_ENV:-production}"
if [[ "$TARGET_ENV" = "staging" ]]; then
  COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.staging.yml"
  PROJECT_NAME="streamkeeper-staging"
  EDGE_PORT="${EDGE_PORT:-8088}"
else
  COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
  PROJECT_NAME="streamkeeper"
  EDGE_PORT="${EDGE_PORT:-8080}"
fi

PASS=0
FAIL=0
ok()   { printf '  [ OK ]  %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  [FAIL]  %s\n' "$1"; FAIL=$((FAIL+1)); }
info() { printf '\n=== %s ===\n' "$1"; }

info "1. Container status"
services="api worker telegram-bot-api caddy"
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
    if [[ -n "$cid" ]]; then
      docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null | sed 's/.*://'
    fi
  done | sort -u
)
tagcount=$(printf '%s\n' "$tags" | grep -c . || true)
if [[ "$tagcount" -eq 1 ]]; then
  ok "Tất cả image cùng tag: $tags"
else
  bad "Image tag không đồng bộ:\n$tags"
fi

info "3. Migration ở Alembic HEAD"
# One-off container (--rm --no-deps) thay vì exec vào cgroup API đang chạy.
cur=$($COMPOSE run -T --rm --no-deps --entrypoint sh api -c 'alembic current' 2>/dev/null || true)
head_count=$(printf '%s\n' "$cur" | grep -Ec '^[^[:space:]]+ \(head\)$' || true)
if [[ "$head_count" -eq 1 ]]; then
  ok "Alembic: $cur"
else
  bad "Alembic KHÔNG ở head. Kết quả: $($COMPOSE run -T --rm --no-deps --entrypoint sh api -c 'alembic current' 2>&1 | tail -1 || true)"
fi

info "4. API healthz & readyz + Worker health"
# Gọi qua Gateway trên host để không spawn process trong cgroup API/worker.
api_health=$(curl -fsS --max-time 5 "http://127.0.0.1:${EDGE_PORT}/api/healthz" 2>/dev/null || true)
if echo "$api_health" | grep -qi '"status":"ok"'; then
  ok "API: $api_health"
else
  bad "API healthz lỗi: ${api_health:-no response}"
fi
api_ready=$(curl -fsS --max-time 5 "http://127.0.0.1:${EDGE_PORT}/readyz" 2>/dev/null || true)
if echo "$api_ready" | grep -qi '"status":"ready"'; then
  ok "API readyz: $api_ready"
else
  bad "API readyz lỗi: ${api_ready:-no response}"
fi
worker_cid=$($COMPOSE ps -q worker 2>/dev/null | head -n1 || true)
worker_health=""
if [[ -n "$worker_cid" ]]; then
  worker_health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$worker_cid" 2>/dev/null || true)
fi
if [[ "$worker_health" = "healthy" ]]; then
  ok "Worker health: $worker_health"
else
  bad "Worker healthcheck thất bại (${worker_health:-no container})"
fi

info "5. Pingora Gateway sẵn sàng (127.0.0.1:${EDGE_PORT})"
gw_resp=$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${EDGE_PORT}/" 2>/dev/null || true)
if [[ "$gw_resp" = "200" ]]; then
  ok "Gateway trả HTTP 200 tại 127.0.0.1:${EDGE_PORT}"
else
  bad "Gateway không trả 200 (mã: ${gw_resp:-none})"
fi

info "6. Gateway proxy /api vào backend"
# Phân biệt 3 trường hợp: 200 + JSON backend = proxy OK;
# 200 + HTML = SPA fallback (/api/* KHÔNG được proxy);
# 502/503 = Gateway/backend lỗi -> KHÔNG được tính là OK.
api_code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${EDGE_PORT}/api/healthz" 2>/dev/null || true)
api_body=$(curl -s "http://127.0.0.1:${EDGE_PORT}/api/healthz" 2>/dev/null || true)
if [[ "$api_code" = "200" ]] && printf '%s' "$api_body" | grep -Eq '^[[:space:]]*\{"status"[[:space:]]*:[[:space:]]*"ok"'; then
  ok "Gateway proxy /api vào backend (mã 200, body: $api_body)"
elif [[ "$api_code" = "200" ]]; then
  bad "HTTP 200 nhưng body không phải JSON backend -> SPA fallback: ${api_body:0:80}"
elif [[ -z "$api_code" || "$api_code" = "000" ]]; then
  bad "Không kết nối được 127.0.0.1:${EDGE_PORT}/api/healthz (mã: ${api_code:-none})"
else
  bad "/api/healthz trả mã $api_code (502/503 = backend lỗi) -> KHÔNG tính là proxy OK"
fi

info "7. SQLite DB sẵn sàng"
db=$($COMPOSE run -T --rm --no-deps --entrypoint python api -c "import sqlite3;c=sqlite3.connect('file:/data/streamkeeper/streamkeeper.db?mode=ro',uri=True,timeout=5);print('users=%d files=%d tg=%d'%(c.execute('select count(*) from users').fetchone()[0],c.execute('select count(*) from recording_files').fetchone()[0],c.execute('select count(*) from telegram_objects').fetchone()[0]))" 2>/dev/null || true)
if echo "$db" | grep -q "users="; then
  ok "SQLite: $db"
else
  bad "SQLite không đọc được: ${db:-no response}"
fi

info "8. Quét log lỗi nghiêm trọng (200 dòng gần nhất)"
logs=$($COMPOSE logs --tail=200 api worker 2>/dev/null || true)
errpat="Traceback|database is locked|connection refused|permission denied|no such table|FATAL|CRITICAL"
hits=$(echo "$logs" | grep -Ei "$errpat" || true)
if [[ -z "$hits" ]]; then
  ok "Không có lỗi nghiêm trọng trong log"
else
  bad "Phát hiện dòng nghi vấn trong log:"
  echo "$hits" | tail -10 | sed 's/^/        /'
fi

info "9. RAM theo container (giới hạn thấp)"
docker stats --no-stream --format '  {{.Name}}: {{.MemUsage}} ({{.MemPerc}})' \
  | grep -E "^  ${PROJECT_NAME}-" || echo "  (không lấy được stats)"

info "10. RAM & disk hệ thống"
free -h | sed 's/^/  /'
echo ""
df -h / | sed 's/^/  /'

echo ""
echo "============================================"
echo "  KẾT QUẢ: $PASS OK / $FAIL FAIL"
if [[ "$FAIL" -eq 0 ]]; then
  echo "  ✅ HỆ THỐNG OK 100% — DONE"
  echo "============================================"
  exit 0
else
  echo "  ❌ CÓ $FAIL MỤC CẦN XEM LẠI (xem [FAIL] ở trên)"
  echo "============================================"
  exit 1
fi

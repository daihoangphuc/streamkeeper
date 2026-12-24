#!/usr/bin/env bash
# StreamKeeper — one-shot health check
# Chạy trong ~/streamkeeper: bash scripts/healthcheck.sh

set -uo pipefail
START_TS=$SECONDS

TARGET_ENV="${TARGET_ENV:-production}"
if [[ "$TARGET_ENV" = "staging" ]]; then
  COMPOSE=(docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.staging.yml)
  PROJECT_NAME="streamkeeper-staging"
  EDGE_PORT="${EDGE_PORT:-8088}"
else
  COMPOSE=(docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml)
  PROJECT_NAME="streamkeeper"
  EDGE_PORT="${EDGE_PORT:-8080}"
fi

PASS=0
FAIL=0
ok()   { printf '  [ OK ]  %s\n' "$1"; PASS=$((PASS+1)); }
bad()  { printf '  [FAIL]  %s\n' "$1"; FAIL=$((FAIL+1)); }
info() { printf '\n=== %s ===\n' "$1"; }

info "1. Container status"
# Gom toàn bộ container của project bằng 1 docker ps + 1 docker inspect thay
# vì nhiều lần `docker compose ps` (mỗi lần compose parse file rất chậm trên VPS).
declare -A SVC_STATUS=() SVC_HEALTH=() SVC_IMAGE=()
CONTAINER_ROWS=""
CIDS=()
if command -v docker >/dev/null 2>&1; then
  mapfile -t CIDS < <(docker ps -aq --filter "label=com.docker.compose.project=${PROJECT_NAME}" --filter "label=com.docker.compose.oneoff=False" 2>/dev/null || true)
  if (( ${#CIDS[@]} > 0 )); then
    CONTAINER_ROWS="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}|{{.Config.Image}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "${CIDS[@]}" 2>/dev/null || true)"
  fi
fi
while IFS='|' read -r svc image status health; do
  [[ -n "${svc:-}" ]] || continue
  if [[ -z "${SVC_STATUS[$svc]+x}" ]]; then
    SVC_STATUS[$svc]="$status"
    SVC_IMAGE[$svc]="$image"
    SVC_HEALTH[$svc]="$health"
  elif [[ "${SVC_STATUS[$svc]}" != "running" && "$status" = "running" ]]; then
    SVC_STATUS[$svc]="$status"
    SVC_IMAGE[$svc]="$image"
    SVC_HEALTH[$svc]="$health"
  elif [[ "${SVC_STATUS[$svc]}" = "running" && "$status" = "running" \
          && "${SVC_HEALTH[$svc]}" != "unhealthy" && "$health" = "unhealthy" ]]; then
    # Nếu có nhiều container cùng service, báo trạng thái xấu nhất.
    SVC_HEALTH[$svc]="$health"
  fi
done <<< "$CONTAINER_ROWS"

# telegram-bot-api là service optional (profile local-bot-api). Chỉ bắt buộc
# khi cấu hình thực sự dùng local Bot API / bật profile; mặc định Cloud Bot API
# thì container vắng mặt là bình thường, không được FAIL.
LOCAL_BOT_API_REQUIRED=0
if grep -Eq '^TELEGRAM_API_BASE=https?://telegram-bot-api' docker/.env backend/.env 2>/dev/null \
   || grep -Eq '^COMPOSE_PROFILES=.*local-bot-api' docker/.env 2>/dev/null; then
  LOCAL_BOT_API_REQUIRED=1
fi

check_service() {
  local s="$1" required="${2:-1}"
  if [[ -z "${SVC_STATUS[$s]+x}" ]]; then
    if [[ "$required" = "1" ]]; then
      bad "$s KHÔNG chạy -> not found"
    else
      ok "$s: không bật (dùng Cloud Bot API)"
    fi
    return
  fi
  local status="${SVC_STATUS[$s]}" health="${SVC_HEALTH[$s]}"
  if [[ "$status" = "restarting" ]]; then
    bad "$s đang restart loop -> status=$status${health:+ health=$health}"
  elif [[ "$status" != "running" ]]; then
    bad "$s KHÔNG chạy -> status=$status${health:+ health=$health}"
  elif [[ "$health" = "unhealthy" ]]; then
    bad "$s unhealthy -> status=$status health=$health"
  elif [[ "$health" != "$status" ]]; then
    ok "$s: running (health: $health)"
  else
    ok "$s: running"
  fi
}

check_service api 1
check_service worker 1
if [[ "$LOCAL_BOT_API_REQUIRED" -eq 1 ]]; then
  check_service telegram-bot-api 1
else
  check_service telegram-bot-api 0
fi
check_service caddy 1

info "2. Cùng một image tag (api/worker/caddy)"
# Only inspect the three compose-managed services. A standalone edge node (or
# any other container with "streamkeeper" in its name) may legitimately run a
# different tag and must not trigger a false alarm here.
tags="$(
  for svc in api worker caddy; do
    image="${SVC_IMAGE[$svc]:-}"
    if [[ -n "$image" ]]; then
      printf '%s\n' "${image##*:}"
    fi
  done | sort -u
)"
tagcount="$(printf '%s\n' "$tags" | grep -c . || true)"
if [[ "$tagcount" -eq 1 ]]; then
  ok "Tất cả image cùng tag: $tags"
else
  bad "Image tag không đồng bộ hoặc thiếu service:"
  if [[ -n "$tags" ]]; then
    printf '%s\n' "$tags" | sed 's/^/        /'
  fi
fi

info "3. Migration ở Alembic HEAD"
# One-off container (--rm --no-deps) thay vì exec vào cgroup API đang chạy.
# Module stdlib-only đọc Alembic revision + counts trong 1 lần chạy; fallback
# bootstrap CLI / Alembic CLI cho image cũ (rollback tag).
DB_EXISTS="unknown"
CUR_REV=""
HEAD_REV=""
MIG_SOURCE=""
MIG_OUT=""
USERS_COUNT=""
FILES_COUNT=""
TG_COUNT=""

MIG_OUT="$("${COMPOSE[@]}" run -T --rm --no-deps --entrypoint python api -m apps.migration_status --counts 2>/dev/null || true)"
if printf '%s\n' "$MIG_OUT" | grep -Eq '^db_exists=' && printf '%s\n' "$MIG_OUT" | grep -Eq '^head=.+'; then
  MIG_SOURCE="lite"
else
  MIG_OUT="$("${COMPOSE[@]}" run -T --rm --no-deps --entrypoint python api -m apps.bootstrap migration-status 2>/dev/null || true)"
  if printf '%s\n' "$MIG_OUT" | grep -Eq '^db_exists=' && printf '%s\n' "$MIG_OUT" | grep -Eq '^head=.+'; then
    MIG_SOURCE="bootstrap"
  fi
fi
if [[ -n "$MIG_SOURCE" ]]; then
  DB_EXISTS="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^db_exists=//p' | head -n1)"
  CUR_REV="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^current=//p' | head -n1)"
  HEAD_REV="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^head=//p' | head -n1)"
  if [[ "$MIG_SOURCE" = "lite" ]]; then
    USERS_COUNT="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^users=//p' | head -n1)"
    FILES_COUNT="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^files=//p' | head -n1)"
    TG_COUNT="$(printf '%s\n' "$MIG_OUT" | sed -n 's/^tg=//p' | head -n1)"
  fi
else
  ALEMBIC_OUT="$("${COMPOSE[@]}" run -T --rm --no-deps --entrypoint sh api -c 'alembic current 2>/dev/null; echo "__HEADS__"; alembic heads 2>/dev/null' 2>/dev/null || true)"
  ALEMBIC_CUR="$(printf '%s\n' "$ALEMBIC_OUT" | sed -n '/^__HEADS__$/q;p' | head -n1)"
  ALEMBIC_HEAD="$(printf '%s\n' "$ALEMBIC_OUT" | sed -n '/^__HEADS__$/,$p' | sed '1d' | head -n1)"
  CUR_REV="$(printf '%s' "$ALEMBIC_CUR" | awk '{print $1}')"
  HEAD_REV="$(printf '%s' "$ALEMBIC_HEAD" | awk '{print $1}')"
  if [[ -n "$CUR_REV" ]]; then
    DB_EXISTS="yes"
  fi
fi
if [[ -n "$CUR_REV" && -n "$HEAD_REV" && "$CUR_REV" = "$HEAD_REV" ]]; then
  ok "Alembic: ${CUR_REV} (head, db_exists=${DB_EXISTS})"
else
  bad "Alembic KHÔNG ở head. current=${CUR_REV:-<none>} head=${HEAD_REV:-<unknown>} db_exists=${DB_EXISTS}"
fi

info "4. API healthz & readyz + Worker health"
# Gọi qua Gateway trên host để không spawn process trong cgroup API/worker.
# 1 request /api/healthz duy nhất được dùng lại cho cả mục 4 và mục 6.
API_PROBE="$(curl -sS --max-time 5 -w '\n__HTTP_CODE__%{http_code}' "http://127.0.0.1:${EDGE_PORT}/api/healthz" 2>/dev/null || true)"
API_CODE="$(printf '%s\n' "$API_PROBE" | sed -n 's/.*__HTTP_CODE__//p' | tail -n1)"
API_BODY="$(printf '%s\n' "$API_PROBE" | sed '/__HTTP_CODE__/d')"
API_BODY="${API_BODY//$'\r'/}"
if [[ "$API_CODE" = "200" ]] && printf '%s' "$API_BODY" | grep -qi '"status":"ok"'; then
  ok "API healthz: $API_BODY"
else
  bad "API healthz lỗi (HTTP ${API_CODE:-000}): ${API_BODY:-no response}"
fi
api_ready="$(curl -fsS --max-time 5 "http://127.0.0.1:${EDGE_PORT}/readyz" 2>/dev/null || true)"
if printf '%s' "$api_ready" | grep -qi '"status":"ready"'; then
  ok "API readyz: $api_ready"
else
  bad "API readyz lỗi: ${api_ready:-no response}"
fi
worker_health="${SVC_HEALTH[worker]:-}"
if [[ "$worker_health" = "healthy" ]]; then
  ok "Worker health: $worker_health"
else
  bad "Worker healthcheck thất bại (${worker_health:-no container})"
fi

info "5. Pingora Gateway sẵn sàng (127.0.0.1:${EDGE_PORT})"
gw_resp="$(curl -fsS -o /dev/null -w '%{http_code}' "http://127.0.0.1:${EDGE_PORT}/" 2>/dev/null || true)"
if [[ "$gw_resp" = "200" ]]; then
  ok "Gateway trả HTTP 200 tại 127.0.0.1:${EDGE_PORT}"
else
  bad "Gateway không trả 200 (mã: ${gw_resp:-none})"
fi

info "6. Gateway proxy /api vào backend"
# Phân biệt 3 trường hợp: 200 + JSON backend = proxy OK;
# 200 + HTML = SPA fallback (/api/* KHÔNG được proxy);
# 502/503 = Gateway/backend lỗi -> KHÔNG được tính là OK.
if [[ "$API_CODE" = "200" ]] && printf '%s' "$API_BODY" | grep -Eq '^[[:space:]]*\{"status"[[:space:]]*:[[:space:]]*"ok"'; then
  ok "Gateway proxy /api vào backend (mã 200, body: $API_BODY)"
elif [[ "$API_CODE" = "200" ]]; then
  bad "HTTP 200 nhưng body không phải JSON backend -> SPA fallback: ${API_BODY:0:80}"
elif [[ -z "$API_CODE" || "$API_CODE" = "000" ]]; then
  bad "Không kết nối được 127.0.0.1:${EDGE_PORT}/api/healthz (mã: ${API_CODE:-none})"
else
  bad "/api/healthz trả mã $API_CODE (502/503 = backend lỗi) -> KHÔNG tính là proxy OK"
fi

info "7. SQLite DB sẵn sàng"
if [[ "$MIG_SOURCE" = "lite" ]]; then
  DB_SUMMARY="users=${USERS_COUNT} files=${FILES_COUNT} tg=${TG_COUNT}"
else
  DB_SUMMARY="$("${COMPOSE[@]}" run -T --rm --no-deps --entrypoint python api -c "import sqlite3;c=sqlite3.connect('file:/data/streamkeeper/streamkeeper.db?mode=ro',uri=True,timeout=5);print('users=%d files=%d tg=%d'%(c.execute('select count(*) from users').fetchone()[0],c.execute('select count(*) from recording_files').fetchone()[0],c.execute('select count(*) from telegram_objects').fetchone()[0]))" 2>/dev/null || true)"
fi
if printf '%s\n' "$DB_SUMMARY" | grep -Eq '^users=[0-9]+ files=[0-9]+ tg=[0-9]+$'; then
  ok "SQLite: $DB_SUMMARY"
else
  bad "SQLite không đọc được: ${DB_SUMMARY:-no response}"
fi

info "8. Quét log lỗi nghiêm trọng (200 dòng gần nhất)"
logs="$("${COMPOSE[@]}" logs --tail=200 api worker 2>/dev/null || true)"
errpat="Traceback|database is locked|connection refused|permission denied|no such table|FATAL|CRITICAL"
hits="$(printf '%s\n' "$logs" | grep -Ei "$errpat" || true)"
if [[ -z "$hits" ]]; then
  ok "Không có lỗi nghiêm trọng trong log"
else
  bad "Phát hiện dòng nghi vấn trong log:"
  # Lọc token/secret khỏi log trước khi in ra terminal.
  printf '%s\n' "$hits" | tail -10 \
    | sed -E 's/[0-9]{6,}:[A-Za-z0-9_-]{20,}/<redacted-token>/g; s/(bot_token|storage_bot_token|token|secret|password|api_key)=[^ &"]+/\1=<redacted>/Ig' \
    | sed 's/^/        /'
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
echo "  Thời gian: $((SECONDS - START_TS))s"
if [[ "$FAIL" -eq 0 ]]; then
  echo "  ✅ HỆ THỐNG OK 100% — DONE"
  echo "============================================"
  exit 0
else
  echo "  ❌ CÓ $FAIL MỤC CẦN XEM LẠI (xem [FAIL] ở trên)"
  echo "============================================"
  exit 1
fi

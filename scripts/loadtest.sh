#!/usr/bin/env bash
# ==============================================================================
# StreamKeeper - lightweight HTTP load test cho VPS 1 CPU / 1 GB RAM.
#
# Khác với measure.sh (chỉ đo thông số), script này TẠO TẢI THỰC để tìm ngưỡng
# chịu tải: tăng dần concurrency, đo p50/p95/p99, error rate và req/s.
#
# KHÔNG hardcode API key. Truyền qua env: API_KEY=sk_... ./scripts/loadtest.sh
# ==============================================================================
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:8080}"
# Comma-separated paths. Default: SPA qua Caddy + 1 route có auth & DB.
PATHS="${PATHS:-/,/api/v1/users/me}"
LEVELS="${LEVELS:-1,2,4,8,16,32}"
REQUESTS="${REQUESTS:-40}"
TIMEOUT="${TIMEOUT:-10}"
API_KEY="${API_KEY:-}"
INCLUDE_HEAVY="${INCLUDE_HEAVY:-0}"

WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

AUTH_ARGS=()
if [[ -n "$API_KEY" ]]; then
  AUTH_CFG="$WORK_DIR/curl-auth.cfg"
  (
    umask 077
    printf 'header = "Authorization: Bearer %s"\n' "$API_KEY" > "$AUTH_CFG"
  )
  chmod 600 "$AUTH_CFG"
  AUTH_ARGS=(-K "$AUTH_CFG")
fi

pct() {
  # $1 = file chứa các số đã sort, $2 = percentile (vd 50, 95, 99)
  awk -v p="$2" '
    { a[NR] = $1 }
    END {
      if (NR == 0) { printf "n/a"; exit }
      idx = int(NR * p / 100)
      if (idx < 1) idx = 1
      printf "%.3f", a[idx]
    }
  ' "$1"
}

run_batch() {
  local path="$1" concurrency="$2" requests="$3"
  local out="$WORK_DIR/results.txt"
  : > "$out"

  START=$(date +%s%N)
  seq 1 "$requests" | xargs -P "$concurrency" -I '{}' \
    curl -s -o /dev/null \
      --max-time "$TIMEOUT" \
      -w '%{time_total} %{http_code}\n' \
      "${AUTH_ARGS[@]}" \
      "${BASE_URL}${path}" >> "$out" || true
  END=$(date +%s%N)

  local total=$(( (END - START) / 1000000 ))
  local n
  n=$(wc -l < "$out")
  if [[ "$n" -eq 0 ]]; then
    echo "  concurrency=$concurrency  Không có response nào (timeout/network?)"
    return
  fi

  sort -n "$out" > "$WORK_DIR/sorted.txt"
  # Chỉ tính latency trên response 2xx/3xx; 4xx/5xx đếm riêng ở error rate.
  awk '$2 >= 200 && $2 < 400 { print $1 }' "$out" | sort -n > "$WORK_DIR/ok.txt"
  local errors
  errors=$(awk '$2 < 200 || $2 >= 400 { c++ } END { print c+0 }' "$out")

  printf '  concurrency=%-3s n=%-4s p50=%-8s p95=%-8s p99=%-8s errors=%-4s throughput=%ss\n' \
    "$concurrency" "$n" \
    "$(pct "$WORK_DIR/ok.txt" 50)s" \
    "$(pct "$WORK_DIR/ok.txt" 95)s" \
    "$(pct "$WORK_DIR/ok.txt" 99)s" \
    "$errors" \
    "$(awk -v n="$n" -v ms="$total" 'BEGIN { printf "%.1f", (ms > 0 ? n*1000/ms : 0) }')"
}

echo "===== StreamKeeper load test — $(date -u +%FT%TZ) ====="
echo "Base URL   : $BASE_URL"
echo "Paths      : $PATHS"
echo "Levels     : $LEVELS"
echo "Requests/level per path: $REQUESTS"
if [[ -n "$API_KEY" ]]; then
  echo "Auth       : Bearer <hidden> (${#API_KEY} chars)"
else
  echo "Auth       : none (bỏ qua route cần key nếu có)"
fi
echo "Heavy mode : $INCLUDE_HEAVY (discovery search – tốn request TikTok, chỉ bật khi cần)"
echo ""

IFS=',' read -ra PATH_LIST <<< "$PATHS"
IFS=',' read -ra LEVEL_LIST <<< "$LEVELS"
for path in "${PATH_LIST[@]}"; do
  if [[ "$path" == *"/api/v1/"* && -z "$API_KEY" ]]; then
    echo "--- SKIP $path (cần API_KEY) ---"
    continue
  fi
  echo "=== PATH $path ==="
  for c in "${LEVEL_LIST[@]}"; do
    run_batch "$path" "$c" "$REQUESTS"
  done
  echo ""
done

if [[ "$INCLUDE_HEAVY" = "1" ]]; then
  echo "=== HEAVY: /api/v1/discovery/search (có rate-limit + gọi TikTok) ==="
  for c in 1 2 4 8; do
    run_batch "/api/v1/discovery/search?platform=tiktok&query=nhan" "$c" 10
  done
  echo ""
fi

echo "--- Snapshot sau test ---"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  docker stats --no-stream --format '{{.Name}}: {{.MemUsage}} ({{.CPUPerc}} CPU)' || true
fi
free -m || true
echo ""
echo "===== xong ====="
echo "Giải thích: errors tăng ở route có auth là do RateLimitMiddleware (mặc định 180 req/phút/token),"
echo "không nhất thiết là quá tải CPU/RAM. Mở SSH thứ 2 chạy 'docker stats' để thấy đỉnh RAM/CPU."

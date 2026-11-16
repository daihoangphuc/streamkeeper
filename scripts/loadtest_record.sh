#!/usr/bin/env bash
# ==============================================================================
# StreamKeeper - stress test khả năng GHI HÌNH ĐỒNG THỜI.
#
# Cách dùng:
#   API_KEY=sk_... bash scripts/loadtest_record.sh handle1 handle2 handle3
#
# Script sẽ:
#   1. Tạo (hoặc giữ nguyên) các target TikTok theo handle truyền vào.
#   2. Theo dõi liên tục: RAM/CPU worker, số tiến trình ffmpeg, dung lượng
#      scratch, và log session/upload/finalize trong suốt DURATION giây.
#   3. In báo cáo cuối để bạn thấy đỉnh tải thực tế trên VPS 1GB/1CPU.
#
# LƯU Ý: chỉ track account ĐANG LIVE thì mới có recording. Tìm handle live ở
#        /discovery (badge LIVE) hoặc https://www.tiktok.com/live.
# ==============================================================================
set -euo pipefail

API_KEY="${API_KEY:?Vui lòng đặt API_KEY=sk_...}"
BASE_URL="${BASE_URL:-http://127.0.0.1:8080}"
DURATION="${DURATION:-600}"     # tổng thời gian theo dõi (giây)
INTERVAL="${INTERVAL:-5}"       # chu kỳ lấy mẫu (giây)

if [ "$#" -lt 1 ]; then
  echo "Dùng: API_KEY=sk_... $0 <handle1> <handle2> ..."
  exit 1
fi

COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
REPORT="$(mktemp)"
trap 'rm -f "$REPORT"' EXIT

echo "===== StreamKeeper recording stress test — $(date -u +%FT%TZ) ====="
echo "Targets: $*"
echo "Thời gian theo dõi: ${DURATION}s, mẫu mỗi ${INTERVAL}s"
echo ""

echo "--- 1. Tạo target ---"
for h in "$@"; do
  clean="${h#@}"
  resp=$(curl -sS -w '\n%{http_code}' -X POST "${BASE_URL}/api/v1/targets" \
    -H "Authorization: Bearer ${API_KEY}" \
    -H 'Content-Type: application/json' \
    -d "{\"platform\":\"tiktok\",\"username\":\"${clean}\"}" || true)
  code=$(printf '%s' "$resp" | tail -1)
  printf '  @%-28s HTTP %s\n' "$clean" "$code"
done
echo ""

echo "--- 2. Theo dõi (Ctrl+C để dừng sớm) ---"
END=$((SECONDS + DURATION))
while [ "$SECONDS" -lt "$END" ]; do
  TS=$(date '+%H:%M:%S')

  STATS=$($COMPOSE stats --no-stream --format '{{.Name}}: {{.MemUsage}} / {{.CPUPerc}}' 2>/dev/null \
    | grep -E 'worker|api-1|caddy' | tr '\n' ' ' || true)
  FFMPEG=$($COMPOSE exec -T worker sh -c 'pgrep -fc ffmpeg 2>/dev/null || echo 0' 2>/dev/null | tr -d '\r' || true)
  SCRATCH=$($COMPOSE exec -T worker sh -c 'du -sh /data/tmp 2>/dev/null | cut -f1' 2>/dev/null | tr -d '\r' || true)
  SESSIONS=$($COMPOSE logs --tail=150 worker 2>/dev/null \
    | grep -Eo 'session_start|claim_session|upload_progress|finalize|recording_started' \
    | sort | uniq -c | tr '\n' ' ' || true)

  LINE="[$TS] worker/api/caddy: $STATS | ffmpeg=${FFMPEG:-0} | scratch=${SCRATCH:-?} | events: $SESSIONS"
  echo "$LINE"
  printf '%s\n' "$LINE" >> "$REPORT"
  sleep "$INTERVAL"
done

echo ""
echo "===== Tóm tắt ====="
echo "Số mẫu: $(wc -l < "$REPORT")"
echo "Dòng cuối (trạng thái hiện tại):"
tail -1 "$REPORT" || true
echo ""
echo "Để xem chi tiết:"
echo "  $COMPOSE logs --tail=200 worker | grep -E 'recording|upload|finalize|locked|OOM'"
echo "  docker stats --no-stream"

#!/usr/bin/env bash
# StreamKeeper -- do luong RAM / CPU / thoi gian phan hoi TRUOC vs SAU khi toi uu.
# v2: them uptime container (de biet so sanh co cong bang khong), warm-up truoc
#     khi do latency, lay median cua 10 lan, va do /healthz THAT (ben trong
#     container api) thay vi mot URL 404.
#
#   bash scripts/measure.sh before
#   bash scripts/measure.sh after
#   diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt

set -uo pipefail
umask 077

LABEL="${1:-run}"
if [[ ! "$LABEL" =~ ^[A-Za-z0-9._-]{1,64}$ ]]; then
  echo "ERROR: Invalid label (allowed: [A-Za-z0-9._-], max 64 chars)" >&2
  exit 2
fi
OUT="$(mktemp "/tmp/sk-measure-${LABEL}.XXXXXX.txt")"
BASE="http://127.0.0.1:8080"
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"

# Do n lan mot URL roi in min/median (bo qua lan dau tien = warm-up).
measure_url() {
  local label="$1" url="$2" n="${3:-10}"
  local times=() t code
  code=$(curl -s -o /dev/null -w '%{http_code}' "$url")
  curl -s -o /dev/null "$url"; curl -s -o /dev/null "$url"   # warm-up
  for _ in $(seq "$n"); do
    t=$(curl -s -o /dev/null -w '%{time_total}' "$url")
    times+=("$t")
  done
  local sorted median min
  sorted=$(printf '%s\n' "${times[@]}" | sort -n)
  min=$(printf '%s' "$sorted" | head -1)
  median=$(printf '%s' "$sorted" | awk '{a[NR]=$1} END {print a[int((NR+1)/2)]}')
  printf '  %-34s code=%s  min=%ss  median=%ss  (n=%s)\n' "$label" "$code" "$min" "$median" "$n"
}

{
  echo "===== StreamKeeper measure [$LABEL] -- $(date -Is) ====="

  echo
  echo "--- 0. Uptime container (QUAN TRONG: chi so sanh khi ca 2 lan deu chay on dinh >15 phut) ---"
  docker ps --format '  {{.Names}}: up {{.RunningFor}}' --filter name=streamkeeper

  echo
  echo "--- 1. RAM he thong (MB) ---"
  free -m

  echo
  echo "--- 2. Swap ---"
  swapon --show 2>/dev/null || echo "  (khong co swap)"
  echo "  vm.swappiness = $(cat /proc/sys/vm/swappiness 2>/dev/null)"

  echo
  echo "--- 3. RAM/CPU tung container (snapshot) ---"
  docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'

  echo
  echo "--- 4. Load average ---"
  cat /proc/loadavg

  echo
  echo "--- 5. Thoi gian phan hoi (da warm-up, lay median/10 lan) ---"
  measure_url "index.html qua Pingora Gateway" "$BASE/" 10
  measure_url "proxy /api (404, do overhead)" "$BASE/api/v1/__ping__" 10

  echo
  echo "--- 5b. /healthz THAT ben trong container api (co truy van DB) ---"
  $COMPOSE exec -T api sh -c '
    curl -fsS -o /dev/null http://localhost:8000/healthz;
    for i in 1 2 3 4 5; do
      curl -fsS -o /dev/null -w "  healthz lan $i: total=%{time_total}s\n" http://localhost:8000/healthz;
    done' 2>/dev/null || echo "  (khong exec duoc vao container api)"

  echo
  echo "--- 6. Header cua index.html ---"
  curl -s -D - -o /dev/null "$BASE/" | grep -iE 'HTTP/|cache-control|content-encoding|vary' | tr -d '\r'

  echo
  echo "--- 7. Static co duoc phuc vu ban NEN SAN khong ---"
  ASSET=$(curl -s "$BASE/" | grep -oE '/assets/[A-Za-z0-9_.-]+\.js' | head -1)
  echo "  asset thu nghiem: ${ASSET:-<khong tim thay>}"
  if [[ -n "${ASSET:-}" ]]; then
    for enc in br gzip zstd identity; do
      line=$(curl -s -D - -o /dev/null -H "Accept-Encoding: $enc" "$BASE${ASSET}" \
             | grep -iE 'content-encoding|content-length' | tr -d '\r' | paste -sd' ')
      printf '  [%-8s] %s\n' "$enc" "$line"
    done
    echo "  -\> ky vong: br/gzip/zstd deu co Content-Encoding tuong ung va nho hon identity."
  fi

  echo
  echo "--- 8. Dung luong log Docker (phai bi chan boi max-size 10m x 3) ---"
  sudo -n du -sh /var/lib/docker/containers 2>/dev/null || du -sh /var/lib/docker/containers 2>/dev/null || echo "  (can quyen root)"

  echo
  echo "--- 9. Dia ---"
  df -h /

  echo
  echo "===== het [$LABEL] ====="
} | tee "$OUT"

echo
echo "Da luu: $OUT"
echo "So sanh: diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt"

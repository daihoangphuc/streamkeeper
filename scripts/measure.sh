#!/usr/bin/env bash
# StreamKeeper -- do luong RAM / CPU / thoi gian phan hoi TRUOC vs SAU khi toi uu.
# Chay tren VPS, trong thu muc ~/streamkeeper
#
#   bash scripts/measure.sh before   # chay TRUOC khi deploy ban toi uu
#   bash scripts/measure.sh after    # chay SAU khi deploy
#   diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt

set -uo pipefail

LABEL="${1:-run}"
OUT="/tmp/sk-measure-${LABEL}.txt"
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"

{
  echo "===== StreamKeeper measure [$LABEL] -- $(date -Is) ====="

  echo
  echo "--- 1. RAM he thong (MB) ---"
  free -m

  echo
  echo "--- 2. Swap dang dung ---"
  swapon --show 2>/dev/null || echo "(khong co swap)"
  echo "vm.swappiness = $(cat /proc/sys/vm/swappiness 2>/dev/null)"

  echo
  echo "--- 3. RAM/CPU tung container (snapshot) ---"
  docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}'

  echo
  echo "--- 4. Load average ---"
  cat /proc/loadavg

  echo
  echo "--- 5. Thoi gian phan hoi API (5 lan, /healthz qua Caddy) ---"
  for i in 1 2 3 4 5; do
    curl -s -o /dev/null -w "  lan $i: total=%{time_total}s ttfb=%{time_starttransfer}s code=%{http_code}\n" \
      http://127.0.0.1:8080/api/v1/health/healthz 2>/dev/null \
      || curl -s -o /dev/null -w "  lan $i: total=%{time_total}s ttfb=%{time_starttransfer}s code=%{http_code}\n" \
         http://127.0.0.1:8080/healthz
  done

  echo
  echo "--- 6. Tai index.html + kiem tra Cache-Control ---"
  curl -s -D - -o /dev/null http://127.0.0.1:8080/ | grep -iE 'HTTP/|cache-control|content-encoding|vary'

  echo
  echo "--- 7. Kiem tra static da duoc phuc vu ban NEN SAN (br) ---"
  ASSET=$(curl -s http://127.0.0.1:8080/ | grep -oE '/assets/[A-Za-z0-9_.-]+\.js' | head -1)
  echo "  asset thu nghiem: ${ASSET:-<khong tim thay>}"
  if [ -n "${ASSET:-}" ]; then
    echo "  [br]  "$(curl -s -D - -o /dev/null -H 'Accept-Encoding: br'   "http://127.0.0.1:8080${ASSET}" | grep -iE 'content-encoding|content-length' | tr -d '\r' | paste -sd' ')
    echo "  [gzip]"$(curl -s -D - -o /dev/null -H 'Accept-Encoding: gzip' "http://127.0.0.1:8080${ASSET}" | grep -iE 'content-encoding|content-length' | tr -d '\r' | paste -sd' ')
  fi

  echo
  echo "--- 8. Dung luong log Docker ---"
  sudo du -sh /var/lib/docker/containers 2>/dev/null || du -sh /var/lib/docker/containers 2>/dev/null || echo "(can quyen root de do)"

  echo
  echo "--- 9. Dung luong o dia ---"
  df -h / | tail -n +1

  echo
  echo "===== het [$LABEL] ====="
} | tee "$OUT"

echo
echo "Da luu ket qua vao: $OUT"
echo "So sanh truoc/sau:  diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt"

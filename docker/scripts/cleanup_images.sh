#!/usr/bin/env bash
#
# Dọn image Docker cũ trên VPS 1GB RAM / đĩa 45GB.
#
# Dùng được ở 2 chỗ:
#   - cuối bước deploy (CI gọi sau khi deploy thành công), và
#   - cronjob / workflow định kỳ (chạy mỗi ngày).
#
# Nguyên tắc an toàn:
#   1. LUÔN giữ 3 tag: tag đang chạy, tag last-good (để rollback) và :latest.
#   2. Xoá NGAY mọi image dự án không nằm trong 3 tag trên (deploy liên tục
#      trong ngày vẫn không đọng lại hàng GB).
#   3. `docker image prune -af --filter until=24h` chỉ dùng cho image KHÔNG phải
#      dự án, và loại trừ label `org.opencontainers.image.revision` (label CI gắn
#      cho mọi image streamkeeper) -> không mất ảnh rollback.
#
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/streamkeeper}"
ENV_FILE="$APP_DIR/docker/.env"
LAST_GOOD_FILE="$APP_DIR/docker/.last_good_tag"

# Đọc giá trị mà không source file (tránh chạy nhầm shell code từ secret).
get_env() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^${1}=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- | tr -d '\042\047'
}

IMAGE_REPO="$(get_env IMAGE_REPO)"
IMAGE_TAG="$(get_env IMAGE_TAG)"
PREV_TAG=""
if [ -f "$LAST_GOOD_FILE" ]; then
  PREV_TAG="$(tr -d '[:space:]' < "$LAST_GOOD_FILE")"
fi

if ! docker info >/dev/null 2>&1; then
  echo "WARN: Docker daemon không accessible — bỏ qua cleanup."
  exit 0
fi

echo "=== Docker cleanup @ $(date -u '+%F %T UTC') ==="
echo "Disk trước:"; df -h / | tail -n 1

# --- 1. Image dự án: xoá mọi tag không phải current / last-good / latest.
if [ -n "$IMAGE_REPO" ] && [ -n "$IMAGE_TAG" ]; then
  REMOVED=$(
    docker image ls \
      --filter "reference=${IMAGE_REPO}/streamkeeper-backend:*" \
      --filter "reference=${IMAGE_REPO}/streamkeeper-caddy:*" \
      --format '{{.Tag}} {{.ID}}' \
      | awk -v cur="$IMAGE_TAG" -v prev="$PREV_TAG" \
          '$1 != cur && $1 != prev && $1 != "latest" {print $2}' \
      | sort -u || true
  )
  if [ -n "$REMOVED" ]; then
    # docker rmi từ chối image vẫn được giữ bởi container ĐÃ DỪNG; `|| true` cũ
    # nuốt lỗi rồi vẫn in "Đã xoá" -> image không bao giờ thoát disk.
    # Chỉ prune container stopped THUỐC PROJECT này (tag old stable).
    docker container prune -f \
      --filter 'label=com.docker.compose.project=streamkeeper' >/dev/null 2>&1 || true
    DELETED=0
    for id in $REMOVED; do
      docker rmi "$id" >/dev/null 2>&1 && DELETED=$((DELETED + 1))
    done
    echo "Đã xoá ${DELETED}/$(echo "$REMOVED" | wc -l) image dự án cũ."
  else
    echo "Không có image dự án cũ cần xoá."
  fi
  echo "Giữ lại: ${IMAGE_TAG} (current), ${PREV_TAG:-<none>} (last-good), latest."
else
  echo "WARN: thiếu IMAGE_REPO/IMAGE_TAG trong docker/.env — bỏ qua cleanup image dự án."
fi

# --- 2. Dangling layer (image không tag) — an toàn, không đụng image đang dùng.
docker image prune -f >/dev/null 2>&1 || true

# --- 3. Image bên thứ ba không dùng >24h (vd telegram-bot-api:latest, watchtower cũ).
#     Loại trừ image do CI build để không mất bản rollback.
docker image prune -af \
  --filter "until=24h" \
  --filter "label!=org.opencontainers.image.revision" >/dev/null 2>&1 || true

echo "Disk sau:"; df -h / | tail -n 1
echo "=== Cleanup xong ==="

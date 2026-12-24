#!/usr/bin/env bash
#
# Dọn image Docker cũ trên VPS 1GB RAM / đĩa 45GB.
#
# Dùng được ở 2 chỗ:
#   - cuối bước deploy (CI gọi sau khi deploy thành công), và
#   - cronjob / workflow định kỳ (chạy mỗi ngày).
#
# Nguyên tắc an toàn:
#   1. LUÔN giữ tag đang chạy, tag last-good (cả production lẫn staging) và :latest.
#   2. Xoá NGAY mọi image dự án không nằm trong các tag được bảo vệ.
#   3. `docker image prune -af --filter until=24h` chỉ dùng cho image KHÔNG phải
#      dự án, và loại trừ label `org.opencontainers.image.revision` -> không mất ảnh rollback.
#
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/streamkeeper}"
PROJECT_NAME="${PROJECT_NAME:-streamkeeper}"
# Deploy gọi script này mỗi lần swap: chỉ cần dọn image dự án cũ. Prune toàn
# cục (dangling + image bên thứ ba >24h) để cron hằng ngày làm (CLEANUP_GLOBAL=1),
# tránh quét Docker daemon nhiều lần trên VPS 1 GiB RAM.
CLEANUP_GLOBAL="${CLEANUP_GLOBAL:-1}"
ENV_FILE="$APP_DIR/docker/.env"
LAST_GOOD_FILE="$APP_DIR/docker/.last_good_tag"

# Đọc giá trị mà không source file (tránh chạy nhầm shell code từ secret).
get_env_from() {
  local file="$1" key="$2"
  [[ -f "$file" ]] || return 0
  (grep -E "^${key}=" "$file" || true) | tail -n 1 | cut -d= -f2- | tr -d '\042\047'
}

IMAGE_REPO="$(get_env_from "$ENV_FILE" IMAGE_REPO)"
IMAGE_TAG="$(get_env_from "$ENV_FILE" IMAGE_TAG)"
PREV_TAG=""
if [[ -f "$LAST_GOOD_FILE" ]]; then
  PREV_TAG="$(tr -d '[:space:]' < "$LAST_GOOD_FILE")"
fi

# Bảo vệ thêm tag đang chạy/last-good của môi trường còn lại (staging vs production)
OTHER_DIR="$HOME/streamkeeper-staging"
if [[ "$APP_DIR" = "$HOME/streamkeeper-staging" ]]; then
  OTHER_DIR="$HOME/streamkeeper"
fi
OTHER_TAG="$(get_env_from "$OTHER_DIR/docker/.env" IMAGE_TAG)"
OTHER_PREV_TAG=""
if [[ -f "$OTHER_DIR/docker/.last_good_tag" ]]; then
  OTHER_PREV_TAG="$(tr -d '[:space:]' < "$OTHER_DIR/docker/.last_good_tag")"
fi

if ! docker info >/dev/null 2>&1; then
  echo "WARN: Docker daemon không accessible — bỏ qua cleanup."
  exit 0
fi

echo "=== Docker cleanup [$PROJECT_NAME] @ $(date -u '+%F %T UTC') ==="
echo "Disk trước:"; df -h / | tail -n 1

# --- 1. Image dự án: xoá mọi tag không phải current / last-good / staging / latest.
if [[ -n "$IMAGE_REPO" && -n "$IMAGE_TAG" ]]; then
  REMOVED=$(
    docker image ls \
      --filter "reference=${IMAGE_REPO}/streamkeeper-backend:*" \
      --filter "reference=${IMAGE_REPO}/streamkeeper-caddy:*" \
      --format '{{.Tag}} {{.Repository}}:{{.Tag}}' \
      | awk -v cur="$IMAGE_TAG" -v prev="$PREV_TAG" -v ocur="$OTHER_TAG" -v oprev="$OTHER_PREV_TAG" \
          '$1 != cur && $1 != prev && $1 != ocur && $1 != oprev && $1 != "latest" && $1 != "<none>" {print $2}' \
      | sort -u || true
  )
  if [[ -n "$REMOVED" ]]; then
    # Chỉ prune container stopped THUỘC PROJECT đang triển khai.
    docker container prune -f \
      --filter "label=com.docker.compose.project=${PROJECT_NAME}" >/dev/null 2>&1 || true
    DELETED=0
    TOTAL=0
    for ref in $REMOVED; do
      TOTAL=$((TOTAL + 1))
      if docker rmi "$ref" >/dev/null 2>&1; then
        DELETED=$((DELETED + 1))
      fi
    done
    echo "Đã xoá ${DELETED}/${TOTAL} image dự án cũ."
  else
    echo "Không có image dự án cũ cần xoá."
  fi
  echo "Giữ lại: ${IMAGE_TAG} (current), ${PREV_TAG:-<none>} (last-good), ${OTHER_TAG:-<none>} (peer), latest."
else
  echo "WARN: thiếu IMAGE_REPO/IMAGE_TAG trong docker/.env — bỏ qua cleanup image dự án."
fi

# --- 2. Prune toàn cục: chỉ chạy ở cron hằng ngày (CLEANUP_GLOBAL=1). ---
if [[ "$CLEANUP_GLOBAL" = "1" ]]; then
  # --- 2. Dangling layer (image không tag) — an toàn, không đụng image đang dùng.
  docker image prune -f >/dev/null 2>&1 || true

  # --- 3. Image bên thứ ba không dùng >24h.
  #     Loại trừ image do CI build để không mất bản rollback.
  docker image prune -af \
    --filter "until=24h" \
    --filter "label!=org.opencontainers.image.revision" >/dev/null 2>&1 || true
else
  echo "Bỏ qua prune toàn cục (CLEANUP_GLOBAL=0); cron hằng ngày sẽ dọn dangling/third-party."
fi

echo "Disk sau:"; df -h / | tail -n 1
echo "=== Cleanup xong ==="

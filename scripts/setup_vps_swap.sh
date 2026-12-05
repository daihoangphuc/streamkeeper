#!/usr/bin/env bash
# ==============================================================================
# StreamKeeper - VPS Swap & Kernel Optimization Script
# Giúp tạo bộ nhớ đệm ảo Swap 2GB trên VPS 1GB RAM và tinh chỉnh hạt nhân Linux
# chống tràn RAM (OOM) khi xử lý video livestream / FFmpeg.
# ==============================================================================

set -euo pipefail

echo "========================================================"
echo "  STREAMKEEPER - CẤU HÌNH SWAP & TỐI ƯU VPS LINUX       "
echo "========================================================"

if [[ "$EUID" -ne 0 ]]; then
  echo "❌ Vui lòng chạy lệnh với quyền sudo hoặc root!"
  echo "Ví dụ: sudo bash $0"
  exit 1
fi

SWAP_SIZE="${1:-2G}"
SWAP_PATH="/swapfile"

CURRENT_SWAP=$(free -m | awk '/Swap:/ {print $2}')
echo "ℹ️ Dung lượng Swap hiện tại: ${CURRENT_SWAP} MB"

if [[ "${CURRENT_SWAP}" -ge 1024 ]]; then
  echo "✅ VPS đã có ít nhất 1GB Swap (${CURRENT_SWAP} MB). Không cần tạo mới!"
else
  echo "⚙️ Đang tiến hành tạo ${SWAP_SIZE} Swap tại ${SWAP_PATH}..."
  swapoff "${SWAP_PATH}" 2>/dev/null || true

  if ! fallocate -l "${SWAP_SIZE}" "${SWAP_PATH}" 2>/dev/null; then
    echo "⚠️ fallocate không khả dụng, chuyển sang dùng dd (vui lòng chờ vài giây)..."
    if [[ "${SWAP_SIZE}" =~ ^([0-9]+)G$ ]]; then
      SWAP_SIZE_MB=$((BASH_REMATCH[1] * 1024))
    elif [[ "${SWAP_SIZE}" =~ ^([0-9]+)M$ ]]; then
      SWAP_SIZE_MB=${BASH_REMATCH[1]}
    else
      SWAP_SIZE_MB=2048
    fi
    dd if=/dev/zero of="${SWAP_PATH}" bs=1M count="${SWAP_SIZE_MB}" status=progress
  fi

  chmod 600 "${SWAP_PATH}"
  mkswap "${SWAP_PATH}"
  swapon -p 10 "${SWAP_PATH}" 2>/dev/null || swapon "${SWAP_PATH}"

  if ! grep -Eq "^[[:space:]]*${SWAP_PATH}[[:space:]]" /etc/fstab; then
    echo "${SWAP_PATH} none swap sw,pri=10 0 0" >> /etc/fstab
    echo "✅ Đã thêm ${SWAP_PATH} vào /etc/fstab để tự kích hoạt khi khởi động lại VPS."
  fi
fi

# Cấu hình zram (nén RAM bằng zstd, priority 100 > swapfile priority 10) để tận dụng
# 2 vCPU giải nén nhanh gấp ~50x so với đẩy page sang disk khi có burst FFmpeg/export.
# Best-effort: bỏ qua êm nếu kernel VPS (vd OpenVZ/LXC) không hỗ trợ module zram.
ZRAM_MB="${ZRAM_SIZE_MB:-384}"
if ! swapon --show=NAME 2>/dev/null | grep -q "zram"; then
  if modprobe zram 2>/dev/null && [[ -d /sys/block/zram0 ]]; then
    echo "⚙️ Đang kích hoạt zram ${ZRAM_MB}MB (zstd, pri=100)..."
    swapoff /dev/zram0 2>/dev/null || true
    echo 1 > /sys/block/zram0/reset 2>/dev/null || true
    echo zstd > /sys/block/zram0/comp_algorithm 2>/dev/null || true
    echo "$((ZRAM_MB * 1024 * 1024))" > /sys/block/zram0/disksize 2>/dev/null || true
    if mkswap /dev/zram0 >/dev/null 2>&1 && swapon -p 100 /dev/zram0 2>/dev/null; then
      echo "✅ Đã kích hoạt /dev/zram0 (${ZRAM_MB}MB, zstd, pri=100)."
    else
      echo "⚠️ Không thể kích hoạt /dev/zram0 trên kernel này (bỏ qua, dùng swapfile)."
    fi
  else
    echo "ℹ️ Kernel không hỗ trợ module zram — giữ nguyên /swapfile."
  fi
else
  echo "✅ zram đã được bật sẵn."
fi

echo "⚙️ Đang tối ưu thông số kernel Linux (RAM, Disk I/O & TCP BBR video streaming)..."
apply_sysctl() {
  local key="$1"
  local val="$2"
  sysctl -w "${key}=${val}" >/dev/null 2>&1 || echo "WARN: không set được ${key}=${val} lúc chạy (có thể có hiệu lực sau reboot hoặc kernel container giới hạn)"
  local escaped_key
  escaped_key=$(printf '%s' "${key}" | sed 's/\./\\./g')
  sed -i -E "/^[[:space:]]*#?[[:space:]]*${escaped_key}[[:space:]]*=/d" /etc/sysctl.conf
  printf '%s=%s\n' "${key}" "${val}" >> /etc/sysctl.conf
}

# Bộ nhớ & Disk writeback mượt trên VPS 1 GB RAM (tránh khựng I/O khi FFmpeg/tg_cache ghi)
apply_sysctl vm.swappiness 10
apply_sysctl vm.vfs_cache_pressure 50
apply_sysctl vm.dirty_background_ratio 5
apply_sysctl vm.dirty_ratio 15

# Mạng & Video Streaming: TCP BBR + tắt slow-start sau idle để giữa các segment HLS không tụt tốc độ
if modprobe tcp_bbr 2>/dev/null || grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
  apply_sysctl net.core.default_qdisc fq
  apply_sysctl net.ipv4.tcp_congestion_control bbr
else
  echo "ℹ️ Kernel chưa hỗ trợ TCP BBR — giữ nguyên congestion control mặc định."
fi
apply_sysctl net.ipv4.tcp_slow_start_after_idle 0
apply_sysctl net.core.somaxconn 1024

echo ""
echo "========================================================"
echo "🎉 HOÀN TẤT TỐI ƯU VPS! THÔNG TIN TÀI NGUYÊN HIỆN TẠI: "
echo "========================================================"
free -h
echo ""
echo "✅ VPS của bạn đã được bảo vệ an toàn khỏi lỗi Out-Of-Memory (OOM)!"

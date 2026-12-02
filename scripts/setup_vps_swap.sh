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

echo "⚙️ Đang tối ưu thông số kernel Linux..."
# Best-effort runtime apply — kernel container hoá có thể từ chối ghi;
# set -e ở đầu file sẽ abort nếu để sysctl trần, làm mất luôn bước persist.
sysctl vm.swappiness=10 || echo "WARN: không set được vm.swappiness lúc chạy (có hiệu lực sau reboot)"
sysctl vm.vfs_cache_pressure=50 || echo "WARN: không set được vm.vfs_cache_pressure lúc chạy (có hiệu lực sau reboot)"

# Xoá mọi dòng cũ (kể cả dòng bị comment / trùng) rồi ghi lại đúng 1 dòng active.
# grep -q cũ khớp cả "#vm.swappiness=..." rồi sed không sửa được -> mất setting sau reboot.
sed -i -E '/^[[:space:]]*#?[[:space:]]*vm\.swappiness[[:space:]]*=/d' /etc/sysctl.conf
printf 'vm.swappiness=10\n' >> /etc/sysctl.conf

sed -i -E '/^[[:space:]]*#?[[:space:]]*vm\.vfs_cache_pressure[[:space:]]*=/d' /etc/sysctl.conf
printf 'vm.vfs_cache_pressure=50\n' >> /etc/sysctl.conf

echo ""
echo "========================================================"
echo "🎉 HOÀN TẤT TỐI ƯU VPS! THÔNG TIN TÀI NGUYÊN HIỆN TẠI: "
echo "========================================================"
free -h
echo ""
echo "✅ VPS của bạn đã được bảo vệ an toàn khỏi lỗi Out-Of-Memory (OOM)!"

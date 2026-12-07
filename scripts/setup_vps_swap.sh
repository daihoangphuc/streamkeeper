#!/usr/bin/env bash
# ==============================================================================
# StreamKeeper - VPS Swap, Compressed Memory & Kernel Optimization Script
# Tối ưu hóa cho Ubuntu 2 vCPU / 1 GB RAM cố định dựa trên các nghiên cứu:
#   - Alibaba Group & Zhejiang Univ. (USENIX ATC 2026): Zswap compressed memory
#   - Meta TMO (ASPLOS 2022): zswap + shrinker_enabled proactive offload
#   - Google Linux MM: Multi-Gen LRU (MGLRU) giảm refault & OOM trên RAM thấp
#   - Cloudflare & Netflix: TCP BBR + fq + TCP_NOTSENT_LOWAT + khóa trần sk_buff
# ==============================================================================

set -euo pipefail

echo "========================================================"
echo "  STREAMKEEPER - TỐI ƯU KERNEL & BỘ NHỚ VPS 1GB/2CPU    "
echo "========================================================"

if [[ "$EUID" -ne 0 ]]; then
  echo "❌ Vui lòng chạy lệnh với quyền sudo hoặc root!"
  echo "Ví dụ: sudo bash $0"
  exit 1
fi

SWAP_SIZE="${1:-2G}"
if [[ ! "$SWAP_SIZE" =~ ^[1-9][0-9]*[GM]$ ]]; then
  echo "❌ SWAP_SIZE không hợp lệ (ví dụ: 2G hoặc 2048M): ${SWAP_SIZE}" >&2
  exit 2
fi
SWAP_PATH="/swapfile"

CURRENT_SWAP=$(free -m | awk '/Swap:/ {print $2}')
echo "ℹ️ Dung lượng Swap hiện tại: ${CURRENT_SWAP} MB"

if [[ "${CURRENT_SWAP}" -ge 1024 ]]; then
  echo "✅ VPS đã có ít nhất 1GB Swap (${CURRENT_SWAP} MB). Không cần tạo mới!"
else
  echo "⚙️ Đang tiến hành tạo ${SWAP_SIZE} Swap tại ${SWAP_PATH}..."
  swapoff "${SWAP_PATH}" 2>/dev/null || true

  (
    umask 077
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
  )

  chmod 600 "${SWAP_PATH}"
  mkswap "${SWAP_PATH}"
  swapon -p 10 "${SWAP_PATH}" 2>/dev/null || swapon "${SWAP_PATH}"

  if ! grep -Eq "^[[:space:]]*${SWAP_PATH}[[:space:]]" /etc/fstab; then
    echo "${SWAP_PATH} none swap sw,pri=10 0 0" >> /etc/fstab
    echo "✅ Đã thêm ${SWAP_PATH} vào /etc/fstab để tự kích hoạt khi khởi động lại VPS."
  fi
fi

# ------------------------------------------------------------------------------
# 1. Bộ nhớ nén: Ưu tiên zswap (zstd + zsmalloc + shrinker_enabled=Y trên Linux 6.8+)
#    đứng trước /swapfile để tránh priority inversion giữa zram và disk swap.
#    Tự động fallback sang zram (512MB zstd, pri=100) nếu kernel không hỗ trợ zswap.
# ------------------------------------------------------------------------------
COMP_MODE="none"
ZSWAP_PARAMS="/sys/module/zswap/parameters"
if [[ -d "${ZSWAP_PARAMS}" && -w "${ZSWAP_PARAMS}/enabled" ]]; then
  echo "⚙️ Phát hiện kernel hỗ trợ zswap — kiểm tra xung đột zram trước khi kích hoạt..."
  # Tắt & mask mọi unit zram (kể cả systemd-zram-generator `dev-zram0.swap` của Ubuntu 22.04)
  # để tránh systemd tự bật lại /dev/zram0 gây nén kép với zswap.
  for zsvc in streamkeeper-zram.service zram-config.service zramswap.service systemd-zram-setup@zram0.service dev-zram0.swap; do
    systemctl disable --now "${zsvc}" >/dev/null 2>&1 || true
  done
  systemctl mask dev-zram0.swap systemd-zram-setup@zram0.service >/dev/null 2>&1 || true
  if swapon --show=NAME 2>/dev/null | grep -q "zram"; then
    if swapoff /dev/zram0 2>/dev/null; then
      echo 1 > /sys/block/zram0/reset 2>/dev/null || true
      echo "✅ Đã tắt /dev/zram0 cũ (và mask dev-zram0.swap) để tránh nén kép."
    else
      echo "⚠️ /dev/zram0 đang bận chưa swapoff ngay được — tạm giữ zswap=N để TUYỆT ĐỐI tránh nén kép (sẽ sạch sau reboot)."
      echo N > "${ZSWAP_PARAMS}/enabled" 2>/dev/null || true
      COMP_MODE="zram"
    fi
  fi

  if [[ "${COMP_MODE}" == "none" ]] && ! swapon --show=NAME 2>/dev/null | grep -q "zram"; then
    modprobe zstd_compress 2>/dev/null || true
    modprobe zsmalloc 2>/dev/null || true
    echo zsmalloc > "${ZSWAP_PARAMS}/zpool" 2>/dev/null || true
    echo zstd > "${ZSWAP_PARAMS}/compressor" 2>/dev/null || echo lz4 > "${ZSWAP_PARAMS}/compressor" 2>/dev/null || true
    echo 35 > "${ZSWAP_PARAMS}/max_pool_percent" 2>/dev/null || true
    if [[ -w "${ZSWAP_PARAMS}/shrinker_enabled" ]]; then
      echo Y > "${ZSWAP_PARAMS}/shrinker_enabled" 2>/dev/null || true
    fi
    if echo Y > "${ZSWAP_PARAMS}/enabled" 2>/dev/null; then
      COMP_MODE="zswap"
      echo "✅ Đã kích hoạt zswap (compressor=$(cat "${ZSWAP_PARAMS}/compressor" 2>/dev/null || echo '?'), zpool=$(cat "${ZSWAP_PARAMS}/zpool" 2>/dev/null || echo '?'), pool=35%)."
    fi
  fi
fi

ZRAM_MB="${ZRAM_SIZE_MB:-512}"
if [[ ! "$ZRAM_MB" =~ ^[1-9][0-9]*$ ]]; then
  echo "❌ ZRAM_SIZE_MB không hợp lệ (số nguyên dương MB): ${ZRAM_MB}" >&2
  exit 2
fi
if [[ "${COMP_MODE}" == "none" ]]; then
  if ! swapon --show=NAME 2>/dev/null | grep -q "zram"; then
    if modprobe zram 2>/dev/null && [[ -d /sys/block/zram0 ]]; then
      echo "⚙️ Đang kích hoạt zram ${ZRAM_MB}MB (zstd, pri=100)..."
      swapoff /dev/zram0 2>/dev/null || true
      echo 1 > /sys/block/zram0/reset 2>/dev/null || true
      echo zstd > /sys/block/zram0/comp_algorithm 2>/dev/null || true
      echo "$((ZRAM_MB * 1024 * 1024))" > /sys/block/zram0/disksize 2>/dev/null || true
      if mkswap /dev/zram0 >/dev/null 2>&1 && swapon -p 100 /dev/zram0 2>/dev/null; then
        COMP_MODE="zram"
        echo "✅ Đã kích hoạt /dev/zram0 (${ZRAM_MB}MB, zstd, pri=100)."
        if command -v systemctl >/dev/null 2>&1 && [[ -d /etc/systemd/system ]]; then
          cat > /etc/systemd/system/streamkeeper-zram.service <<EOF
[Unit]
Description=StreamKeeper zram swap (${ZRAM_MB}MB zstd)
After=local-fs.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'modprobe zram && echo 1 > /sys/block/zram0/reset && (echo zstd > /sys/block/zram0/comp_algorithm || true) && echo $((${ZRAM_MB} * 1024 * 1024)) > /sys/block/zram0/disksize && mkswap /dev/zram0 && swapon -p 100 /dev/zram0'
ExecStop=/bin/sh -c 'swapoff /dev/zram0 || true'

[Install]
WantedBy=multi-user.target
EOF
          systemctl daemon-reload >/dev/null 2>&1 || true
          systemctl enable streamkeeper-zram.service >/dev/null 2>&1 || true
        fi
      fi
    else
      echo "ℹ️ Kernel không hỗ trợ zswap/zram — giữ nguyên /swapfile."
    fi
  else
    COMP_MODE="zram"
    echo "✅ zram đã được bật sẵn."
  fi
fi

# ------------------------------------------------------------------------------
# 2. Bật Google Multi-Gen LRU (MGLRU) + THP madvise + lưu bền vững qua systemd
# ------------------------------------------------------------------------------
apply_mm_sysfs() {
  if [[ -w /sys/kernel/mm/lru_gen/enabled ]]; then
    echo y > /sys/kernel/mm/lru_gen/enabled 2>/dev/null || true
    [[ -w /sys/kernel/mm/lru_gen/min_ttl_ms ]] && echo 1000 > /sys/kernel/mm/lru_gen/min_ttl_ms 2>/dev/null || true
    echo "✅ Đã bật Google Multi-Gen LRU (MGLRU, min_ttl_ms=1000)."
  fi
  if [[ -w /sys/kernel/mm/transparent_hugepage/enabled ]]; then
    echo madvise > /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null || true
    [[ -w /sys/kernel/mm/transparent_hugepage/defrag ]] && echo defer+madvise > /sys/kernel/mm/transparent_hugepage/defrag 2>/dev/null || true
    echo "✅ Đã đặt Transparent Huge Pages = madvise (tránh phình trang 2MB)."
  fi
}
apply_mm_sysfs

if command -v systemctl >/dev/null 2>&1 && [[ -d /etc/systemd/system ]]; then
  cat > /etc/systemd/system/streamkeeper-vm-tune.service <<'EOF'
[Unit]
Description=StreamKeeper VM Tuning (zswap, MGLRU, THP madvise)
After=local-fs.target swap.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c '\
  if [ -w /sys/module/zswap/parameters/enabled ]; then \
    if swapon --show=NAME 2>/dev/null | grep -q zram; then \
      swapoff /dev/zram0 2>/dev/null || true; \
      echo 1 > /sys/block/zram0/reset 2>/dev/null || true; \
    fi; \
    if swapon --show=NAME 2>/dev/null | grep -q zram; then \
      echo N > /sys/module/zswap/parameters/enabled 2>/dev/null || true; \
    else \
      modprobe zstd_compress 2>/dev/null || true; \
      modprobe zsmalloc 2>/dev/null || true; \
      echo zsmalloc > /sys/module/zswap/parameters/zpool 2>/dev/null || true; \
      (echo zstd > /sys/module/zswap/parameters/compressor 2>/dev/null || echo lz4 > /sys/module/zswap/parameters/compressor 2>/dev/null || true); \
      echo 35 > /sys/module/zswap/parameters/max_pool_percent 2>/dev/null || true; \
      [ -w /sys/module/zswap/parameters/shrinker_enabled ] && echo Y > /sys/module/zswap/parameters/shrinker_enabled 2>/dev/null || true; \
      echo Y > /sys/module/zswap/parameters/enabled 2>/dev/null || true; \
    fi; \
  fi; \
  if [ -w /sys/kernel/mm/lru_gen/enabled ]; then \
    echo y > /sys/kernel/mm/lru_gen/enabled 2>/dev/null || true; \
    [ -w /sys/kernel/mm/lru_gen/min_ttl_ms ] && echo 1000 > /sys/kernel/mm/lru_gen/min_ttl_ms 2>/dev/null || true; \
  fi; \
  if [ -w /sys/kernel/mm/transparent_hugepage/enabled ]; then \
    echo madvise > /sys/kernel/mm/transparent_hugepage/enabled 2>/dev/null || true; \
    [ -w /sys/kernel/mm/transparent_hugepage/defrag ] && echo defer+madvise > /sys/kernel/mm/transparent_hugepage/defrag 2>/dev/null || true; \
  fi'

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable streamkeeper-vm-tune.service >/dev/null 2>&1 || true
  echo "✅ Đã cài systemd unit streamkeeper-vm-tune.service để giữ cấu hình sau reboot."
fi

# ------------------------------------------------------------------------------
# 3. Giới hạn RAM cho systemd-journald (tránh ăn ngầm 50-100 MB trên VPS 1 GB)
# ------------------------------------------------------------------------------
if [[ -d /etc/systemd ]]; then
  mkdir -p /etc/systemd/journald.conf.d
  cat > /etc/systemd/journald.conf.d/99-streamkeeper.conf <<'EOF'
[Journal]
RuntimeMaxUse=16M
SystemMaxUse=64M
MaxRetentionSec=7day
EOF
  systemctl restart systemd-journald >/dev/null 2>&1 || true
  echo "✅ Đã giới hạn systemd-journald (RuntimeMaxUse=16M, SystemMaxUse=64M)."
fi

# ------------------------------------------------------------------------------
# 4. Tinh chỉnh sysctl (VM + Disk I/O + TCP BBR + TCP_NOTSENT_LOWAT + sk_buff cap)
# ------------------------------------------------------------------------------
echo "⚙️ Đang tối ưu thông số kernel Linux (RAM, Disk I/O & TCP Streaming)..."
SYSCTL_DROPIN="/etc/sysctl.d/99-streamkeeper.conf"
mkdir -p /etc/sysctl.d
: > "${SYSCTL_DROPIN}"
apply_sysctl() {
  local key="$1"
  local val="$2"
  printf '%s=%s\n' "${key}" "${val}" >> "${SYSCTL_DROPIN}"
}

# Swappiness vừa phải (60) khi có bộ nhớ nén để nén heap Python nguội mà không
# gây thrashing working-set của uvicorn trên VPS 956 MiB; page-cluster=0 chỉ giải
# nén đúng 1 trang 4KB mỗi page fault thay vì đọc thừa 8 trang (32KB).
if [[ "${COMP_MODE}" == "zram" ]]; then
  apply_sysctl vm.swappiness 60
elif [[ "${COMP_MODE}" == "zswap" ]]; then
  apply_sysctl vm.swappiness 60
else
  apply_sysctl vm.swappiness 15
fi
apply_sysctl vm.page-cluster 0
apply_sysctl vm.vfs_cache_pressure 50
apply_sysctl vm.dirty_background_ratio 5
apply_sysctl vm.dirty_ratio 15

# Mạng & Video Streaming: TCP BBR + fq + tắt slow-start sau idle + TCP_NOTSENT_LOWAT
# chống bufferbloat (Cloudflare/Netflix) + khóa trần sk_buff cho VPS 1 GB RAM.
if modprobe tcp_bbr 2>/dev/null || grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
  apply_sysctl net.core.default_qdisc fq
  apply_sysctl net.ipv4.tcp_congestion_control bbr
else
  echo "ℹ️ Kernel chưa hỗ trợ TCP BBR — giữ nguyên congestion control mặc định."
fi
apply_sysctl net.ipv4.tcp_slow_start_after_idle 0
apply_sysctl net.ipv4.tcp_notsent_lowat 16384
apply_sysctl net.ipv4.tcp_fastopen 3
apply_sysctl net.ipv4.tcp_mtu_probing 1
apply_sysctl net.ipv4.tcp_tw_reuse 1
apply_sysctl net.core.somaxconn 1024
# Khóa trần bộ đệm socket TCP (max 1 MiB/socket, tổng tcp_mem tối đa ~32 MiB)
apply_sysctl net.core.rmem_max 1048576
apply_sysctl net.core.wmem_max 1048576
apply_sysctl net.ipv4.tcp_rmem "4096 65536 1048576"
apply_sysctl net.ipv4.tcp_wmem "4096 65536 1048576"
apply_sysctl net.ipv4.tcp_mem "4096 6144 8192"

# Dọn các dòng cũ do phiên bản setup_vps_swap.sh trước ghi vào /etc/sysctl.conf
# (trên Ubuntu 22.04, sysctl --system nạp /etc/sysctl.conf SAU CÙNG nên từng ghi đè
# vm.swappiness=10 lên 99-streamkeeper.conf).
if [[ -f /etc/sysctl.conf ]]; then
  sed -i -E '/^[[:space:]]*(vm\.swappiness|vm\.vfs_cache_pressure|vm\.dirty_background_ratio|vm\.dirty_ratio|vm\.page-cluster|net\.core\.default_qdisc|net\.ipv4\.tcp_congestion_control|net\.ipv4\.tcp_slow_start_after_idle|net\.ipv4\.tcp_notsent_lowat|net\.ipv4\.tcp_fastopen|net\.ipv4\.tcp_mtu_probing|net\.ipv4\.tcp_tw_reuse|net\.core\.somaxconn|net\.core\.rmem_max|net\.core\.wmem_max|net\.ipv4\.tcp_rmem|net\.ipv4\.tcp_wmem|net\.ipv4\.tcp_mem)[[:space:]]*=/d' /etc/sysctl.conf
fi

sysctl --system >/dev/null 2>&1 || true
sysctl -p "${SYSCTL_DROPIN}" >/dev/null 2>&1 || echo "WARN: không áp dụng được toàn bộ sysctl lúc chạy"

echo ""
echo "========================================================"
echo "🎉 HOÀN TẤT TỐI ƯU VPS! THÔNG TIN TÀI NGUYÊN HIỆN TẠI: "
echo "========================================================"
free -h
swapon --show 2>/dev/null || true
echo "  Chế độ bộ nhớ nén: ${COMP_MODE}"
echo "  vm.swappiness    : $(cat /proc/sys/vm/swappiness 2>/dev/null || echo '?')"
echo "  vm.page-cluster  : $(cat /proc/sys/vm/page-cluster 2>/dev/null || echo '?')"
echo "  MGLRU enabled    : $(cat /sys/kernel/mm/lru_gen/enabled 2>/dev/null || echo 'N/A')"
echo ""
echo "✅ VPS 2 vCPU / 1 GB RAM của bạn đã được tối ưu hóa ở mức hạt nhân!"

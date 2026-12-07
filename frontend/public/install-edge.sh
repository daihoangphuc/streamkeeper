#!/usr/bin/env bash
# StreamKeeper Standalone Rust Edge Worker — 1-Shot Linux / Container Installer
# - Zero apt/dpkg/Docker/root required (safe for Pterodactyl, proot, LXC, Termux, VPS)
# - Bundles static FFmpeg/FFprobe + musl Rust binary (~5 MB, ~10 MB idle RAM)
# - Auto-avoids /tmp tmpfs OOM trap by placing scratch on persistent disk
# - Auto-restarts with log rotation (<20 MB) and graceful SIGTERM drain
set -euo pipefail

# --- 1. Validate required parameters ---
MASTER_API_URL="${MASTER_API_URL:-}"
NODE_NAME="${NODE_NAME:-}"
WORKER_AUTH_TOKEN="${WORKER_AUTH_TOKEN:-}"
NODE_REGION="${NODE_REGION:-default}"
CLAIM_POLL_INTERVAL="${CLAIM_POLL_INTERVAL:-1.5}"
HEARTBEAT_INTERVAL="${HEARTBEAT_INTERVAL:-10}"
ENABLE_DISTRIBUTED_EXPORT="${ENABLE_DISTRIBUTED_EXPORT:-false}"
LOG_FORMAT="${LOG_FORMAT:-pretty}"
RUST_LOG="${RUST_LOG:-info}"
REL_BASE="${EDGE_WORKER_RELEASE_BASE:-https://github.com/daihoangphuc/streamkeeper/releases/download/edge-worker-latest}"

if [ -z "$MASTER_API_URL" ]; then
  echo "ERROR: MASTER_API_URL is required (e.g. https://origin.streamkeeper.dpdns.org)" >&2
  exit 1
fi
case "$MASTER_API_URL" in
  http://*|https://*) ;;
  *)
    echo "ERROR: MASTER_API_URL must start with http:// or https://" >&2
    exit 1
    ;;
esac
if [ -z "$WORKER_AUTH_TOKEN" ]; then
  echo "ERROR: WORKER_AUTH_TOKEN is required. Provision a node on the StreamKeeper Dashboard first." >&2
  exit 1
fi
if [ -z "$NODE_NAME" ]; then
  HOST_TAG="$(hostname 2>/dev/null | tr -cd 'A-Za-z0-9-' | cut -c1-20)"
  NODE_NAME="edge-${HOST_TAG:-linux}-$(date +%H%M%S)"
fi

# --- 2. HTTP & quoting helpers ---
fetch_to() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    local auth_args=()
    if [ -n "${GH_TOKEN:-}" ] && [[ "$url" == https://github.com/* || "$url" == https://api.github.com/* ]]; then
      auth_args=(-H "Authorization: Bearer $GH_TOKEN")
    fi
    curl -fsSL --retry 3 --retry-delay 2 ${auth_args[@]+"${auth_args[@]}"} -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    local auth_args=()
    if [ -n "${GH_TOKEN:-}" ] && [[ "$url" == https://github.com/* || "$url" == https://api.github.com/* ]]; then
      auth_args=(--header="Authorization: Bearer $GH_TOKEN")
    fi
    wget -q ${auth_args[@]+"${auth_args[@]}"} -O "$dest" "$url"
  else
    echo "ERROR: curl or wget is required to download edge-worker binaries." >&2
    exit 1
  fi
}

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

verify_sha256() {
  local file_path="$1"
  local expected="$2"
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file_path" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file_path" | awk '{print $1}')"
  elif command -v python3 >/dev/null 2>&1; then
    actual="$(FILE_PATH="$file_path" python3 -c 'import hashlib, os; print(hashlib.sha256(open(os.environ["FILE_PATH"], "rb").read()).hexdigest())')"
  else
    echo "WARN: No sha256 verifier found; skipping checksum verification." >&2
    return 0
  fi
  if [ "$actual" != "$expected" ]; then
    echo "ERROR: SHA-256 mismatch for $file_path (expected $expected, got $actual)" >&2
    return 1
  fi
}

# --- 3. Detect persistent base dir, architecture & proot environment ---
if [ -n "${INSTALL_DIR:-}" ]; then
  BASE="$INSTALL_DIR"
elif [ -d /home/container ] && [ -w /home/container ]; then
  BASE="/home/container/streamkeeper"
else
  BASE="${HOME:-/tmp}/streamkeeper"
fi
SCRATCH_DIR="${SCRATCH_DIR:-$BASE/scratch}"

case "$(uname -m)" in
  x86_64|amd64)
    SK_ARCH="linux-amd64"
    FF_ARCH="linux64"
    ;;
  aarch64|arm64)
    SK_ARCH="linux-arm64"
    FF_ARCH="linuxarm64"
    ;;
  *)
    echo "ERROR: Unsupported CPU architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

TRACER_PID="$(awk '/^TracerPid:/{print $2}' /proc/self/status 2>/dev/null || echo 0)"
if [ -z "${MAX_CONCURRENT_SLOTS:-}" ]; then
  if [ "${TRACER_PID:-0}" -gt 0 ]; then
    MAX_CONCURRENT_SLOTS=4
  else
    MAX_CONCURRENT_SLOTS=6
  fi
fi

mkdir -p "$BASE/bin" "$SCRATCH_DIR" "$BASE/logs"
TMP_CLEANUP=""
cleanup_tmp() {
  [ -n "$TMP_CLEANUP" ] && rm -f "$TMP_CLEANUP" 2>/dev/null || true
}
trap cleanup_tmp EXIT

echo "==> StreamKeeper Edge Worker (1-Shot Rust Installer)"
echo "    Install dir : $BASE"
echo "    Scratch dir : $SCRATCH_DIR"
echo "    Arch / Mode : $SK_ARCH (proot TracerPid=${TRACER_PID:-0})"
echo "    Node / Slots: $NODE_NAME ($NODE_REGION, max_slots=$MAX_CONCURRENT_SLOTS)"

# --- 4. Gracefully stop any previous worker instance ---
if [ -f "$BASE/run.pid" ]; then
  OLD_PID="$(cat "$BASE/run.pid" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    if [ ! -r "/proc/$OLD_PID/cmdline" ] || tr '\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null | grep -q "run.sh"; then
      echo "==> Stopping previous edge worker supervisor (PID $OLD_PID)..."
      kill -TERM "$OLD_PID" 2>/dev/null || true
      for _ in $(seq 1 20); do
        kill -0 "$OLD_PID" 2>/dev/null || break
        sleep 1
      done
    fi
  fi
fi

# --- 5. Install static FFmpeg + FFprobe (skip if already present) ---
if [ ! -x "$BASE/bin/ffmpeg" ] || [ ! -x "$BASE/bin/ffprobe" ]; then
  FF_ARCHIVE="$BASE/ffmpeg.tar.xz"
  TMP_CLEANUP="$FF_ARCHIVE"
  echo "==> Downloading static FFmpeg/FFprobe ($FF_ARCH)..."
  fetch_to "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${FF_ARCH}-gpl.tar.xz" "$FF_ARCHIVE"

  if command -v python3 >/dev/null 2>&1; then
    BASE_DIR="$BASE" FF_ARCHIVE_PATH="$FF_ARCHIVE" python3 -c '
import os, shutil, tarfile
out = os.path.join(os.environ["BASE_DIR"], "bin")
with tarfile.open(os.environ["FF_ARCHIVE_PATH"], "r:xz") as tf:
    for m in tf.getmembers():
        name = os.path.basename(m.name)
        if m.isfile() and name in ("ffmpeg", "ffprobe"):
            dst = os.path.join(out, name)
            with tf.extractfile(m) as src, open(dst, "wb") as f:
                shutil.copyfileobj(src, f)
            os.chmod(dst, 0o755)
'
  elif command -v xz >/dev/null 2>&1; then
    tar -xJf "$FF_ARCHIVE" -C "$BASE/bin" --strip-components=2 --wildcards '*/bin/ffmpeg' '*/bin/ffprobe'
    chmod 755 "$BASE/bin/ffmpeg" "$BASE/bin/ffprobe"
  else
    echo "ERROR: python3 or xz is required to unpack static FFmpeg archive." >&2
    exit 1
  fi
  rm -f "$FF_ARCHIVE"
  TMP_CLEANUP=""
fi

# --- 6. Download & verify Rust Edge Worker static binary ---
echo "==> Downloading streamkeeper-edge-worker ($SK_ARCH)..."
BIN_NEW="$BASE/bin/streamkeeper-edge-worker.new"
BIN_SHA="$BASE/bin/streamkeeper-edge-worker.sha256"
fetch_to "$REL_BASE/streamkeeper-edge-worker-$SK_ARCH" "$BIN_NEW"
fetch_to "$REL_BASE/streamkeeper-edge-worker-$SK_ARCH.sha256" "$BIN_SHA"

EXPECTED_SHA="$(awk '{print $1; exit}' "$BIN_SHA")"
if [ -n "$EXPECTED_SHA" ]; then
  verify_sha256 "$BIN_NEW" "$EXPECTED_SHA"
fi
chmod 755 "$BIN_NEW"
mv -f "$BIN_NEW" "$BASE/bin/streamkeeper-edge-worker"

echo "==> Verifying binaries..."
"$BASE/bin/streamkeeper-edge-worker" --version
"$BASE/bin/ffmpeg" -version | head -n 1

# --- 7. Write locked-down .env (0600, POSIX single-quoted values) ---
(
  umask 077
  {
    printf 'MASTER_API_URL=%s\n' "$(sh_quote "${MASTER_API_URL%/}")"
    printf 'WORKER_AUTH_TOKEN=%s\n' "$(sh_quote "$WORKER_AUTH_TOKEN")"
    printf 'NODE_NAME=%s\n' "$(sh_quote "$NODE_NAME")"
    printf 'NODE_REGION=%s\n' "$(sh_quote "$NODE_REGION")"
    printf 'MAX_CONCURRENT_SLOTS=%s\n' "$(sh_quote "$MAX_CONCURRENT_SLOTS")"
    printf 'SCRATCH_DIR=%s\n' "$(sh_quote "$SCRATCH_DIR")"
    printf 'CLAIM_POLL_INTERVAL=%s\n' "$(sh_quote "$CLAIM_POLL_INTERVAL")"
    printf 'HEARTBEAT_INTERVAL=%s\n' "$(sh_quote "$HEARTBEAT_INTERVAL")"
    printf 'ENABLE_DISTRIBUTED_EXPORT=%s\n' "$(sh_quote "$ENABLE_DISTRIBUTED_EXPORT")"
    printf 'LOG_FORMAT=%s\n' "$(sh_quote "$LOG_FORMAT")"
    printf 'RUST_LOG=%s\n' "$(sh_quote "$RUST_LOG")"
  } > "$BASE/.env"
)

# --- 8. Create supervisor run.sh (auto-restart, 20MB log cap, graceful SIGTERM) ---
cat << 'RUNEOF' > "$BASE/run.sh"
#!/usr/bin/env bash
set -euo pipefail

BASE="$(cd "$(dirname "$0")" && pwd)"
export PATH="$BASE/bin:$PATH"
mkdir -p "$BASE/logs"
echo $$ > "$BASE/run.pid"

set -a
# shellcheck source=/dev/null
source "$BASE/.env"
set +a
mkdir -p "${SCRATCH_DIR:-$BASE/scratch}"

STOP=0
CHILD_PID=""

handle_stop() {
  STOP=1
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    echo "[$(date -u '+%F %T')] Forwarding SIGTERM to streamkeeper-edge-worker (PID $CHILD_PID)..." >> "$BASE/logs/edge.log"
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" || true
  fi
  rm -f "$BASE/run.pid"
  exit 0
}
trap handle_stop SIGTERM SIGINT

while [ "$STOP" -eq 0 ]; do
  if [ -f "$BASE/logs/edge.log" ]; then
    LOG_SIZE="$(wc -c < "$BASE/logs/edge.log" 2>/dev/null | tr -d '[:space:]' || echo 0)"
    LOG_SIZE="${LOG_SIZE:-0}"
    if [ "$LOG_SIZE" -gt 20971520 ]; then
      mv -f "$BASE/logs/edge.log" "$BASE/logs/edge.log.1"
    fi
  fi
  echo "[$(date -u '+%F %T')] Starting streamkeeper-edge-worker..." >> "$BASE/logs/edge.log"
  "$BASE/bin/streamkeeper-edge-worker" >> "$BASE/logs/edge.log" 2>&1 &
  CHILD_PID=$!
  set +e
  wait "$CHILD_PID"
  RC=$?
  set -e
  CHILD_PID=""
  [ "$STOP" -eq 1 ] && break
  echo "[$(date -u '+%F %T')] Worker exited (code $RC), restarting in 5s..." >> "$BASE/logs/edge.log"
  sleep 5
done
RUNEOF
chmod 755 "$BASE/run.sh"

# --- 9. Create graceful stop helper ---
cat << 'STOPEOF' > "$BASE/stop.sh"
#!/usr/bin/env bash
set -euo pipefail
BASE="$(cd "$(dirname "$0")" && pwd)"
if [ ! -f "$BASE/run.pid" ]; then
  echo "No running worker PID file at $BASE/run.pid"
  exit 0
fi
PID="$(cat "$BASE/run.pid" 2>/dev/null || true)"
if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
  echo "Sending SIGTERM to supervisor PID $PID (waiting up to 50s for graceful drain)..."
  kill -TERM "$PID" 2>/dev/null || true
  for _ in $(seq 1 50); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 1
  done
  echo "Edge worker stopped."
else
  rm -f "$BASE/run.pid"
  echo "Process was not running; cleaned up stale PID file."
fi
STOPEOF
chmod 755 "$BASE/stop.sh"

# --- 10. Launch detached daemon ---
if command -v tmux >/dev/null 2>&1; then
  tmux kill-session -t sk-edge 2>/dev/null || true
  tmux new -d -s sk-edge "$BASE/run.sh"
  echo "==> Started in background tmux session: sk-edge"
elif command -v setsid >/dev/null 2>&1; then
  setsid nohup "$BASE/run.sh" </dev/null >/dev/null 2>&1 &
  echo "==> Started detached via setsid/nohup (PID $!)"
else
  nohup "$BASE/run.sh" </dev/null >/dev/null 2>&1 &
  echo "==> Started detached via nohup (PID $!)"
fi

sleep 4
echo "=== STARTUP LOG ($BASE/logs/edge.log) ==="
tail -n 20 "$BASE/logs/edge.log" 2>/dev/null || true
echo "========================================="
echo "Logs : tail -f $BASE/logs/edge.log"
echo "Stop : bash $BASE/stop.sh"

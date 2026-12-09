#!/usr/bin/env bash
# StreamKeeper Standalone Rust Edge Worker — 1-Shot Linux / Container Installer
# - Zero apt/dpkg/Docker/root/GH_TOKEN required (safe for Pterodactyl, proot, LXC, VPS)
# - Pulls static musl Rust binary (~2.1 MB layer) straight from public GHCR OCI registry
#   with strict OCI SHA-256 digest verification + bundles static FFmpeg/FFprobe
# - Auto-avoids /tmp tmpfs OOM trap by placing scratch on persistent disk
# - Installs `sk-edge` CLI (status | logs | start | restart | stop) + auto-restart supervisor
set -euo pipefail

# --- 1. Validate required parameters ---
MASTER_API_URL="${MASTER_API_URL:-}"
NODE_NAME="${NODE_NAME:-}"
WORKER_AUTH_TOKEN="${WORKER_AUTH_TOKEN:-}"
NODE_REGION="${NODE_REGION:-default}"
CLAIM_POLL_INTERVAL="${CLAIM_POLL_INTERVAL:-auto}"
HEARTBEAT_INTERVAL="${HEARTBEAT_INTERVAL:-10}"
ENABLE_DISTRIBUTED_EXPORT="${ENABLE_DISTRIBUTED_EXPORT:-false}"
LOG_FORMAT="${LOG_FORMAT:-pretty}"
RUST_LOG="${RUST_LOG:-info}"
GHCR_IMAGE="${GHCR_IMAGE:-daihoangphuc/streamkeeper/streamkeeper-edge-worker}"
GHCR_TAG="${GHCR_TAG:-latest}"
REL_BASE="${EDGE_WORKER_RELEASE_BASE:-https://github.com/daihoangphuc/streamkeeper/releases/download/edge-worker-latest}"

if [[ -z "$MASTER_API_URL" ]]; then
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
if [[ -z "$WORKER_AUTH_TOKEN" ]]; then
  echo "ERROR: WORKER_AUTH_TOKEN is required. Provision a node on the StreamKeeper Dashboard first." >&2
  exit 1
fi
if [[ -z "$NODE_NAME" ]]; then
  HOST_TAG="$(hostname 2>/dev/null | tr -cd 'A-Za-z0-9-' | cut -c1-20)"
  NODE_NAME="edge-${HOST_TAG:-linux}-$(date +%H%M%S)"
fi

# --- 2. HTTP & quoting helpers ---
fetch_to() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    local auth_args=()
    if [[ -n "${GH_TOKEN:-}" ]] && [[ "$url" == https://github.com/* || "$url" == https://api.github.com/* ]]; then
      auth_args=(-H "Authorization: Bearer $GH_TOKEN")
    fi
    curl -fsSL --retry 3 --retry-delay 2 ${auth_args[@]+"${auth_args[@]}"} -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    local auth_args=()
    if [[ -n "${GH_TOKEN:-}" ]] && [[ "$url" == https://github.com/* || "$url" == https://api.github.com/* ]]; then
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
  if [[ "$actual" != "$expected" ]]; then
    echo "ERROR: SHA-256 mismatch for $file_path (expected $expected, got $actual)" >&2
    return 1
  fi
}

download_worker_from_ghcr() {
  local dest="$1"
  local want_arch="$2"
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: python3 is required to extract static edge-worker from GHCR OCI image." >&2
    return 1
  fi
  GHCR_IMAGE="$GHCR_IMAGE" GHCR_TAG="$GHCR_TAG" OCI_ARCH="$want_arch" BIN_DEST="$dest" python3 -c '
import hashlib, io, json, os, sys, tarfile, urllib.request

repo = os.environ["GHCR_IMAGE"]
tag = os.environ["GHCR_TAG"]
want_arch = os.environ["OCI_ARCH"]
dest = os.environ["BIN_DEST"]

ACCEPT = ", ".join([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
])

def get_json(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))

tok = get_json(f"https://ghcr.io/token?service=ghcr.io&scope=repository:{repo}:pull")["token"]
auth = {"Authorization": f"Bearer {tok}", "Accept": ACCEPT}

manifest = get_json(f"https://ghcr.io/v2/{repo}/manifests/{tag}", auth)
if "manifests" in manifest:
    chosen = None
    for m in manifest["manifests"]:
        plat = m.get("platform") or {}
        if plat.get("os") == "linux" and plat.get("architecture") == want_arch:
            chosen = m["digest"]
            break
    if not chosen:
        sys.exit(f"ERROR: No linux/{want_arch} manifest in ghcr.io/{repo}:{tag}")
    manifest = get_json(f"https://ghcr.io/v2/{repo}/manifests/{chosen}", auth)
else:
    cfg_digest = (manifest.get("config") or {}).get("digest")
    if cfg_digest:
        cfg = get_json(
            f"https://ghcr.io/v2/{repo}/blobs/{cfg_digest}",
            {"Authorization": f"Bearer {tok}"},
        )
        img_arch = cfg.get("architecture")
        if img_arch and img_arch != want_arch:
            sys.exit(f"ERROR: ghcr.io/{repo}:{tag} is linux/{img_arch}, host needs linux/{want_arch}")

layers = manifest.get("layers") or []
candidates = [l for l in reversed(layers) if 50_000 <= int(l.get("size", 0)) <= 35_000_000]
for layer in candidates:
    digest = layer.get("digest", "")
    if not digest.startswith("sha256:"):
        continue
    expected = digest.split(":", 1)[1]
    req = urllib.request.Request(
        f"https://ghcr.io/v2/{repo}/blobs/{digest}",
        headers={"Authorization": f"Bearer {tok}"},
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        blob = r.read()
    actual = hashlib.sha256(blob).hexdigest()
    if actual != expected:
        sys.exit(f"ERROR: OCI layer SHA-256 mismatch for {digest}")
    try:
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:*") as tf:
            for member in tf.getmembers():
                if member.isfile() and os.path.basename(member.name) == "streamkeeper-edge-worker":
                    data = tf.extractfile(member).read()
                    if not data.startswith(b"\x7fELF"):
                        sys.exit("ERROR: Extracted streamkeeper-edge-worker is not a valid ELF binary")
                    with open(dest, "wb") as out:
                        out.write(data)
                    os.chmod(dest, 0o755)
                    print(f"    Verified GHCR OCI layer {digest[:19]}... ({len(data)} bytes)")
                    sys.exit(0)
    except tarfile.TarError:
        continue

sys.exit(f"ERROR: streamkeeper-edge-worker binary not found in ghcr.io/{repo}:{tag}")
'
}

# --- 3. Detect persistent base dir, architecture & proot environment ---
if [[ -n "${INSTALL_DIR:-}" ]]; then
  BASE="$INSTALL_DIR"
elif [[ -d /home/container && -w /home/container ]]; then
  BASE="/home/container/streamkeeper"
else
  BASE="${HOME:-/tmp}/streamkeeper"
fi
SCRATCH_DIR="${SCRATCH_DIR:-$BASE/scratch}"

case "$(uname -m)" in
  x86_64|amd64)
    SK_ARCH="linux-amd64"
    OCI_ARCH="amd64"
    FF_ARCH="linux64"
    ;;
  aarch64|arm64)
    SK_ARCH="linux-arm64"
    OCI_ARCH="arm64"
    FF_ARCH="linuxarm64"
    ;;
  *)
    echo "ERROR: Unsupported CPU architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

TRACER_PID="$(awk '/^TracerPid:/{print $2}' /proc/self/status 2>/dev/null || echo 0)"
if [[ -z "${MAX_CONCURRENT_SLOTS:-}" ]]; then
  if [[ "${TRACER_PID:-0}" -gt 0 ]]; then
    MAX_CONCURRENT_SLOTS=4
  else
    MAX_CONCURRENT_SLOTS=6
  fi
fi

mkdir -p "$BASE/bin" "$SCRATCH_DIR" "$BASE/logs"
TMP_CLEANUP=""
cleanup_tmp() {
  [[ -n "$TMP_CLEANUP" ]] && rm -f "$TMP_CLEANUP" 2>/dev/null || true
}
trap cleanup_tmp EXIT

echo "==> StreamKeeper Edge Worker (1-Shot Rust Installer)"
echo "    Install dir : $BASE"
echo "    Scratch dir : $SCRATCH_DIR"
echo "    Arch / Mode : $SK_ARCH (proot TracerPid=${TRACER_PID:-0})"
echo "    Node / Slots: $NODE_NAME ($NODE_REGION, max_slots=$MAX_CONCURRENT_SLOTS)"

# --- 4. Gracefully stop any previous worker instance ---
if [[ -f "$BASE/run.pid" ]]; then
  OLD_PID="$(cat "$BASE/run.pid" 2>/dev/null || true)"
  if [[ -n "$OLD_PID" ]] && kill -0 "$OLD_PID" 2>/dev/null; then
    if [[ ! -r "/proc/$OLD_PID/cmdline" ]] || tr '\0' ' ' < "/proc/$OLD_PID/cmdline" 2>/dev/null | grep -q "run.sh"; then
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
if [[ ! -x "$BASE/bin/ffmpeg" || ! -x "$BASE/bin/ffprobe" ]]; then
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
else
  echo "==> Static FFmpeg/FFprobe already installed in $BASE/bin"
fi

# --- 6. Download & verify Rust Edge Worker static binary ---
BIN_NEW="$BASE/bin/streamkeeper-edge-worker.new"
TMP_CLEANUP="$BIN_NEW"

if [[ -n "${EDGE_WORKER_RELEASE_BASE:-}" || -n "${GH_TOKEN:-}" ]]; then
  echo "==> Downloading streamkeeper-edge-worker ($SK_ARCH) from GitHub Releases..."
  BIN_SHA="$BASE/bin/streamkeeper-edge-worker.sha256"
  fetch_to "$REL_BASE/streamkeeper-edge-worker-$SK_ARCH" "$BIN_NEW"
  fetch_to "$REL_BASE/streamkeeper-edge-worker-$SK_ARCH.sha256" "$BIN_SHA"
  EXPECTED_SHA="$(awk '{print $1; exit}' "$BIN_SHA")"
  if [[ -n "$EXPECTED_SHA" ]]; then
    verify_sha256 "$BIN_NEW" "$EXPECTED_SHA"
  fi
else
  echo "==> Downloading static streamkeeper-edge-worker ($OCI_ARCH) from public GHCR..."
  download_worker_from_ghcr "$BIN_NEW" "$OCI_ARCH"
fi

chmod 755 "$BIN_NEW"
mv -f "$BIN_NEW" "$BASE/bin/streamkeeper-edge-worker"
TMP_CLEANUP=""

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
    if [[ -n "${HLS_CONTAINER:-}" ]]; then
      printf 'HLS_CONTAINER=%s\n' "$(sh_quote "$HLS_CONTAINER")"
    fi
  } > "$BASE/.env"
)

# --- 8. Create supervisor run.sh (SIGHUP-proof, auto-restart, 20MB log cap, graceful SIGTERM) ---
cat << 'RUNEOF' > "$BASE/run.sh"
#!/usr/bin/env bash
set -euo pipefail
trap '' HUP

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

# --- 9. Create unified `sk-edge` CLI manager (status | logs | start | restart | stop) ---
cat << 'CLIEOF' > "$BASE/sk-edge"
#!/usr/bin/env bash
set -euo pipefail

BASE="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")" && pwd)"
LOG_FILE="$BASE/logs/edge.log"
PID_FILE="$BASE/run.pid"

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "run.sh" || return 1
  fi
  return 0
}

cmd_start() {
  mkdir -p "$BASE/logs"
  if is_running; then
    echo "Edge worker is already running (supervisor PID $(cat "$PID_FILE"))."
    return 0
  fi
  rm -f "$PID_FILE"
  nohup bash "$BASE/run.sh" </dev/null >> "$LOG_FILE" 2>&1 &
  disown 2>/dev/null || true
  for _ in $(seq 1 10); do
    if is_running; then
      echo "==> Edge worker started (supervisor PID $(cat "$PID_FILE"))"
      return 0
    fi
    sleep 0.5
  done
  echo "ERROR: Edge worker supervisor failed to stay running. Recent log:" >&2
  tail -n 30 "$LOG_FILE" 2>/dev/null || true
  return 1
}

cmd_stop() {
  if ! is_running; then
    rm -f "$PID_FILE"
    echo "Edge worker is not running."
    return 0
  fi
  local pid
  pid="$(cat "$PID_FILE")"
  echo "Stopping edge worker (supervisor PID $pid, waiting up to 50s for graceful drain)..."
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  rm -f "$PID_FILE"
  echo "Edge worker stopped."
}

cmd_status() {
  if is_running; then
    echo "Status  : RUNNING (supervisor PID $(cat "$PID_FILE"))"
  else
    echo "Status  : STOPPED"
  fi
  if [ -r /sys/fs/cgroup/memory.current ]; then
    awk '{printf "RAM     : %.1f MiB", $1/1048576}' /sys/fs/cgroup/memory.current
    if [ -r /sys/fs/cgroup/memory.max ]; then
      awk '{if ($1 == "max") printf " / unlimited\n"; else printf " / %.0f MiB\n", $1/1048576}' /sys/fs/cgroup/memory.max
    else
      echo ""
    fi
  fi
  if [ -r /sys/fs/cgroup/cpu.stat ]; then
    awk '/^(nr_throttled|throttled_usec)/{printf "%-8s: %s\n", $1, $2}' /sys/fs/cgroup/cpu.stat
  fi
  if [ -d "$BASE/scratch" ]; then
    echo "Scratch : $(du -sh "$BASE/scratch" 2>/dev/null | awk '{print $1}')"
  fi
  echo "--- Last 8 log lines ($LOG_FILE) ---"
  tail -n 8 "$LOG_FILE" 2>/dev/null || echo "(no log yet)"
}

cmd_logs() {
  touch "$LOG_FILE"
  echo "Streaming $LOG_FILE (press Ctrl+C to exit; worker keeps running)..."
  tail -n 30 -f "$LOG_FILE"
}

case "${1:-status}" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  cmd_status ;;
  logs)    cmd_logs ;;
  *)
    echo "Usage: sk-edge {status|logs|start|restart|stop}" >&2
    exit 2
    ;;
esac
CLIEOF
chmod 755 "$BASE/sk-edge"

# Backward-compatible stop.sh & install `sk-edge` into PATH if writable
cat << 'STOPEOF' > "$BASE/stop.sh"
#!/usr/bin/env bash
exec "$(cd "$(dirname "$0")" && pwd)/sk-edge" stop
STOPEOF
chmod 755 "$BASE/stop.sh"

if [[ -n "${HOME:-}" ]]; then
  mkdir -p "$HOME/.local/bin" 2>/dev/null || true
  ln -sf "$BASE/sk-edge" "$HOME/.local/bin/sk-edge" 2>/dev/null || true
  # On proot / Pterodactyl containers where /usr/local/bin isn't writable and
  # ~/.local/bin isn't on PATH, add $BASE to ~/.bashrc / ~/.profile idempotently.
  for rc in "$HOME/.bashrc" "$HOME/.profile"; do
    if [[ -w "$rc" ]] && ! grep -Fq "$BASE" "$rc" 2>/dev/null; then
      printf '\nexport PATH="%s:$PATH"\n' "$BASE" >> "$rc" 2>/dev/null || true
    fi
  done
fi
if [[ -d /usr/local/bin && -w /usr/local/bin ]]; then
  ln -sf "$BASE/sk-edge" /usr/local/bin/sk-edge 2>/dev/null || true
fi

# --- 10. Launch detached daemon & verify startup ---
"$BASE/sk-edge" start
sleep 5
echo "=== STARTUP LOG ($BASE/logs/edge.log) ==="
tail -n 20 "$BASE/logs/edge.log" 2>/dev/null || true
echo "========================================="
if command -v sk-edge >/dev/null 2>&1; then
  echo "Quick CLI: sk-edge status | sk-edge logs | sk-edge restart | sk-edge stop"
else
  echo "Quick CLI: $BASE/sk-edge status | $BASE/sk-edge logs | $BASE/sk-edge restart | $BASE/sk-edge stop"
  echo "   (hoac: export PATH=\"$BASE:\$PATH\" de go ngan sk-edge)"
fi

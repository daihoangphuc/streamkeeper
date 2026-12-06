# StreamKeeper Edge Worker (Rust)

Binary agent độc lập viết bằng **100% safe Rust** (`#![forbid(unsafe_code)]`) thay thế drop-in cho `backend/apps/edge_worker/` Python, tương thích hoàn toàn với Master Control Plane (`/api/v1/nodes/*`).

## Vì sao dùng bản Rust cho Edge Node?

| Tiêu chí | Python `edge_worker` | Rust `streamkeeper-edge-worker` |
|---|---|---|
| **RAM khi idle** | ~65 – 120 MB (CPython + httpx + psutil) | **~8 – 15 MB** (Tokio bounded `worker_threads=2`) |
| **Kích thước deploy** | ~250 – 450 MB (Python venv + container) | **1 binary ~4 – 6 MB** (hoặc ~40 MB kèm FFmpeg tĩnh) |
| **Upload segment / MP4** | Đọc file qua threadpool / buffer | **Zero-copy streaming** (`ReaderStream` 64 KiB, hỗ trợ MP4 tới 1 GiB với RAM phẳng) |
| **TLS / Crypto** | phụ thuộc OpenSSL hệ thống | **Pure-Rust `rustls` + `webpki-roots`** (không cần OpenSSL) |
| **Khởi động (cold start)** | ~500 – 1200 ms | **< 10 ms** |
| **An toàn bộ nhớ & bảo mật** | Runtime exception | `#![forbid(unsafe_code)]`, zero `.unwrap()`/`.expect()` ở production, cách ly tuyệt đối `x-node-auth` |

## Kiến trúc & tối ưu đã áp dụng

1. **Bounded Tokio Runtime (`src/main.rs`)**: giới hạn `worker_threads = 2`, `max_blocking_threads = 8`, stack `2 MiB` — tránh phình RAM ảo/RSS trên VPS 512 MB – 1 GB RAM hoặc Oracle ARM / Raspberry Pi.
2. **Cách ly credential tuyệt đối (`src/master_client.rs` vs `src/tiktok_resolver.rs`)**:
   - `MasterClient` là client duy nhất gắn header `x-node-auth` (hỗ trợ xoay `worker_token` tự động từ `/register`).
   - `public_client` (dùng cho TikTok direct, Cloudflare Worker Resolver và Geo-IP) **không bao giờ** chứa `x-node-auth` hay `Authorization`.
   - Export phân tán chỉ gắn `x-node-auth` vào FFmpeg `-headers` khi `playlist_url` khớp nghiêm ngặt `scheme + host + port` của `MASTER_API_URL` (`should_attach_node_auth`).
3. **Zero-copy Multipart Streaming**: dùng `tokio_util::io::ReaderStream` (buffer 64 KiB) + `Part::stream_with_length` gửi kèm `Content-Length` chuẩn xác cho mọi segment `.ts` (`video/mp2t`) và file xuất `.mp4` (`video/mp4`).
4. **Chống OOM & chống treo tiến trình**:
   - Đọc HTML TikTok giới hạn cứng tối đa `512 KiB` (`MAX_HTML_BODY_BYTES`).
   - Toàn bộ `sysinfo` / đo duration HLS chạy trên `spawn_blocking`, không khóa vòng lặp async.
   - Chuyển hướng `stderr` của FFmpeg export sang `ffmpeg_export.log` (chống deadlock pipe 64 KiB).
   - Mọi tiến trình FFmpeg bật `kill_on_drop(true)` + thoát êm bằng `SIGTERM` trên Unix để kịp salvage `.ts.tmp`.
5. **100% Feature Parity với Python**:
   - Auto-detect `MAX_CONCURRENT_SLOTS` theo RAM (`< 1.2 GB → 3`, `< 2.5 GB → 5`, `≥ 2.5 GB → 8`).
   - Đồng bộ động `max_slots` và `TIKTOK_WORKER_RESOLVER_URL` từ Master (tôn trọng biến môi trường cục bộ nếu đã cấu hình).
   - Hỗ trợ Cloudflare Worker Resolver v2 (`stream_urls`, multi-URL failover cách nhau bằng dấu phẩy, `X-Resolver-Key`, `nocache=1`) + fallback TikTok trực tiếp 3 tầng.
   - Telegram FloodWait (`HTTP 429`): ghi atomic `retained.json` (`retained.json.tmp` → `rename`), tự động dọn/upload bù mỗi 120s và giải phóng đĩa sau 24h.
   - Graceful shutdown (`SIGINT` / `SIGTERM`): dừng nhận job mới, kết thúc FFmpeg êm, salvage `.ts.tmp`, upload nốt segment + `index.m3u8` và gọi `finish-job` trước khi thoát.

## Biến môi trường

| Biến | Mặc định | Mô tả |
|---|---|---|
| `MASTER_API_URL` | `http://localhost:9000` | URL Master API (ví dụ `https://api.streamkeeper.example`) |
| `WORKER_AUTH_TOKEN` | *(bắt buộc)* | Token định danh node cấp từ trang quản trị Nodes |
| `NODE_NAME` | `edge-<host>-<hex>` | Tên node (phải khớp đúng tên đã provision trên Master) |
| `NODE_REGION` | `default` | Vùng địa lý (tự phát hiện từ Geo-IP nếu là `default`/`global`) |
| `MAX_CONCURRENT_SLOTS` | *(tự tính theo RAM)* | Số luồng FFmpeg đồng thời tối đa |
| `SCRATCH_DIR` | `/tmp/streamkeeper-edge` | Thư mục lưu tạm segment `.ts` và `retained.json` |
| `HEARTBEAT_INTERVAL` | `10` | Chu kỳ gửi heartbeat (giây) |
| `CLAIM_POLL_INTERVAL` | `1.5` | Chu kỳ hỏi job mới từ Master (giây) |
| `HLS_SEGMENT_SECONDS` | `10` | Độ dài mỗi segment HLS (kẹp trong `2..30` giây) |
| `TIKTOK_WORKER_RESOLVER_URL` | *(đồng bộ từ Master)* | URL Cloudflare Worker Resolver (hỗ trợ nhiều URL cách nhau bởi `,`) |
| `TIKTOK_WORKER_RESOLVER_KEY` | *(rỗng)* | Khóa `X-Resolver-Key` bảo vệ Cloudflare Worker |
| `ENABLE_DISTRIBUTED_EXPORT` | `false` | Bật `true` để nhận job remux MP4 phân tán |
| `LOG_FORMAT` | `json` | Định dạng log: `json` (mặc định) hoặc `pretty` |
| `RUST_LOG` | `info` | Mức log (`info`, `debug`, `warn`, ...) |

## Build & chạy

### 1. Chạy trực tiếp (Bare-metal / VPS / Oracle ARM / Termux)

Yêu cầu duy nhất trên máy: `ffmpeg` và `ffprobe` trong `PATH`.

```bash
# Build tối ưu kích thước + LTO
cd edge-worker
cargo build --release --locked

# Kiểm tra phiên bản
./target/release/streamkeeper-edge-worker --version

# Chạy
MASTER_API_URL="https://your-master.example" \
WORKER_AUTH_TOKEN="your-node-token" \
NODE_NAME="edge-sg-01" \
./target/release/streamkeeper-edge-worker
```

### 2. Chạy bằng Docker (kèm sẵn static FFmpeg 7.1, non-root UID 10001)

```bash
# Build local (hỗ trợ cả amd64 và arm64)
docker build -f docker/edge-worker.Dockerfile -t streamkeeper-edge-worker:rust .

# Hoặc multi-arch buildx cho VPS x86_64 + Oracle Cloud ARM64
docker buildx build --platform linux/amd64,linux/arm64 \
  -f docker/edge-worker.Dockerfile -t ghcr.io/<user>/streamkeeper-edge-worker:latest --push .

# Khởi chạy container
docker run -d --name streamkeeper-edge \
  --restart unless-stopped \
  -e MASTER_API_URL="https://your-master.example" \
  -e WORKER_AUTH_TOKEN="your-node-token" \
  -e NODE_NAME="edge-sg-01" \
  -e NODE_REGION="sg" \
  -v /tmp/sk-edge-scratch:/tmp/streamkeeper-edge \
  streamkeeper-edge-worker:rust
```

### 3. Systemd service mẫu (bare-metal Linux, tốn < 15 MB RAM idle)

```ini
[Unit]
Description=StreamKeeper Rust Edge Worker
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=streamkeeper
EnvironmentFile=/etc/streamkeeper-edge.env
ExecStart=/usr/local/bin/streamkeeper-edge-worker
Restart=always
RestartSec=5
LimitNOFILE=65536
MemoryMax=512M

[Install]
WantedBy=multi-user.target
```

## Kiểm thử & Audit chất lượng

```bash
cargo fmt --manifest-path edge-worker/Cargo.toml -- --check
cargo clippy --manifest-path edge-worker/Cargo.toml --locked --all-targets -- -D warnings -D clippy::perf
cargo test --manifest-path edge-worker/Cargo.toml --locked
cargo audit --file edge-worker/Cargo.lock
```

# StreamKeeper — Performance Audit (Round 2, 2026-11-19)

## Tóm tắt (<=10 dòng)

1. Round 2 **triển khai toàn bộ 8 mục "Cần duyệt"** + các đề xuất an toàn; **12 commit** mới, mỗi commit 1 tối ưu, có test + rollback.
2. Không dùng Docker/VPS: dựng API local với **SQLite tạm 5.000 recordings / 50 targets / 200 users / 20 nodes**, instrumentation runtime, so sánh **xen kẽ** với worktree baseline `b91afff` (n=40/server, warm-up 2, median + IQR).
3. Chỉ số xác định: SQLAlchemy `before_cursor_execute` đếm SELECT/WRITE mỗi request; `tracemalloc`; `os.scandir` count; `EXPLAIN QUERY PLAN` trên **bản copy DB**; bundle raw + gzip; tổng test **360 → 386**.
4. Kết quả lớn nhất: `/system/status` **198.8 → 6.6 ms** (9 → 0.8 SELECT/req); `/users/me` **7.0 → 5.2 ms** (1 → 0 SELECT); heartbeat **2.0 → 1.05 write/req**.
5. Recorder: quét 2.000 segment × 100 tick → `scandir` **100 → 1**, wall **502.8 → 7.8 ms**; resolver **8 → 1** HTTP client; `_stop_flags` peak **1000 → 0**.
6. Migration `0022` drop index `created_at DESC` dư: plan chuyển sang `ix_recording_sessions_created_at`; upgrade/downgrade đã thử trên copy DB, idempotent.
7. Caddy/SSE, bundle gzip, content-visibility log, doc drift, xóa script deploy chết: đã làm; hls.js **vẫn không nằm trong initial bundle**.
8. Thử `jwt.decode → to_thread`: CPU tăng 4.8 → 17.3 ms/40 decode → **đã revert** theo nguyên tắc "số tệ đi thì revert".
9. RAM/CPU production, p50/p95/p99 qua Caddy, finalize→Telegram, image size: **CHƯA ĐO** (không có Docker daemon/VPS). Không bịa số.

---

## 1. Phương pháp đo (deterministic, không cần Docker)

| Thành phần | File / lệnh | Vai trò |
|---|---|---|
| Seed | `scripts/perf_local_seed.py` | Tạo DB tạm (`PERF_DB`), 5.000 recordings / 50 targets / 200 users / 20 nodes + 1 API key & 1 node token tạm. Không đọc `.env`, không đụng data dirs. |
| Server instrumentation | `scripts/perf_local_server.py` | Chạy app với listener SQLAlchemy đếm `select/write/total` + `writes_by_table`, wrap FS scan, thêm route runtime `/__perf/{reset,snapshot,trace_start,trace_stop}`. **Không sửa source app** → harness giữ nguyên cho before & after. |
| Benchmark | `scripts/perf_local_bench.py` | 2 server cùng lúc: `9124` = worktree `b91afff` (before), `9123` = working tree (after). Xen kẽ từng request A/B, warm-up 2, n=40/server/endpoint, báo median + IQR + p95 + errors + query/write/perf counters + `tracemalloc` peak. |
| Bundle | `scripts/perf_bundle.py` | raw bytes + gzip level 9 + tập asset `initial` từ `index.html`. |
| DB copy | `sqlite3.Connection.backup()` → `migration_test.db` | Chạy `alembic upgrade/downgrade head` + `EXPLAIN QUERY PLAN`, không đụng `sqlite_data`. |

Endpoint đo: `/api/v1/users/me`, `/targets`, `/recordings`, `/nodes`, `/system/status` (Bearer key tạm) và `POST /nodes/heartbeat` (`X-Node-Auth` token tạm) — tất cả đều đi qua auth + DB. Không đo `/healthz` (đã loại ở round 1 vì không đại diện).

---

## 2. Bảng Before → After (số đo thực, có phương pháp & số lần lặp)

| Chỉ số | Cách đo | Lặp | Before (`b91afff`) | After (HEAD) | Kết luận |
|---|---|---|---|---|---|
| `/users/me` SELECT/req | SQL event listener | 40/server, xen kẽ | **1.0** | **0.0** | Cải thiện xác nhận |
| `/users/me` median (IQR) | wall-clock, warm-up | 40/server | 7.04 ms [6.51, 8.92] | **5.15 ms** [4.26, 5.76] | Cải thiện |
| `/system/status` SELECT/req | SQL event listener | 40/server | **9.0** | **0.8** | Cải thiện lớn |
| `/system/status` median (IQR) | wall-clock | 40/server | 198.77 ms [195.63, 221.93] | **6.60 ms** [5.21, 9.65] | **~30× nhanh hơn** |
| `/nodes` SELECT/req | SQL event listener | 40/server | 2.0 | **1.0** | Cải thiện (bỏ auth lookup) |
| `/nodes` median | wall-clock | 40/server | 12.84 ms | **10.14 ms** | Cải thiện |
| heartbeat `edge_node_tokens` UPDATE/req | `writes_by_table` | 40/server | **1.0** | **0.05** | Cải thiện lớn |
| heartbeat tổng WRITE/req | `writes_by_table` | 40/server | 2.0 | **1.05** | Cải thiện |
| heartbeat median | wall-clock | 40/server | 19.94 ms | **17.54 ms** | Cải thiện |
| `/targets` median | wall-clock | 40/server | 68.2 ms [50.5, 115.6] | 61.0 ms [41.7, 88.4] | Nhiễu (discovery network) — **không kết luận** |
| `/recordings` median | wall-clock | 40/server | 24.4 ms | 25.4 ms | Nhiễu — **không kết luận** |
| `os.scandir` cho 2.000 segment | monkeypatch counter | 100 tick | **100** | **1** | Cải thiện 99% |
| Thời gian 100 tick scan (2.000 file) | `perf_counter` | 100 tick | 502.82 ms | **7.81 ms** | 64× |
| Resolver `AsyncClient` creations | fake constructor | 8 resolve | **8** | **1** | Cải thiện |
| `_stop_flags` peak (1.000 session kết thúc) | in-process | 1.000 | 1000 (code cũ không discard) | **0** | Hết leak |
| Hot query SSE plan | `EXPLAIN QUERY PLAN` trên copy DB | 1 | dùng `idx_...created_at_desc` | dùng `ix_recording_sessions_created_at` | Đúng sau migration 0022 |
| `users` auth lookup plan | `EXPLAIN QUERY PLAN` | 1 | `SCAN users` | `SCAN users` (nhưng **0 lần/request** nhờ cache) | Cache có cơ sở |
| Bundle tổng raw / gzip | `perf_bundle.py` | 1 build | 1.708.537 B raw (round 1) | **1.708.421 B raw / 508.746 B gzip** | ~không đổi |
| Initial JS+CSS raw / gzip | parse `index.html` | 1 build | CHƯA ĐO ở round 1 | **865.508 B / 250.315 B** (hls.js không nằm trong initial) | Đã đo |
| Backend test suite | pytest | 1 | 360 | **386 passed** | +26 regression test |
| ruff / typecheck / lint / build | tools | mỗi commit | pass | pass | Không regression |

> Các lần chạy trung gian (sau từng commit) được lưu tại `C:\Users\DV\AppData\Local\Temp\opencode\sk-audit2\*.json`
> (`baseline_interleaved.json`, `after_auth.json`, `after_node.json`, `after_system.json`, `after_system_rerun.json`, `final.json`).
> `targets` có 2 lần chạy cho kết quả 177 ms rồi 35 ms → xác nhận nhiễu từ tác vụ discovery nền gọi TikTok, **không quy cho code**.

---

## 3. Trạng thái 8 mục "Cần duyệt" (Round 1) — ĐÃ LÀM HẾT

| ID | Vấn đề (round 1) | Commit | Bằng chứng / test |
|---|---|---|---|
| REV-01 | Auth lookup mỗi request | `340471f` | TTL cache digest→snapshot, invalidate on mutate; `tests/test_api_key_cache.py` (5 test). Revoke ngoài tiến trình (bootstrap CLI) có độ trễ **≤ `api_key_cache_ttl_seconds` = 30s**; invalidate ngay khi sửa user trong API. |
| REV-02 | `last_used_at` write mỗi request | `e34254e` | flush ≤1/60s; `tests/test_node_last_used_throttle.py` (5 test, gồm naive datetime & ttl=0 rollback lever). |
| REV-03 | `/system/status` rebuild mỗi poll | `09f4cc7` | TTL 5s + `asyncio.Lock` single-flight; `tests/test_system_status_cache.py` (4 test). `generated_at` là thời điểm lấy mẫu (không đổi schema). |
| REV-04 | Scan FS trong recorder core | `0d94fd0` | `segment_names_cached` invalidate theo `st_mtime_ns`, per-session cache; **test hành vi** `tests/test_recorder_scan_cache.py` so sánh kết quả với `segment_names()` sau thêm/xóa/đổi segment + test uploader upload đúng thứ tự/tập file (2 test). Không đổi detect/ghi/chunk/dedup. |
| REV-05 | Index `created_at DESC` trùng | `a022fc2` | Migration `0022` `DROP INDEX IF EXISTS` / `CREATE INDEX IF NOT EXISTS`, reversible; thử trên copy DB; `tests/test_migration_0022.py`. |
| REV-06 | Resolver tạo client mới | `ab9040d` | `_get_resolver_client()` pooled, đóng trong `TikTokClient.close()` (registry.close ở lifespan); `tests/test_resolver_client_reuse.py` (3 test). |
| REV-07 | Deploy script chết | `14eaa4c` | `git grep deploy_prod` chỉ còn chính báo cáo này; xóa + `tests/test_no_legacy_deploy_script.py`. CI vẫn dùng `cleanup_images.sh`. |
| REV-08 | `_stop_flags` leak + kill-timeout | `b7b0761` | `_prune_finished()` discard flag khi task kết thúc + finally; `tests/test_stop_flags_cleanup.py` (2 test chứng minh flag của session đang chạy **không bị mất**). Phần "kill-timeout không escalate" **không tự sửa** — xem mục 5. |

---

## 4. Đề xuất an toàn đã làm thêm + đã kiểm tra KHÔNG phải vấn đề

| Hạng mục | Hành động / bằng chứng |
|---|---|
| Caddy `encode` khớp SSE | Đã thêm `not path /api/v1/events/stream*` vào `@compressible` (`Caddyfile:26-31`), `precompressed br zstd gzip` (`Caddyfile:47,140`); test static `tests/test_caddy_no_compress_sse.py`:1. Không có Caddy binary local → **chưa `caddy validate` runtime**. |
| Log viewer 500 dòng, không virtualization | Thêm `contentVisibility:"auto"` + `containIntrinsicSize` cho row (`system.tsx:565-570`) — **không thêm dependency**. Cap 500 vẫn giữ (`system.tsx:441`). |
| Preconnect `/media` vô nghĩa (same-origin) | Đã bỏ (`index.html:49-51` trước đây). Không đổi hành vi phát video. |
| Doc drift | `events.py:4` giờ ghi 10s; `settings.py:84` giờ ghi `max_connections=16` đúng `telegram_client.py:82`. Commit `1725d5b`. |
| `jwt.decode` trên event loop | **Đã thử rồi revert**: 40 decode sync 4.8 ms / 0 monitor tick vs `to_thread` 17.3 ms / 11 tick (max gap 12.5 ms). CPU là ưu tiên #2 → giữ nguyên. Không có commit. |
| PRAGMA SQLite | `packages/db/session.py:33-43` có WAL / synchronous=NORMAL / busy_timeout=60000 / foreign_keys / temp_store=MEMORY / cache_size=-8192 trên mọi connection → **đã xác nhận, không đổi**. `mmap_size` **không thêm** (không có số đo ủng hộ). |
| Throttle `upload_progress` | `finalize.py:505-525` + `progress.py:21-22`: stride 5 segment / 2s → **đã đúng, không đổi**. |
| ffmpeg flags | `-c copy` (`supervisor.py:444,576`), reconnect/rw_timeout (`:348-355`), stdout/stderr vào file (`:468,589`), semaphore recording=3 (`main.py:991`) → **đã đúng, không đổi** (line số đã cập nhật sau khi thêm helper cache). |
| SSE queue / cleanup | `events.py:353-359` (`Queue(maxsize=32)`), `:361-366` unsubscribe, `:754-756` keep-alive đơn, ring buffer `log_hub.py:32-39` → **đã đúng, không đổi**. |
| Polling frontend / code-split | `queries.ts:117-136` (không `refetchInterval` cho dữ liệu có SSE), `vite.config.ts:30-35,60-78` route-split + manualChunks → **đã đúng, không đổi**; hls.js 509 kB nằm ngoài initial bundle. |
| Caddy cache header | `Caddyfile:35-39` immutable `/assets` + `Vary: Accept-Encoding`, `:55-63` no-cache `index.html`, precompressed 3 định dạng (`47,140`) → **đã đúng**. |
| Index nóng khác | `EXPLAIN QUERY PLAN`: retention dùng `idx_recording_files_state`; SSE dùng `ix_recording_sessions_created_at`; `users.api_key_hash` & `ILIKE '%q%'` vẫn `SCAN` nhưng auth đã cache 0 query/request, typeahead có cache 45s (`discovery.py:325`) → **không đổi schema**. |
| uvicorn 1 worker | `backend.Dockerfile:95`, `compose:40` → đúng cho 1 GB (state in-memory). **Không thêm worker**. |

---

## 5. Còn thật sự cần duyệt / CHƯA ĐO

| Mục | Lý do không tự làm |
|---|---|
| `PRAGMA mmap_size` | Không có số đo I/O ủng hộ; trên 1 GB có thể tăng address space. **Đề xuất**, không thêm. |
| `system.py:625-640` log stream busy-poll 0.4s | Đổi sang Event/Condition đụng SSE log + tần suất hiển thị; impact rất thấp. **Đề xuất**. |
| Font Google render-blocking (`index.html:27-33`) | Self-host font phải thêm asset (~100 kB) và đổi UI; thuộc base/asset change → cần duyệt. |
| Pin base image digest (`backend.Dockerfile:1,52`, `frontend.Dockerfile:3,36`, bot-api `:latest`) | Thuộc nhóm **base image** — quy tắc round 2 cấm tự đổi. |
| `supervisor.py:627-628` kill-timeout không escalate reap lần 3 | Chạm recorder core, không có test hành vi cho đường dẫn hiếm này → **dừng**, không sửa (đúng điều kiện round 2). |
| RAM idle/peak, CPU, OOM | Docker daemon không chạy (`open //./pipe/dockerDesktopLinuxEngine: ... not found`) → `measure.sh` / `healthcheck.sh` **CHƯA ĐO**. |
| p50/p95/p99 production (qua Caddy + auth thật) | Cần VPS + `API_KEY`; `loadtest.sh` **CHƯA ĐO**. Số local ở bảng 2 không thay thế. |
| Stream end → Telegram, finalize/upload timing | Cần recording thật. **CHƯA ĐO**. |
| Docker image size / CI cache hit / SSE first-byte / precompressed byte | Cần registry + Caddy runtime. **CHƯA ĐO**. |

---

## 6. Diff & rollback

Commit mới (cũ → mới):

```text
7f323fd perf(tools)     deterministic seed / instrumentation / interleaved benchmark
340471f perf(auth)      API-key TTL cache + invalidation
e34254e perf(nodes)     throttle last_used_at 60s
09f4cc7 perf(system)    single-flight TTL cache /system/status
0d94fd0 perf(recorder)  mtime-invalidated segment scan
ab9040d perf(resolver)  shared resolver HTTP client
b7b0761 perf(recorder)  discard stop flags
a022fc2 perf(db)        migration 0022 drop redundant DESC index
14eaa4c chore(deploy)   remove unreferenced deploy_prod.sh
c9b4f06 perf(caddy)     SSE excluded from encode; br>zstd>gzip
dee0878 perf(frontend)  content-visibility log rows; drop /media preconnect
1725d5b docs(perf)      align drifted comments
```

Rollback toàn bộ (từ mới nhất):

```powershell
git revert 1725d5b dee0878 c9b4f06 14eaa4c a022fc2 b7b0761 ab9040d 0d94fd0 09f4cc7 e34254e 340471f 7f323fd
cd backend
.\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider   # verify
# migration 0022: nếu đã apply trên production, chạy `alembic downgrade 0021` TRƯỚC khi revert code
```

Rollback từng phần: `git revert <hash>`. Mọi thay đổi đều backward compatible (env `*_cache_ttl_seconds=0` tắt cache; `node_token_last_used_flush_seconds=0` khôi phục write mỗi request). **Không đổi API contract**, không đụng data dirs, không đọc `.env`.

---

## 7. Giới hạn

- Số ở bảng 2 là local Windows + SQLite tạm, không phải VPS 1 CPU/1 GB; dùng để so sánh tương đối before/after, không để suy ra dung lượng RAM production.
- `tracemalloc peak` đo trong process server qua route instrumentation; giá trị rất nhỏ (0.06–19 MB tuỳ endpoint) và bị nhiễu bởi tác vụ nền → chỉ dùng làm tín hiệu tham khảo.
- Không chạy `caddy validate`, không đo image size, không đo tải thật — các mục này ghi **CHƯA ĐO**, không ước lượng.
- Migration 0022 đã thử trên `migration_test.db` (copy của DB seed); vẫn cần chạy `alembic current` trên staging trước khi deploy.

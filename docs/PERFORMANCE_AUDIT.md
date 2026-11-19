# StreamKeeper — Performance Audit (Round 3, 2026-11-19)

## Tóm tắt (<=10 dòng)

1. Round 3: (A) 2 mục đã duyệt **đều đã làm** (self-host font, log stream event-driven); 2 mục bị cấm (pin base image, kill-timeout escalate) **giữ nguyên**.
2. (B) Frontend: phát hiện `@auth0/auth0-react` (208 kB raw) nằm trong initial dù Auth0 không cấu hình → chuyển sang lazy chunk; i18n EN cũng lazy. Initial JS **871.320 → 656.054 B raw (-25%)**, gzip **250.647 → 191.536 B (-24%)**.
3. (C) Đo mô phỏng local: upload 512 MB/1 GB qua fake Telegram, ffmpeg `-c copy` 120 s, 2-process SQLite contention, soak 50 session/11 phút — **đều có số liệu**, không cần Docker/VPS.
4. Upload: RAM **phẳng ~95 MB** khi file tăng 512 MB → 1 GB → không đệm cả file; `.mp4` đọc 2 lần (hash cho dedup + upload), `.ts` đọc 1 lần — giữ nguyên vì dedup là hành vi nghiệp vụ.
5. ffmpeg: CPU median **0%**, max 3.1–9.4%, RSS **21,2 MB**, không có marker re-encode → `-c copy` đúng.
6. SQLite: 2 process × 300 ghi → **0 lỗi BUSY/locked**, p50 wait **4,2 ms**, max 29 ms; PRAGMA đúng trên mỗi connection → **không chỉnh code**.
7. Soak 660 s: RSS **69,7 → 71,9 MB**, handle 192 → 180, task 52, stop_flag 10 — **không có leak**.
8. Log stream: wakeup lúc idle **2,47 → 0/s**; độ trễ publish→detect **405 → 50 ms** (proxy, bị giới hạn bởi granularity 0,5 s của benchmark).
9. Test **386 → 393 passed**; ruff/typecheck/lint/build pass; smoke **14/14 route HTTP 200**, 11 asset initial đều tồn tại.
10. Production RAM/CPU, p95 thật qua Caddy, finalize→Telegram thật, image size: vẫn **CHƯA ĐO** (không có VPS). `caddy validate` đã chạy local với tag production: **Valid configuration**. Không bịa số.

---

## 1. Bảng Before → After (chỉ số, cách đo, số lần lặp)

| Chỉ số | Cách đo | Lặp | Before | After | Ghi chú / bản chất số |
|---|---|---|---|---|---|
| Initial JS+CSS raw | `scripts/perf_bundle.py` (parse `index.html`) | 1 build | 871.320 B (sau self-host font) | **656.054 B** | -215.266 B (-25%). So với đầu Round 2 (865.508 B): -209.454 B |
| Initial JS+CSS gzip | `gzip.compress(level=9)` | 1 build | 250.647 B | **191.536 B** | -59.111 B (-24%) |
| Total dist raw / gzip | `perf_bundle.py` | 1 build | 2.067.678 / 855.233 B | 2.068.808 / 857.682 B | +~1 kB overhead chia chunk; 20 file font (~359 kB) nằm ngoài initial |
| Chunk `auth0-heavy` | report từ `PERF_ANALYZE_OUT` | 1 build | nằm trong `user-menu` (281 kB) | **208.377 B riêng, lazy** | Chỉ tải khi có `VITE_AUTH0_*` |
| Chunk `i18n.en` | report + grep | 1 build | inline trong initial | ~7.480 B raw, lazy | VI vẫn inline (default) |
| Idle wakeups log stream | `scripts/perf_log_wakeups.py` | 5 s × 3 lần | **2,47/s** | **0,0/s** | Proxy: dùng đúng primitive `sleep(0.4)` vs `Event.wait()` |
| Publish→detect log | cùng script, 20 publish/s | 3 lần | 405 ms | **~50 ms** | Proxy: 50 ms là granularity `wait_for(..., 0.5)` của benchmark |
| Upload 512 MB thời gian | fake Telegram, file streamed | 1 lần | 2,346 s (218,2 MB/s) | 2,653 s (193,0 MB/s) | Nhiễu local, **không khẳng định cải thiện**; không có regression |
| Peak RSS upload 512 MB / 1 GB | psutil sample 10 ms | 1 lần mỗi size | 96,1 MB (512 MB) | 95,2 MB / **95,5 MB (1 GB)** | **Ram phẳng** → không giữ nhiều hơn 1 chunk |
| Số lần đọc file (.mp4 512 MB) | wrap `builtins.open` | 1 lần | 1.073.741.824 B = **2× file** | cùng | hash pass + upload pass; giữ để dedup |
| Số lần đọc file (.ts 16 MB) | cùng | 1 lần | 16.777.216 B = **1× file** | cùng | `.ts` bỏ hash (`telegram.py:260-263`) |
| DB write upload | SQL event listener | 1 lần | 4 | 4 | Không đổi |
| ffmpeg CPU median / max | psutil trên PID thật | 120 s | 0% / 3,1% | 0% / 9,4% | Cùng đường `-c copy`; max là nhiễu |
| ffmpeg RSS | psutil | 120 s | 21,2 MB | 21,2 MB | 8 segment / 2,22 MB |
| SQLite BUSY errors | 2 process × 300 tx | 1 lần | 0 | 0 | WAL + busy_timeout 60 s |
| SQLite wait p50 / max | cùng | 1 lần | 4,25 / 30,38 ms | 4,20 / 29,07 ms | Không đổi có ý nghĩa |
| Soak RSS đầu → cuối | 50 session, mẫu 30 s | 660 s / 23 mẫu | — | **69,71 → 71,86 MB** | +2,15 MB (warm-up), không tăng tuyến tính |
| Soak handle / task / stop_flag | cùng | 23 mẫu | — | 192→180 / 52 / 10 | Đều ổn định, không leak |
| Test suite | pytest | 1 | 386 | **393 passed** | +7 regression test |
| typecheck / lint / build / ruff | tools | mỗi commit | pass | pass | — |
| Smoke route | `vite preview` + curl | 14 route | — | **14/14 HTTP 200**, 11 asset tồn tại | Proxy local, không phải Caddy production |

> Các số dùng để **so sánh tương đối** trước/sau trên Windows local. Chúng **không** thay thế được
> RAM/CPU thật trên VPS 1 GB hay p95 production (xem mục 5).

---

## 2. A. Duyệt có chọn lọc

### 2.1 Self-host font — ĐÃ LÀM (commit `2dff46c`)

- 20 file `woff2` (latin + vietnamese) cho Chakra Petch 500/600/700, IBM Plex Mono 400/500/600, IBM Plex Sans 400/500/600/700 → `frontend/public/fonts/`.
- `frontend/src/styles/fonts.css`: `@font-face` với `font-display: swap` + `unicode-range` (chỉ tải subset cần thiết).
- Bỏ 3 `<link>` third-party khỏi `index.html` (2 preconnect + stylesheet render-blocking).
- **License**: cả 3 family dùng **SIL OFL 1.1**; file `OFL-{chakrapetch,ibmplexmono,ibmplexsans}.txt` được tải từ `google/fonts` và đóng gói cạnh font. OFL cho phép self-host/redistribute kèm license → hợp lệ.
- Caddy: thêm `*.woff2` vào danh sách **không nén lại** trong `@compressible` (`Caddyfile:29`) — font đã nén sẵn, `encode` chỉ tốn CPU vô ích.
- Không có CSP nào trong repo (`git grep content-security-policy` = 0) → **không cần sửa CSP/Caddy khác**.
- Regression test: `tests/test_selfhosted_fonts.py`.

### 2.2 Log stream event-driven — ĐÃ LÀM

- `packages/core/log_hub.py`: `LogWaiter(loop, Event)` + `subscribe()/unsubscribe()`; `publish()` (sync, có thể gọi từ thread structlog) dùng `loop.call_soon_threadsafe(event.set)` → **coalescing** nhiều publish thành 1 wakeup; subscriber closed loop tự bị loại.
- `system.py:621-660`: thay `await asyncio.sleep(0.4)` bằng `asyncio.wait_for(waiter.event.wait(), 15)`; timeout chính là heartbeat 15 s (giữ nguyên); drain `since(cursor, 100)` theo batch cho đến khi hết; **subscribe trước khi yield backlog** để không mất log publish trong khoảng snapshot→wait.
- Dọn subscriber trong `finally` kể cả khi `request.is_disconnected()`.
- Regression test `tests/test_log_stream_event_driven.py`: thứ tự dòng log, heartbeat, coalescing, cleanup.

### 2.3 KHÔNG LÀM (đúng yêu cầu)

- **Pin base image digest** (`backend.Dockerfile`, `frontend.Dockerfile`, bot-api `:latest`) — thuộc diện cấm; giữ nguyên.
- **Escalate kill-timeout lần 3** (`supervisor.py:627-628`) — chạm recorder core, không có test hành vi cho đường dẫn hiếm; giữ nguyên và ghi chú.

---

## 3. B. Frontend

**Phân tích chunk** — `PERF_ANALYZE_OUT=<path> npm run build` (plugin trong `vite.config.ts`, **không thêm dependency**, prod build không đổi khi không set env). Kết quả: `user-menu` kéo `@auth0/auth0-react` (208 kB), `sonner` 32,6 kB, `icons` 24,9 kB, `react-core` 178 kB, `tanstack` 118 kB.

| Việc đã làm | Bằng chứng / tác động |
|---|---|
| Lazy `@auth0/auth0-react` | Tách `auth0-shared.ts` (nhẹ, config/hook, type-only import) + `auth0-heavy.tsx` (lazy). `Auth0ProviderWrapper` dùng `lazy()` + `Suspense fallback={children}` → app không chờ, API không đổi. Initial -208 kB raw |
| Lazy EN dictionary | `i18n.en.ts` tách riêng, `setLang("en")` `import()` rồi notify listener; fallback VI trong lúc chờ. Initial -7,5 kB raw |
| Polling TanStack Query | Rà lại: `queries.ts:117-136` không `refetchInterval` cho dữ liệu có SSE; `nodes/proxies/system` poll là fallback có lý do (không có SSE) → **giữ nguyên** |
| Dependency | 23 deps, grep thấy 4 cái "không dùng trong src" thực ra dùng ở `vite.config.ts` / `styles.css` → **không có dependency thừa để bỏ** |
| Tree-shaking | ESM/Vite mặc định; report cho thấy `hls.js` (509 kB) và `auth0-heavy` (208 kB) nằm ở chunk riêng, không phải initial |

**Smoke test**: `vite preview --host 127.0.0.1 --port 4174`, 14 route (`/`, `/login`, `/targets`, `/targets/:id`, `/discovery`, `/recordings`, `/recordings/:id`, `/nodes`, `/proxies`, `/webhooks`, `/settings`, `/system`, `/users`, `/guide`) → **14/14 HTTP 200**; 11 asset được index.html tham chiếu → tất cả tồn tại trong `dist/`.

---

## 4. C. Đo bằng mô phỏng local

### C1. Finalize → chunk → hash → upload (fake Telegram)

- `scripts/perf_fake_telegram.py`: HTTP server parse multipart **streaming** (64 kB), trả `document.file_size` đúng → client vẫn chạy đúng bước kiểm tra kích thước.
- `scripts/perf_upload_bench.py`: tạo file 512 MB/1 GB bằng ghi từng block 1 MB; wrap `builtins.open` để đếm lần đọc; SQLAlchemy listener đếm query/write; psutil sample RSS 10 ms. Chạy `TelegramStorage.upload_file()` thật.
- **Kết quả**: 512 MB → 2,35 s (before) / 2,65 s (after, nhiễu); 1 GB → 3,86 s; peak RSS **96,1 / 95,2 / 95,5 MB** → RAM không theo kích thước file. `.mp4` đọc 2× (hash dedup + upload), `.ts` đọc 1×.
- **Quyết định: KHÔNG sửa** việc đọc 2 lần. Lý do: `telegram.py:260-294` tính SHA-256 **trước** khi upload để dedup; gộp hash vào lúc upload sẽ phải upload trước rồi mới biết trùng → đổi hành vi dedup (vi phạm ràng buộc). Đây là trade-off có ý thức, không phải lỗi.

### C2. Recorder ffmpeg

- `scripts/perf_recorder_ffmpeg.py`: tạo nguồn HLS local từ `lavfi` (H.264/AAC), serve qua HTTP, chạy **đúng arg set của `supervisor.start_ffmpeg_hls`** (`_input_stream_args("hls")` + `-c copy` + `_video_bsf_args("hls")`, chỉ thêm `-re` để phát theo thời gian thật) trong 120 s.
- **Kết quả**: 8 segment / 2,22 MB, CPU median 0%, max 3,1% (before) / 9,4% (after), RSS 21,2 MB, stderr không có marker `libx264/rawvideo/encoding` → **không re-encode**, không cần sửa.
- Đây là **proxy**: nguồn là local HTTP, không phải TikTok CDN/WAF.

### C3. SQLite contention

- `scripts/perf_sqlite_contention.py`: 2 process `spawn`, mỗi process mở engine riêng, 300 transaction UPDATE/SELECT trên cùng 1 file; đếm BUSY/locked và thời gian chờ; đọc PRAGMA ngay trên connection.
- **Kết quả**: 0 BUSY, p50 4,2 ms, max 29 ms; `journal_mode=wal`, `synchronous=1 (NORMAL)`, `busy_timeout=60000`, `cache_size=-8192` trên **cả 2 connection**. `session_scope()` commit 1 lần/transaction; `upload_progress` đã throttle (`finalize.py:505-525`, stride 5 / 2 s).
- **Quyết định: KHÔNG chỉnh code** (không có bằng chứng lỗi). Regression test `tests/test_sqlite_pragmas.py`.

### C4. Soak test

- `scripts/perf_soak.py`: 50 session giả lập (mỗi session tạo segment, gọi `segment_names_cached`, giữ `uploaded` set, stop flag), chạy **660 s**, sample RSS/handle/task mỗi 30 s.
- **Kết quả (23 mẫu)**: RSS 69,71 → 71,86 MB (min 69,71 / max 71,86; **+2,15 MB**, không tăng tuyến tính), handle 192 → 180, asyncio task **52 không đổi**, `_stop_flags` **10 không đổi**. → **không phát hiện leak**, không cần sửa thêm.
- Proxy: session là mô phỏng (không ffmpeg thật); để đo leak của cấu trúc in-memory là đủ.

---

## 5. Còn cần duyệt / giới hạn chưa đo

| Mục | Trạng thái |
|---|---|
| Pin base image digest | **Cấm theo yêu cầu** — không làm |
| Escalate kill-timeout lần 3 (`supervisor.py:627-628`) | **Cấm theo yêu cầu** — không làm (không có test hành vi) |
| `PRAGMA mmap_size` | Vẫn **Đề xuất**, chưa đo I/O ủng hộ → không thêm |
| RAM/CPU production (OOM) | **CHƯA ĐO** — Docker daemon unavailable |
| p50/p95/p99 production qua Caddy + auth thật | **CHƯA ĐO** |
| Stream end → Telegram thật, image size | **CHƯA ĐO** |
| `caddy validate` (tag `caddy:2.11.4-alpine`) | **ĐÃ XÁC MINH: Valid configuration** (warning format có sẵn từ `b91afff`) |
| Upload benchmark dùng fake server + file ngẫu nhiên | Là **proxy** cho throughput/hash/RAM, không phải Telegram thật |
| ffmpeg dùng nguồn local HTTP | Là **proxy** cho `-c copy`, không phải TikTok CDN |
| Log wakeup benchmark dùng primitive của code | Là **proxy**, không phải SSE client production |

---

## 6. Script chạy lại (PowerShell-friendly)

```powershell
# 1. Seed + HTTP benchmark (cần worktree baseline + 2 server, xem round 2)
$env:PERF_DB="C:/.../sk-audit2/perf.db"
& backend\.venv\Scripts\python.exe scripts\perf_local_seed.py
$env:PERF_BASES="http://127.0.0.1:9124,http://127.0.0.1:9123"
$env:PERF_LABELS="before,after"; $env:PERF_KEY="sk_perf_local_audit_key"
$env:PERF_NODE_TOKEN="node_perf_local_audit_token"; $env:PERF_N="40"
& backend\.venv\Scripts\python.exe scripts\perf_local_bench.py

# 2. Bundle raw+gzip và analyzer
npm run build
& backend\.venv\Scripts\python.exe scripts\perf_bundle.py
$env:PERF_ANALYZE_OUT="C:/.../bundle-report.json"; npm run build

# 3. Log wakeups (chạy 2 lần với PERF_PYTHONPATH khác nhau)
$env:PERF_PYTHONPATH="<baseline_backend>"; $env:PERF_OUT="C:/.../wakeups_before.json"
& backend\.venv\Scripts\python.exe scripts\perf_log_wakeups.py before

# 4. Upload (fake server ở port 8901)
& backend\.venv\Scripts\python.exe scripts\perf_fake_telegram.py
$env:PERF_UPLOAD_MB="512"; $env:PERF_OUT="C:/.../upload.json"
& backend\.venv\Scripts\python.exe scripts\perf_upload_bench.py

# 5. ffmpeg -c copy (120s)
$env:PERF_FFMPEG_SECONDS="120"; $env:PERF_OUT="C:/.../ffmpeg.json"
& backend\.venv\Scripts\python.exe scripts\perf_recorder_ffmpeg.py

# 6. SQLite contention
$env:PERF_SQL_WRITES="300"; $env:PERF_OUT="C:/.../sqlite.json"
& backend\.venv\Scripts\python.exe scripts\perf_sqlite_contention.py

# 7. Soak 11 phút (>10 phút)
$env:PERF_SOAK_SESSIONS="50"; $env:PERF_SOAK_SECONDS="680"
$env:PERF_SOAK_OUT="C:/.../soak.jsonl"
& backend\.venv\Scripts\python.exe scripts\perf_soak.py

# 8. Verify
cd backend; .\.venv\Scripts\ruff.exe check apps packages tests
.\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider
cd ..\frontend; npm run typecheck; npm run lint; npm run build
```

---

## 7. Rollback

Commit Round 3 (cũ → mới):

```text
2dff46c self-host OFL fonts
5b17cac event-driven log stream
ea8b877 lazy EN dictionary
394ada3 lazy @auth0/auth0-react
aaf37c7 bundle report + soak harness (tooling)
2762dfa fake Telegram + upload benchmark (tooling)
683135a ffmpeg -c copy harness (tooling)
e4fffe0 SQLite contention harness + PRAGMA test (tooling)
<report commit> docs update
```

Mỗi việc là 1 commit; rollback từng phần bằng `git revert <hash>`, toàn bộ bằng
`git revert <các hash round 3 theo thứ tự ngược>`. Không đổi schema (không có migration mới,
head Alembic vẫn là `0021`), không đổi API contract, không đụng data dirs. CSS/new chunks chỉ là
asset; nếu revert self-host font thì khôi phục 3 `<link>` trong `index.html` (nằm trong commit đó).

---

## 8. Review findings (độc lập, trước deploy)

Reviewer độc lập diff `b91afff..HEAD` (3 vòng perf) tìm 7 điểm. Tất cả đã xử lý xong trước
khi deploy; mỗi finding **1 commit riêng**, không đổi API contract hay hành vi nghiệp vụ.

| ID | Mức | Kết luận | Commit | Test hồi quy |
|---|---|---|---|---|
| F1 | Medium | **ĐÃ SỬA** – subscribe trước snapshot, drain ở mọi nhánh (kể cả `TimeoutError`) | `0248d7d` | `test_log_stream_event_driven.py::test_log_published_between_subscribe_and_snapshot_is_delivered` |
| F2 | Medium | **ĐÃ SỬA** – `is_configured` đọc `db_user` đã commit | `7653881` | `test_user_telegram_storage.py::test_get_and_update_user_storage` (2 chiều + GET đối chiếu) |
| F3 | Medium | **KHÔNG PHẢI LỖI** – file trùng hash là font biến thiên; chuẩn hóa CSS + thêm test phân biệt tĩnh/biến thiên | `83c3140` | `test_selfhosted_fonts.py::test_font_weights_are_distinct_for_static_families_and_shared_for_variable` |
| F4 | Medium | **ĐÃ XỬ LÝ (cập nhật cuối)** – **loại `0022`**, head Alembic về `0021`; không còn rủi ro rollback | `bef3fbd` | upgrade từ DB trống & từ bản copy `0021` + EXPLAIN QUERY PLAN bên dưới |
| F5 | Low | **ĐÃ SỬA** – reload 1 lần trên `vite:preloadError`; `enLoad` xóa promise reject, retry được | `89c7871` | `frontend/tests/i18n-retry.test.mjs`; `test_frontend_chunk_reload.py` |
| F6 | Low | **ĐÃ SỬA** – tách matcher `/fonts/*` (`max-age=604800`, không `immutable`), ra khỏi `@spa` | `19363f0` | `test_caddy_no_compress_sse.py::test_font_cache_is_separate_from_spa_and_not_immutable` |
| F7 | Low | **ĐÃ SỬA** – hard bound 1024, evict oldest sau khi quét hết hạn | `88cece8` | `test_api_key_cache.py::test_cache_is_hard_bounded_when_all_1100_keys_are_still_live`, `::test_expired_entries_are_evicted_before_live_ones` |

### F3 — bằng chứng phản biện (giả positiv)

- File `ibm-plex-sans-400-latin.woff2` trong repo có SHA-256
  `e2291e842cf5af167122a22881a740c7f2dda7716f1e8cd76680264f4a859470`, **khớp chính xác**
  file CDN Google Fonts hiện tại (`fonts.gstatic.com/.../zYXzKVEl...1syxeKYY.woff2`).
- `fontTools`: có bảng `fvar`, trục `wght` **100–700**, `usWeightClass=400` (instance mặc định).
  Google Fonts trả **cùng một URL woff2 cho cả 400/500/600/700** → 4 file trùng byte là đúng.
- Các family tĩnh (`chakra-petch`, `ibm-plex-mono`) có hash **khác nhau** từng weight → không có lỗi copy.
- CSS đã đổi 8 rule trùng lặp thành 2 rule `font-weight: 400 700` (đúng cú pháp font biến thiên);
  không tải thêm file, không đổi font-family/weight hiển thị.

### F4 — số đo và quyết định cuối: LOẠI 0022

Benchmark tham khảo (`scripts/perf_migration_0022.py`; `sqlite3`, 6.000 dòng INSERT/transaction,
9 lần chạy/đợt, đổi thứ tự để giảm nhiễu; script được giữ lại **chỉ làm benchmark tham khảo
cho đợt sau**, không còn dùng để biện minh cho migration):

| Đợt | Không có index trùng | Có index trùng | Chênh |
|---|---|---|---|
| 1 | 36,39 ms median (35,61 mean) | 40,23 ms median (42,80 mean) | +10,56% |
| 2 | 36,96 ms median (43,37 mean) | 50,04 ms median (60,70 mean) | +35,37% |

Dù có chênh tương đối, **lợi ích tuyệt đối chỉ ~4–13 ms cho 6.000 dòng**, trong khi
`recording_sessions` thực tế chỉ insert ~1 dòng/phiên stream. Quan trọng hơn: rollback image với
DB đã ở `0022` sẽ fail ở `alembic upgrade head` (`Can't locate revision identified by '0022'`).
Vì release này **chưa deploy**, quyết định cuối là **xóa migration 0022 và test của nó**, đưa head
Alembic về `0021`, bỏ luôn mục downgrade trong README.

Xác nhận sau khi xóa: `alembic heads` = `0021`; `alembic upgrade head` từ DB trống và từ bản copy
đang ở `0021` đều pass (xem output trong báo cáo deploy). `Base.metadata` vốn đã có
`ix_recording_sessions_created_at` nên bootstrap không phụ thuộc vào 0022. EXPLAIN QUERY PLAN các
query liên quan (`recent_300`, `by_target_recent`, `claimable`) không thoái lui: đều là
`SEARCH/SCAN … USING INDEX`, không có `SCAN recording_sessions` toàn bảng hay temp B-tree mới.

### Xác minh cuối (sau 7 commit)

| Hạng mục | Lệnh | Kết quả |
|---|---|---|
| Backend test | `python -m pytest -q backend/tests` | **399 passed**, 1 warning (Starlette/httpx deprecation, có sẵn). Giảm 1 do xóa `test_migration_0022.py` |
| Lint backend | `python -m ruff check backend/` | All checks passed |
| Frontend test | `npm test` (trong `frontend/`) | i18n retry regression: OK |
| Lint / typecheck FE | `npm run lint`, `npm run typecheck` | pass |
| Build FE | `npm run build` | ✓ built in 2,66 s |
| Initial JS+CSS raw | `python scripts/perf_bundle.py` | **654.632 B** (baseline 656.054 B → −1.422 B) |
| Initial JS+CSS gzip | cùng script | **191.660 B** (baseline 191.536 B → +124 B, +0,06%) |

Không có tăng đáng kể so với baseline. Caddyfile đã validate bằng đúng tag production
`caddy:2.11.4-alpine` trên máy review: `Valid configuration` (chi tiết ở `docs/DEPLOY_CHECKLIST.md`).
Lưu ý: `ruff check scripts/` còn 46 lỗi **có sẵn** ở các harness perf cũ (không nằm trong gate CI
`ruff check backend/`); file mới `scripts/perf_migration_0022.py` sạch.

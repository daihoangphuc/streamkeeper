# StreamKeeper — Performance Audit (2026-11-19)

## Tóm tắt (<=10 dòng)

1. Repo **đã được tối ưu rất kỹ** ở các vòng lặp nền, ffmpeg `-c copy`, media byte-path và Caddy; audit này **xác nhận lại bằng code** chứ không viết lại.
2. Phase 0: **KHÔNG đo được RAM/CPU/p95 production** — Docker daemon không chạy trên máy này (`error during connect: ... dockerDesktopLinuxEngine ... The system cannot find the file specified`). Ghi **CHƯA ĐO**, không suy diễn số.
3. Đo được: backend **360 → 362 test pass**, ruff/typecheck/lint pass, frontend build **1.708.537 bytes / 49 file** (byte-for-byte không đổi sau audit).
4. Latency API đo local (uvicorn + throwaway SQLite, **không phải VPS**): `/healthz` conc=1 p50 **3.88 ms** → **4.50 / 7.75 ms**; nhiễu rất lớn, **không đủ bằng chứng** để nói cải thiện hay thoái lui.
5. 3 thay đổi **an toàn, đã commit**: offload syscall trong export (`ac1ee42`), chunk bind-variable khi retention (`11fad09`), jitter retry Telegram (`94f9636`).
6. Còn **5 nhóm rủi ro trung bình+** (auth lookup/cache, node `last_used_at` write, `/system/status` cache, filesystem scan trong recorder, index trùng) → **Cần duyệt**, không tự sửa.
7. Ưu tiên RAM > CPU > latency đã được tôn trọng: **không** thêm workers, dependency, hay thay đổi schema/concurrency/recorder logic.
8. Không đụng `sqlite_data`, `tg_cache`, `scratch`, `media`, không đọc file `.env`, không tạo migration.
9. Kết luận: hệ thống không có bottleneck "lớn còn sót"; phần còn lại là tối ưu vi mô cần số đo từ VPS/staging trước khi quyết định.

---

## Phase 0 — Baseline & luồng api/worker

### Luồng (static, có `file:line`)

```
Browser ── Caddy :8080 ──┬── /assets/*   file_server + precompressed br/gz/zst   [Caddyfile:33-46]
                         ├── /media/*    forward_auth(HMAC, không DB) → file_server đọc tg_cache [Caddyfile:82-129]
                         ├── /api/*      reverse proxy → api:8000 (flush_interval -1 cho SSE) [Caddyfile:64-68]
                         └── SPA         index.html no-cache                     [Caddyfile:50-61]

api:8000   uvicorn 1 worker, 160m  ──┐                       [compose:40,191-192]
worker     unified loop, 320m       ──┼── SQLite WAL /data/streamkeeper/streamkeeper.db
  poller ──> recorder ──> postprocess ─┤                       [worker/main.py:7-17,49-57]
  + retention/maintenance/reconcile   ─┘
  upload .ts ──> telegram-bot-api (96m) ──> tg_bot_api_data (đọc lại qua đĩa, không proxy HTTP)
Tổng cap mặc định 640 MiB / 1 GiB                             [compose:188-190]
```

### Đo được / không đo được

| Hạng mục | Baseline (trước audit) | Sau 3 commit | Bằng chứng / trạng thái |
|---|---|---|---|
| RAM idle/peak container | **CHƯA ĐO** | **CHƯA ĐO** | Docker daemon unavailable; cap tĩnh 160/320/96/64 MiB (`compose:188-192`) **không phải số đo** |
| CPU idle / loadavg | **CHƯA ĐO** | **CHƯA ĐO** | `scripts/measure.sh:53-57` cần `docker stats` + `free` trên VPS |
| p50/p95/p99 production | **CHƯA ĐO** | **CHƯA ĐO** | `scripts/loadtest.sh:12-18` cần stack chạy + `API_KEY` |
| `/healthz` p50 conc=1 (local) | 3.88 ms | 4.50 / 7.75 ms | `bench.py`, uvicorn local + throwaway DB; **nhiễu, không kết luận** |
| `/healthz` p95 conc=4 (local) | 24.93 ms | 55.93 / 46.67 ms | cùng nguồn; **nhiễu, không kết luận** |
| `/healthz` p99 conc=8 (local) | 56.79 ms | 124.45 / 125.17 ms | cùng nguồn; **nhiễu, không kết luận** |
| Thời gian stream end → Telegram | **CHƯA ĐO** | **CHƯA ĐO** | cần recording thật; `stream_upload_enabled=true` (`compose:76`) chỉ là cấu hình |
| Bundle frontend (raw) | 1.708.537 B / 49 file | 1.708.537 B / 49 file | `npm run build` trước/sau, hash chunk giữ nguyên |
| Chunk lớn nhất | hls 509.03 kB, user-menu 281.69 kB | giữ nguyên | output build; hls load theo nhánh `isHls` (`video-player.tsx:124-136`) |
| Kích thước Docker image | **CHƯA ĐO** | **CHƯA ĐO** | cần `docker image ls` trên máy build |
| Kích thước precompressed (.br/.gz/.zst) | **CHƯA ĐO** | **CHƯA ĐO** | có sinh lúc build (`frontend.Dockerfile:43-56`), chưa đo byte |

> Local benchmark: Windows 11, Python 3.13.14 (.venv), uvicorn 1 worker, DB tạm trong
> `C:\Users\DV\AppData\Local\Temp\opencode\sk-audit` (đã bootstrap tại revision 0021).
> Chạy từ thư mục tạm để pydantic **không đọc** `.env` của repo. Không có Caddy, không có worker,
> DB rỗng → **không đại diện cho production 1 CPU / 1 GB**. Hai lần chạy sau cho thấy độ phân tán
> p50 conc=1 là 4.5–7.75 ms, lớn hơn cả hiệu ứng cần tìm → không dùng để chứng minh tối ưu.

---

## Phase 1/2 — Findings & thay đổi

### A. Đã sửa trong audit này (3 commit, mỗi commit 1 tối ưu)

| ID | file:line | Vấn đề | Bằng chứng (trước sửa) | Impact | Risk | Trạng thái |
|---|---|---|---|---|---|---|
| AUD-01 | `backend/apps/api/routers/recordings.py:778-783,793,903,916,934` (trước sửa: 779,788-790,897,910,928) | `shutil.disk_usage` / `os.remove` / `os.path.getsize` đồng bộ trong `async def _run_export_job` → stall event loop API (dù đã có `asyncio.to_thread` ở hầu hết nơi khác, `system.py:492-495`) | `free_bytes = shutil.disk_usage(tmp_root).free` ngay trên loop; `os.path.getsize(out_path)` trong nhánh `set_done` | CPU/latency (thấp–TB, chỉ lúc export) | Thấp | **ĐÃ XÁC NHẬN + ĐÃ SỬA** `ac1ee42`; giữ nguyên thông báo lỗi `OSError`; ruff + 362 test pass. Giảm 2 lần `statvfs` xuống 1 ở nhánh fallback. Hiệu ứng **CHƯA ĐO** (cần export thật) |
| AUD-02 | `backend/apps/postprocess_worker/deletion.py:274,296` (trước sửa: 264,285) | `IN (expired_ids)` / `IN (failed_ids)` không chia chunk, trong khi playback đã chunk 500 (`recordings.py:688-694`) → "too many SQL variables" khi backlog lớn | `select(RecordingFile).where(RecordingFile.id.in_(expired_ids))` | ổn định retention; CPU/IO không đổi | Thấp | **ĐÃ XÁC NHẬN (static) + ĐÃ SỬA** `11fad09`; helper `_chunk_ids` (`deletion.py:30-35`), vẫn **1 transaction** cho toàn bộ; test `test_retention_chunk_ids_stay_below_sqlite_bind_limit` pass |
| AUD-03 | `backend/packages/storage/telegram_client.py:204-205,231-232,310,346` | Backoff cố định `(1,2,5,10,30)` không jitter → nhiều upload dính 429 cùng retry một nhịp (thư viện adapter đã có jitter: `packages/adapters/tiktok/client.py:186`) | `await asyncio.sleep(backoff[min(attempts-1, len(backoff)-1)])` | chống retry đồng bộ (thấp) | Thấp | **ĐÃ XÁC NHẬN + ĐÃ SỬA** `94f9636`; `_retry_backoff_delay()` jitter ±20%, **giữ nguyên** `retry_after` do server trả (`telegram_client.py:187,299`) và pacing `_wait_for_rate_limit`; test bounds + randomness pass |

Verification sau mỗi commit: `ruff check apps packages tests` → `All checks passed!`; `pytest -q -p no:cacheprovider` → `360 → 361 → 362 passed, 1 warning` (warning Starlette/httpx có sẵn); frontend `typecheck`/`lint` pass, `build` byte-identical. Không có cải thiện đo được từ local benchmark → **không revert**, vì 3 thay đổi không nằm trên đường `/healthz` và không đổi hành vi; lợi ích chỉ xác nhận được bằng measurement có chủ đích (xem "Giới hạn chưa đo").

### B. Xác nhận có sẵn trong source (KHÔNG phải commit của audit này)

| file:line | Điều đã xác nhận | Trạng thái |
|---|---|---|
| `recorder_worker/main.py:923-940`, `supervisor.py:133-136`, `recorder_worker/main.py:45-49,75-86` | Claim loop idle 8s, cache free-disk/edge-count 30s, `statvfs` đẩy ra `to_thread` | **ĐÃ XÁC NHẬN (code)** |
| `api/routers/events.py:241-270,353-359,754-756`, `settings.py:288` | 3 snapshot gộp 1 transaction/user/cycle, queue `maxsize=32`, bỏ keep-alive trùng, idle 10s | **ĐÃ XÁC NHẬN (code)** |
| `api/routers/_telegram_media.py:205-219,233-237`, `storage/cache_accounting.py:20-24` | Path local dùng vĩnh viễn (không TTL 2400s), cache eviction theo byte counter có lock | **ĐÃ XÁC NHẬN (code)** |
| `hooks/use-health.ts:64,87-103` | Chỉ poll `/healthz`, bỏ `/metrics` + `/readyz` | **ĐÃ XÁC NHẬN (code)** |
| `packages/db/session.py:33-43` | PRAGMA WAL / synchronous=NORMAL / busy_timeout=60s / cache_size=-8192 trên **mọi** connection | **ĐÃ XÁC NHẬN (code)** |
| `supervisor.py:310-334,423,443-451,555` | `-c copy`, reconnect/rw_timeout, stdout/stderr vào file (tránh deadlock pipe) | **ĐÃ XÁC NHẬN (code)** |
| `storage/telegram.py:91-99,260-294`, `telegram_client.py:250-271` | Hash streaming 1 MB/block, `.ts` bỏ hash, upload truyền **file handle** (httpx chunk 64 KiB), dedup theo sha/size | **ĐÃ XÁC NHẬN (code + httpx 0.28.1 trong .venv)** |
| `Caddyfile:26-29,33-46,64-68` | Precompressed, immutable `/assets`, no-cache `index.html`, SSE `flush_interval -1` | **ĐÃ XÁC NHẬN (code)** |
| `backend.Dockerfile:95`, `compose:40` | 1 uvicorn worker — đúng cho 1 GB (state in-memory: SSE, rate-limit, JWKS) | **ĐÃ XÁC NHẬN (code)** |

---

## Xếp hạng (Impact × Confidence) / (Risk × Effort)

Thang đánh giá là **chất lượng tĩnh có lý do bằng chứng, không phải số đo**; ưu tiên tổng thể: RAM > CPU > latency > finalize/upload > bundle > image/CI.

| Thứ tự | ID | Impact | Confidence | Risk | Effort | Quyết định |
|---|---|---|---|---|---|---|
| 1 | AUD-01 | TB (CPU lúc export) | Cao (`file:line` rõ) | Thấp | Thấp | **Đã làm** `ac1ee42` |
| 2 | AUD-02 | TB (ổn định retention) | Cao | Thấp | Thấp | **Đã làm** `11fad09` |
| 3 | AUD-03 | Thấp (CPU/429) | Cao | Thấp | Thấp | **Đã làm** `94f9636` |
| 4 | REV-01 | TB–Cao (CPU/DB read/request) | Cao | TB (đổi ngữ nghĩa revoke) | TB | Cần duyệt |
| 5 | REV-02 | TB–Cao (write contention → locked) | Cao | TB (auth edge) | TB | Cần duyệt |
| 6 | REV-04 | TB (latency event loop) | Cao | **Cao (logic recorder)** | TB | Cần duyệt |
| 7 | REV-03 | Thấp–TB (CPU 1 core) | Cao | Thấp–TB (stale snapshot) | Thấp | Cần duyệt |
| 8 | REV-05/06/07/08 | Thấp | TB–Cao | TB–Cao | TB | Cần duyệt / Đề xuất |

Không có hạng mục **RAM** nào vừa có bằng chứng vừa có risk/effort thấp để tự sửa → đúng ràng buộc "RAM trước, nhưng không tối ưu cảm tính".

---

## Cần duyệt (không tự sửa — rủi ro trung bình trở lên / đổi hành vi observable / schema)

| ID | file:line | Vấn đề | Bằng chứng | Impact | Risk | Đề xuất |
|---|---|---|---|---|---|---|
| REV-01 | `backend/apps/api/auth.py:63` | Tra `User` bằng `api_key_hash` **mỗi request**, không TTL cache (JWT đã có JWKS cache 24h: `auth0.py:21-24`) | `result = await session.execute(select(User).where(User.api_key_hash == hash_api_key(raw)))` | ~1 SELECT + 1 session/request; rõ nhất khi load test auth | Trung bình — cache làm chậm revolve/rotate key | TTL ngắn (≤30s) kèm invalidate khi rotate/disable/đổi role; **cần quyết định sản phẩm** |
| REV-02 | `backend/apps/api/routers/nodes.py:242-243` | `require_node_auth` **ghi `last_used_at` + commit** trên mọi heartbeat/claim/progress/upload của edge node | `token_row.last_used_at = datetime.now(UTC); await db.commit()` | Write amplification vào cùng file SQLite với worker → nguồn "database is locked" | Trung bình — đổi auth edge | TTL-cache token đã verify + gom flush `last_used_at` 30–60s |
| REV-03 | `backend/apps/api/routers/system.py:486-511` | `/system/status` rebuild mọi thứ mỗi lần poll (~10s ở FE `system.tsx:139`): 4× `to_thread` (`/proc`, cgroup, disk) + 8 COUNT | `await asyncio.to_thread(_host_info)` … `db, counts, workers = await _database_status()` | CPU 1-core | Thấp–TB — làm `generated_at` stale | TTL 5s; bypass bằng nút refresh; cần định nghĩa lại ngữ nghĩa "live snapshot" |
| REV-04 | `recorder_worker/main.py:311,318,389,631,651,655`; `postprocess_worker/finalize.py:85,352` | `os.scandir` / `getsize` / `total_segment_count` chạy đồng bộ trên event loop, có path gọi mỗi 5s (`settings.py:190`) | `names = supervisor.segment_names(sdir)`; `(lambda: supervisor.total_segment_count(sdir))` | Latency loop khi ~1800 segment | **Cao theo quy ước audit** — logic recorder | Gom thành 1 hàm rồi `await asyncio.to_thread`, cache danh sách segment theo session |
| REV-05 | `migrations/versions/0003_perf_indexes.py:17` vs `0021_session_created_at_index.py:27`; `models.py:210-225` | Index `created_at DESC` trùng index `created_at` (SQLite scan ngược B-tree) | hai lệnh `CREATE INDEX` cùng cột | Dung lượng + write amplification mỗi INSERT session | Trung bình — **đổi schema** | `EXPLAIN QUERY PLAN` trên copy DB production trước, rồi migration drop index |
| REV-06 | `packages/adapters/tiktok/client.py:239` (gọi từ `strategies.py:248,311,405,524`) | Tạo `httpx.AsyncClient` mới mỗi lần gọi Worker Edge Resolver | `async with httpx.AsyncClient(...) as client: resp = await client.get(target_url)` | 1–3 TLS handshake/target/cycle — **chỉ khi** bật `TIKTOK_WORKER_RESOLVER_URL` (không đọc `.env` để biết) | Trung bình — network/concurrency adapter | Dùng shared client trong `TikTokClient`, đóng ở `close()` |
| REV-07 | `docker/scripts/deploy_prod.sh:4,13-15,19-20,37` | Script deploy legacy **không ai gọi** (grep `deploy_prod` = 0), dùng riêng overlay → mất mem_limit/log rotation; copy DB không transaction-safe; `up -d` trước migration; rollback kéo `:latest` | nội dung file | Deploy safety (không phải RAM/CPU) | Trung bình nếu operator chạy tay | Xoá hoặc đánh dấu deprecated, trỏ tới `.github/workflows/deploy.yml` |
| REV-08 | `recorder_worker/main.py:257,275-277`; `supervisor.py:606-607` | `_stop_flags` chỉ tăng; kill-timeout không escalate reap lần 3 | comment "Chi THEM vao, khong bao gio bo di"; `except TimeoutError: log.warning(...)` | RAM rất nhỏ / zombie cực hiếm | Cao theo quy ước — logic recorder | `discard()` trong `finally` sau khi terminate xong; re-`kill()`+`wait()` |

---

## Đã kiểm tra nhưng KHÔNG phải vấn đề

| Điểm | Kết luận |
|---|---|
| Caddy `encode @compressible zstd gzip` có khớp SSE (`Caddyfile:26-29` không loại trừ `/api/v1/events/stream`) | **Không có bằng chứng gây hại**: Caddy 2.11 không buffer `text/event-stream`; `flush_interval -1` đã đặt (`Caddyfile:64-68`). Runtime SSE first-byte **CHƯA ĐO**. Nếu muốn strict: thêm `not path /api/v1/events/stream*` — **ĐỀ XUẤT**, không tự đổi. |
| Thứ tự `precompressed br gzip zstd` (`Caddyfile:45,138`) lệch default `br zstd gzip` | Ảnh hưởng rất thấp (chỉ client支持 zstd không支持 br); **ĐỀ XUẤT**, không đổi khi chưa đo. |
| `settings.py:111` `export_tmp_prefer_shm=True` (audit cũ) | **Đã sai ở hiện tại**: `settings.py:115` = `False`, compose cũng mặc định disk. Không phải vấn đề. |
| `SSE_IDLE_INTERVAL_SECONDS` audit cũ đề xuất 20s | Đã cố ý giữ 10s (`settings.py:282-288`, `compose:83-86`) để không trễ thông báo live; **đúng**, không đổi. |
| Doc drift: `events.py:4` ghi idle ~5s (code 10s); `settings.py:78` ghi `max_connections=4` (code `telegram_client.py:82` = 16) | Chỉ sai comment, **không ảnh hưởng hiệu năng**; ghi nhận để sửa ở commit tài liệu riêng. |
| `refetchInterval` còn ở `nodes.tsx:81-82`, `proxies.tsx:69`, `system.tsx:139`, `node-detail-modal.tsx:103` | Có lý do: các endpoint realtime này **không có SSE**; `queries.ts:117-136` không poll cho dữ liệu có SSE. **Không phải polling thừa**. |
| Log viewer `system.tsx:437-445` render tối đa 500 dòng, chưa virtualization | Chấp được với 1 user; **đề xuất** dùng `content-visibility: auto` thay vì thêm dependency nặng (vi phạm ràng buộc). |
| `export_jobs.py` GC, `_PREFETCH_TASKS`, `_retry_tasks` | Đều có done-callback / GC định kỳ (`export_jobs.py:317-337`, `finalize.py:237-270`); không rò rệt. |
| `MALLOC_ARENA_MAX=2` (`compose:53-58`) | Đúng; comment ghi rõ đã thử `PYTHONMALLOC=malloc` và RSS tăng 32→64 MB nên **đừng thêm lại**. |
| uvicorn workers=1 | Đúng cho 1 GB; thêm worker làm nhân RAM và split-brain state in-memory (`events.py:341-347`, `middleware.py:89`). |

---

## Diff & rollback

```text
94f9636  perf(telegram): jitter fixed retry backoff to avoid lockstep retries
11fad09  perf(retention): chunk IN() queries to stay under SQLite bind limit
ac1ee42  perf(api): offload export statvfs/remove/getsize off the event loop
```

Xem chi tiết: `git show <hash>`. Tổng: 5 file source/test, **không** đổi API contract, **không** đổi DB schema,
**không** thêm dependency, **không** đụng dữ liệu.

Rollback toàn bộ (từ mới nhất):

```powershell
git revert 94f9636 11fad09 ac1ee42
# verify
.\backend\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider   # backend cwd
git revert --abort   # nếu conflict / test fail
```

Rollback từng phần: `git revert <hash>` tương ứng. Nếu đã deploy image cũ hơn, dùng tag `:<sha>`
theo quy trình rollback trong `README.md:189-196` (không cần migration ngược).

---

## Giới hạn chưa đo / cần measurement trên VPS

1. **RAM idle/peak & OOM**: `bash scripts/measure.sh before/after` + `docker stats` — không chạy được ở đây (Docker daemon down). Đây là ưu tiên số 1 theo objective.
2. **CPU idle**: cùng script; cần so sánh khi đã chạy ổn định >15 phút (`measure.sh:39-40`).
3. **p50/p95/p99 thật**: `API_KEY=sk_... BASE_URL=http://127.0.0.1:8080 bash scripts/loadtest.sh` (`loadtest.sh:12-18`) — local benchmark trong bảng trên **không thay thế** được con số này.
4. **stream end → upload Telegram**: cần một recording thật + log `finalize`/`upload_progress` (`README.md:221`).
5. **Hiệu ứng của AUD-01/02/03**: AUD-01 chỉ phát huy khi export MP4 chạy đồng thời với request khác; AUD-03 chỉ khi có 429/5xx/TransportError. Cần instrumentation hoặc log timing trên staging — hiện **CHƯA ĐO**, không khẳng định mức cải thiện.
6. **Bundle nén**: mới đo raw bytes; chưa đo `.br/.zst` thực tế do Caddy phục vụ.
7. **Image size / CI cache hit**: cần `docker image ls`, GitHub Actions cache metrics — **CHƯA ĐO**.
8. **EXPLAIN QUERY PLAN** cho REV-05 và các query `ILIKE '%q%'` (`discovery.py:260-262`, `recordings.py:349-350`): chạy trên **copy** DB, không đụng `sqlite_data`.
9. Mọi con số "lần/ngày" trong `PERFORMANCE_ANALYSIS.md` là suy luận từ chu kỳ `sleep`, **không phải measurement**; báo cáo này không dùng chúng làm bằng chứng.

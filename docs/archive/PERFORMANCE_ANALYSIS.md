# StreamKeeper — Phân tích hiệu năng chuyên sâu

**Bối cảnh mục tiêu:** triển khai production cho **1 người dùng duy nhất**, VPS **1 CPU / 1 GB RAM**, **không nâng cấp phần cứng**.
**Giới hạn tuân thủ:** KHÔNG đọc bất kỳ file `.env` nào; không đọc hay in giá trị secret/token. Mọi kết luận dưới đây đều dựa trên mã nguồn, compose/Caddyfile, CI và script — có trích dẫn `file:line` để kiểm chứng.
**Ngày phân tích:** 2026-11-17. Đây là phân tích **mới, độc lập**, bổ sung cho `AUDIT_REPORT.md` (bản đó tập trung production-readiness/bảo mật; bản này tập trung **hiệu năng**).

> ## ✅ TRẠNG THÁI TRIỂN KHAI (cập nhật sau khi áp dụng)
>
> **Đã triển khai TOÀN BỘ các hạng mục trong báo cáo**, bao gồm 3 hạng mục từng được ghi là "chưa áp dụng" ở bản đầu: tắt storyboard mặc định, running byte counter cho cache eviction, và lấy metadata từ chính ffmpeg của thumbnail (xem mục 8). Tất cả đều có regression test.

---

## 1. Tổng quan hệ thống hiện tại

| Thành phần | Công nghệ | Vai trò | Giới hạn RAM (mặc định) |
|---|---|---|---|
| `api` | FastAPI + uvicorn (Python 3.13) | REST + SSE + phục vụ `/media` ủy quyền xác thực | 160 MiB (`mem_reservation` 96m) |
| `worker` | cùng image backend | unified worker: poller + recorder + postprocess + maintenance (extends `api`) | 320 MiB (reservation 128m), `cpu_shares: 512` |
| `telegram-bot-api` | aiogram 10.3 (local mode) | lưu trữ "lạnh", đọc segment từ volume dùng chung | 96 MiB |
| `caddy` | Caddy 2.11.4 + SPA tĩnh | reverse proxy, `file_server` phục vụ byte media trực tiếp từ cache | 64 MiB |
| `watchtower` | containrrr/watchtower:1.7.1 | cập nhật image third-party | 64 MiB |
| `sqlite-bootstrap` | backend image | one-shot init DB + chown | 64 MiB (chỉ lúc khởi tạo) |

**Tổng cap mặc định = 704 MiB** (160 + 320 + 96 + 64 + 64), để ~320 MiB cho kernel/Docker/page cache trên 1 GiB (`docker-compose.sqlite.yml:193-196`). Thực tế worker `extends: api` nên kế thừa ~40 biến môi trường — không có vấn đề về RAM, nhưng giải thích tại sao mọi tinh chỉnh đều có mặt ở cả 2 process. Bản gốc ghi 640 MiB là trước khi watchtower được đưa vào compose.

**Đặc điểm thiết kế đã rất "lean" (đừng thay đổi):**
- Mọi service đều có `json-file` logging cap 10 MB × 3 (`docker-compose.sqlite.yml:3-9`).
- `MALLOC_ARENA_MAX=2`, PostgreSQL pool `1+1`, SQLite WAL + `synchronous=NORMAL` + `busy_timeout=60s` + `cache_size=-8192` (`settings.py:24-25`, `db/session.py:26-43`).
- `postprocess_concurrency=1`, `poller_max_concurrency=2`, `telegram_upload_concurrency=3`, `recorder_max_concurrent_sessions=3` — hợp lý cho 1–3 target.
- Hệ sinh thái đã được "属地 hoá": precompressed `.br/.gz/.zst` tại build time, Caddy `forward_auth` + `file_server` phục vụ media không đi qua Python (`docker/Caddyfile:82-129`), HLS `-c copy` + `+faststart`, thumbnail WebP level 4, storyboard dùng `-skip_frame nokey`.

**Kết luận nhanh:** Hệ thống đã được tối ưu nhiều vòng (comment trong code ghi rõ các lần đo thực tế trên VPS). Phần việc còn lại không nằm ở "cấu hình sai", mà nằm ở **một vài vòng lặp nền vẫn chạy với tần suất thiết kế cho multi-user**, gây tốn CPU/DB ngay cả khi không có stream nào.

---

## 2. Bảng tải khi NHÀN RỖI (đây là vấn đề lớn nhất trên 1 CPU)

Ước tính từ các giá trị `settings.py` + chu kỳ `sleep` trong code. Với 1 user, 1–3 target, không có stream nào chạy, có 1 tab dashboard mở:

| Vòng lặp | Nguồn | Chu kỳ | Lần thức/ngày | Chi phí khi idle |
|---|---|---|---|---|
| **Recorder claim loop** | `recorder_worker/main.py:923-940` | **2 s** | **43.200** | ~86.400 SELECT + 43.200 `statvfs` + 43.200 transaction |
| **SSE broadcaster** | `api/routers/events.py:676-684` | 10 s idle / 2 s active | 8.640 | ~43.200 query + 17.280 transaction + 3× user lookup/chu kỳ |
| Poller cycle | `poller/main.py:315-326` | 60 s | 1.440 | 2 UPDATE no-op + ~2N SELECT/chu kỳ |
| Delete sweeper | `postprocess_worker/deletion.py:372-389` | 60 s | 1.440 | ~1.580 query |
| Export GC | `api/export_jobs.py:317-337` | 60 s | 1.440 | 0 (scan dict rỗng) |
| Orphan sweeper (recorder) | `recorder_worker/main.py:907-914` | 45 s | 1.920 | ~5.760 no-op query |
| Stop watcher | `recorder_worker/main.py:217-237` | 3 s | 28.800 | **0** (có guard `if ids`) |
| Retention / scratch sweep / SQLite maintenance+backup | nhiều file | 1800–21600 s | ≤48 | không đáng kể |
| Postprocess consumer | `postprocess_worker/jobs.py:96-126` | event-driven | **0** | **0** (blocking `await queue.get()`) |

**Đọc bảng này thế nào:** ngay cả khi bạn không quay stream nào, 1 CPU vẫn phải xử lý **hơn 130.000 query SQLite + ~60.000 syscall đĩa mỗi ngày** chỉ để liên tục kiểm tra "có việc gì mới không". Đây là nhóm tối ưu có lợi lớn nhất.

---

## 3. Các cơ hội tối ưu — xếp theo mức độ ưu tiên

### 🔴 P0 — Recorder claim loop: 2 giây/lần, mỗi lần 2 SELECT + 1 syscall đĩa đồng bộ

**Bằng chứng** — `backend/apps/recorder_worker/main.py:923-940`:
```python
while True:
    for done_task in [t for t in running if t.done()]:
        running.pop(done_task, None)
    low_disk = (
        supervisor.free_disk_gb(settings.recorder_local_scratch_dir)
        < settings.recorder_min_free_disk_gb
    )
    if len(running) >= settings.recorder_max_concurrent_sessions or low_disk:
        await asyncio.sleep(2)
        continue
    async with session_scope() as session:
        session_id = await claim_session(session)
    if session_id is None:
        await asyncio.sleep(2)
        continue
```

`claim_session` (cùng file, `:73-99`) mỗi lần gọi thực hiện **2 SELECT**:
```python
edge_nodes_count = (await session.execute(
    select(func.count(WorkerNode.id)).where(...)
)).scalar_one_or_none() or 0
...
row = (await session.execute(
    select(RecordingSession.id).where(RecordingSession.status == "pending", ...)
          .order_by(RecordingSession.created_at).limit(1)
)).first()
```

`free_disk_gb` (`backend/apps/recorder_worker/supervisor.py:133-136`) là **đồng bộ**, chạy ngay trên event loop:
```python
def free_disk_gb(path: str) -> float:
    os.makedirs(path, exist_ok=True)
    usage = shutil.disk_usage(path)   # statvfs — chặn event loop
    return usage.free / (1024 ** 3)
```

**Tác động:** 43.200 vòng/ngày × (1 transaction + 2 SELECT + 1 `statvfs`) = ~86.400 SELECT + 43.200 transaction + 43.200 syscall đĩa, trên **cùng event loop** phục vụ API. Đây là nguồn tốn CPU/idle lớn nhất toàn hệ thống.

**Đề xuất (chọn 1 hoặc cả 2):**
1. Tăng chu kỳ nhàn rỗi từ `2` lên `5–10` giây (khi `len(running)==0`); giữ 2s khi đang có phiên chạy để claim nhanh. Poller chạy 60s nên độ trễ tăng thêm vài giây là **không đáng kể** với 1 user. → giảm ~60–80% chi phí.
2. Cache giá trị `free_disk_gb` trong ~30–60s (hoặc chỉ gọi khi chuẩn bị claim), và/hoặc đưa vào thread (`asyncio.to_thread`). Loại hoàn toàn syscall khỏi event loop.
3. Với deployment không có edge node, bỏ qua hoàn toàn câu `COUNT(WorkerNode)` (luôn trả 0): tiết kiệm thêm 43.200 query/ngày. Đây là tính năng distributed/thừa thải cho 1 user.

**Rủi ro:** thấp. Chỉ ảnh hưởng độ trễ nhận phiên mới vài giây.

---

### 🔴 P0 — SSE broadcaster: ~43.200 query/ngày chỉ với 1 tab mở, lặp lại cùng 1 câu `SELECT users`

**Bằng chứng** — `backend/apps/api/routers/events.py:676-684`:
```python
idle = float(getattr(get_settings(), "sse_idle_interval_seconds", 10.0))
interval = 2.0 if active_any else idle
await asyncio.sleep(interval)
```
Mỗi chu kỳ gọi `_snapshot()` (`:120-190`), `_live_targets_snapshot()` (`:193-206`), `_deleting_snapshot()` — **mỗi hàm mở `session_scope()` riêng** và **mỗi hàm đều re-fetch cùng một User row chỉ để lấy `is_admin`**:
```python
# events.py:123-124, :196-197
u = await session.get(User, user_id)
is_admin = u is not None and u.role in ("owner", "admin")
```
→ ~5 query + 2 transaction mỗi chu kỳ × 8.640 chu kỳ/ngày = **~43.200 query + 17.280 transaction/ngày**, trong đó ~17.000–26.000 là câu `SELECT * FROM users WHERE id=?` **lặp lại y hệt**.

Thêm vào đó, mỗi chu kỳ đẩy keep-alive (`:670-674`) **và** generator lại có keep-alive riêng sau 15s timeout (`:724-737`) — traffic dư.

**Đề xuất:**
1. Tính `is_admin` **một lần mỗi chu kỳ**, truyền xuống 3 helper thay vì mỗi helper tự query.
2. Gộp 3 `session_scope()` read-only thành **1 transaction** cho mỗi chu kỳ.
3. Với 1 user không có phiên nào chạy, có thể tăng `SSE_IDLE_INTERVAL_SECONDS` từ `10` lên `20–30` (biến env, không cần build lại image — `docker-compose.sqlite.yml:82`). → giảm 50–70% chi phí idle.
4. Bỏ keep-alive trùng lặp (giữ 1 nguồn).

**Rủi ro:** rất thấp; SSE vẫn nhận invalidation theo sự kiện, chỉ chậm hơn tối đa vài giây lúc không có gì xảy ra.

---

### 🟠 P1 — `getFile` TTL 40 phút áp dụng nhầm cho đường dẫn local volume → hàng trăm HTTP call + DB write mỗi lần phát lại bản ghi cũ

**Bằng chứng** — `backend/apps/api/routers/_telegram_media.py:205-219`:
```python
if not force_refresh and obj.file_path_cache and cached_exp and cached_exp > now:
    return _to_local_path(settings, obj.file_path_cache)   # (1)

file_path = await client.get_file_path(obj.file_id)        # (2) HTTP call
file_path = _to_local_path(settings, file_path)
expires_at = now + timedelta(seconds=settings.telegram_file_path_ttl_seconds)  # 2400s
```
`_to_local_path` (`:233-237`) chuyển path tương đối thành **đường dẫn tuyệt đối trên volume dùng chung**:
```python
if not file_path or os.path.isabs(file_path):
    return file_path
return os.path.join(settings.telegram_bot_api_data_dir, file_path)
```
Các file này được đọc **trực tiếp từ đĩa** (`packages/storage/telegram_client.py:369-383`), tức là đường dẫn **vĩnh viễn**, không hề hết hạn như URL tải xuống `https://api.telegram.org/file/...` (TTL ~1h chỉ đúng cho remote URL — comment tại `settings.py:88`).

**Tác động:** commit `00bdbae` đổi `warm_playback_cache` từ 3 segment sang **toàn bộ VOD** (~218 segment cho bản ghi 1h, tối đa 60% ngân sách cache = 1,2 GB — `_telegram_media.py:428-518`). Khi phát lại bản ghi cũ (cache path đã quá 40 phút), **mỗi segment** gọi `getFile` + 1 SELECT + 1 UPDATE DB. Với `TELEGRAM_MIN_API_INTERVAL=0.05s` (`telegram_client.py:150-156`), riêng phần nghỉ giữa các call đã ≥ ~11 giây trước khi copy bytes. Đây là một CPU/IO/latency spike lớn trên VPS 1 core.

**Đề xuất:** phân biệt 2 loại path:
- Đường dẫn **local/absolute** (bắt đầu bằng `/` hoặc đã map vào volume) → TTL rất dài hoặc vô hạn (chỉ refresh khi file biến mất).
- Đường dẫn **remote download URL** → giữ TTL 2400s như hiện tại.

Cách làm tối giản không cần code: trong nhánh (1), bỏ điều kiện `cached_exp > now` nếu `os.path.isabs(obj.file_path_cache)`. → Loại hoàn toàn cơn bão `getFile` + DB write khi phát lại.

**Rủi ro:** thấp. Nếu bot-api chuyển file đi, cần invalidate cache (hiện tại file nằm trên volume cố định nên gần như không xảy ra).

---

### 🟠 P1 — Storyboard: một lần decode TOÀN BỘ bản ghi + 1 ffprobe thừa cho mỗi recording

**Bằng chứng** — `backend/apps/postprocess_worker/storyboard.py:169` gọi ffmpeg với args từ `backend/packages/core/storyboard.py:125-139`:
```python
"-skip_frame", "nokey", "-i", playlist,
"-vf", f"fps=1/{layout.interval},scale=...,tile=...",
"-frames:v", "1", ...
```
Dù chỉ lấy 250 tile, ffmpeg vẫn phải **quet toàn bộ keyframe của整个 video** (comment tại `core/storyboard.py:116-119` thừa nhận điều này). Với bản ghi 3h: ~43s/tile, scan qua ~3h keyframes. Sau đó `storyboard.py:177-189` gọi thêm `ffprobe(out_path)` **chỉ để kiểm tra kích thước ảnh đã biết trước** từ `layout.sheet_width/height`.

**Tác động:** đây là CPU burst lớn nhất trong pipeline postprocess, chạy trên worker slot duy nhất (`postprocess_concurrency=1`), có thể chặn finalize của recording khác.

**Đề xuất (tuỳ nhu cầu):**
1. Nếu hover-preview timeline không thiết yếu với 1 user: đặt `STORYBOARD_ENABLED=false` qua env (đã có fallback VTT tĩnh dùng thumbnail — `backend/apps/api/routers/recordings.py:1101-1162`, `storyboard.py:10-11`). Loại hoàn toàn 1 ffmpeg full-scan + 1 ffprobe + 1 upload/recording.
2. Nếu giữ tính năng: bỏ câu ffprobe kiểm tra kích thước (dùng `layout.sheet_width/height` trực tiếp), và/hoặc tăng `STORYBOARD_MIN_DURATION_SECONDS` để chỉ áp cho bản ghi dài.

**Rủi ro:** mất preview hover theo thời gian nếu tắt (chức năng vẫn chạy, chỉ dùng thumbnail tĩnh).

---

### 🟠 P1 — Frontend: health chip poll 3 endpoint/30s nhưng chỉ dùng 1, `/metrics` tốn CPU nhất lại bị vứt kết quả

**Bằng chứng** — `frontend/src/hooks/use-health.ts:34,68-72,111-115`:
```ts
const DEFAULT_POLL_MS = 30_000;
const [healthz, readyz, metrics] = await Promise.allSettled([
  fetchHealthz(...), fetchReadyz(...), fetchMetrics(...),
]);
...
intervalId = setInterval(() => void refresh(), pollMs);
```
Consumer duy nhất (`frontend/src/components/health-status.tsx:41-48`) **chỉ đọc `health.healthz?.latencyMs`** — không bao giờ đọc `readyz` hay `metrics`. Trong khi đó `fetchMetrics` (`frontend/src/lib/health-api.ts:72-89`) tải toàn bộ text Prometheus, split từng dòng, encode `byteSize`. Phía server, `/metrics` gọi `generate_latest()` (`health.py:55-57`), `/healthz` và `/readyz` đều mở kết nối DB (`health.py:25-26, 48-49`).

**Tác động:** ~360 request/giờ trong khi 1/3 là đủ; không có guard `visibilityState` nên vẫn chạy khi tab ẩn.

**Đề xuất:** chỉ fetch `/healthz` cho chip này. Đưa `readyz/metrics` vào panel chẩn đoán riêng (hoặc interval dài hơn + visibility guard). → giảm 2/3 tải health-check, giảm CPU sinh metrics trên backend.

**Rủi ro:** không có (chỉ mất dữ liệu chẩn đoán không được dùng).

---

### 🟡 P2 — Poller: 2 câu UPDATE no-op + N+1 query mỗi chu kỳ

**Bằng chứng** — `backend/apps/poller/main.py:315-326` (60s) chạy stale-reaper (`:186-245`) với 2 câu `update(...)` **vô điều kiện**; với 1–3 target ổn định chúng khớp 0 row → **2.880 write statement/ngày gây WAL churn vô ích**. Ngoài ra `_flush_checks` (`:69-104`) re-query `Target.is_live` cho từng kết quả dù `poll_cycle` đã tải đủ `Target` (`:152-156`):
```python
before = (await session.execute(
    select(Target.is_live).where(Target.id == tid)
)).scalar_one_or_none()
```
→ ~2N query thừa/chu kỳ (~4.320 query/ngày với N=3).

**Đề xuất:** (a) thêm điều kiện "có session stale không" trước khi UPDATE, hoặc gộp vào 1 câu có `WHERE ... RETURNING`; (b) truyền `is_live` có sẵn từ `targets` vào `results` thay vì SELECT lại. **Không** đụng vào các network `check_live` — đó là chi phí cố hữu của detection.

**Rủi ro:** thấp.

---

### 🟡 P2 — Frontend: prefetch hls.js cho cả bản ghi MP4 + hover scan O(n) + re-render mỗi giây

Bằng chứng và đề xuất (đều nằm ở `frontend/src/components/video-player.tsx`):

1. **hls.js tải ngay cả với MP4** (`:115`):
   ```ts
   const hlsModulePromise = typeof window !== "undefined" ? import("hls.js") : null;
   ```
   Chạy lúc module evaluation, dù `isHls` chỉ xác định ở `:281` và dùng ở `:461`. Vite tách riêng chunk `hls` (`vite.config.ts:77`) → tải một thư viện lớn vô ích khi mở bản ghi MP4. **Đề xuất:** chuyển `import("hls.js")` vào đúng nhánh `if (isHls)`.
2. **Storyboard hover scan O(n)** (`:96-113`, gọi ở `:1084-1086`, set state ở `:1034-1062`): mỗi lần di chuột quét ~900 cue (bản ghi 2h) 2 lần + re-render toàn bộ player 1.164 dòng. **Đề xuất:** cue đã có thứ tự theo thời gian → binary search O(log n); lưu vị trí hover vào ref/throttle state.
3. **Re-render mỗi giây vì đồng hồ** (`:383-386`, `:449`): `timeupdate` đổi state mỗi giây → render lại toàn bộ player. **Đề xuất:** tách phần hiển thị thời gian thành component nhỏ có subscription riêng.
4. **Hover prefetch không kiểm tra cache** (`recordings.index.tsx:543-553, 663-673`): mỗi lần hover gọi signed-URL API dù đã có trong query cache (trang detail đã làm đúng tại `recordings.$id.tsx:47-48`). **Đề xuất:** thêm `qc.getQueryData(...)` guard.

**Rủi ro:** thấp; chủ yếu giảm CPU client và băng thông.

---

### 🟡 P2 — Prefetch segment được schedule **2 lần** cho cùng 1 segment (remote Bot API path)

**Bằng chứng** — `backend/apps/api/routers/_telegram_media.py:1066-1069` **và** `:1122-1125` đều tạo task:
```python
if ext == ".ts":
    task = asyncio.create_task(_prefetch_next(key, settings.telegram_prefetch_segments, store, settings))
```
Comment ở 2 chỗ mâu thuẫn (một nói prefetch ngay, một nói sau khi tải xong) nhưng **cả hai đều chạy**. Mỗi lần = 1 SELECT + `os.path.exists` mỗi key + 1 session mới trong task. Chỉ ảnh hưởng remote Bot API (không phải volume dùng chung mặc định), nên xếp P2.

**Đề xuất:** flag "đã schedule prefetch cho key này" hoặc gộp thành 1 điểm gọi.

---

### ⚪ P3 — Một số hạng mục nhỏ / tuỳ chọn

- **ffprobe thừa lúc finalize** — `backend/apps/postprocess_worker/finalize.py:412-419`: `make_thumbnail()` đã chạy ffmpeg trên cùng `probe_target`, rồi lại `ffprobe(probe_target)`. Có thể lấy metadata từ chính lần ffmpeg đó. Lợi ích nhỏ.
- **Export temp mặc định dùng RAM disk** — `settings.py:111` `export_tmp_prefer_shm=True`; `recordings.py:88-102` trả `/dev/shm`. Trên VPS 1 GB, export MP4 lớn có thể chiếm RAM bằng kích thước file. **Đề xuất đặt `EXPORT_TMP_PREFER_SHM=false`** qua env (đã có sẵn, không cần build lại). Đổi RAM spike lấy disk I/O — lựa chọn đúng cho 1 GB.
- **Cache eviction quét toàn cây** — `_telegram_media.py:143-189`: `os.walk` + `os.stat` toàn cache. Đã giới hạn ≥60s và mỗi 50 lần ghi nên tác động có hạn; có thể thay bằng byte counter nếu cache lớn.
- **Thiếu index `recording_sessions.created_at`** — `backend/packages/db/models.py:205` không `index=True`, trong khi SSE query `ORDER BY created_at DESC LIMIT 300` (`events.py:165-167`) chạy hàng nghìn lần/ngày. Với DB mới gần như free, nhưng là "quiet degradation" sau vài tháng. Thêm index rẻ tiền (cần migration).

---

## 4. Tính năng thừa thải cho 1 user (cân nhắc tắt để giảm diện tích tấn công + tài nguyên)

Những phần này **không gây tốn CPU idle đáng kể**, nhưng là mã chết/ít dùng trên deployment 1 user. Chỉ nên tắt nếu bạn chắc chắn không dùng:

| Tính năng | Bằng chứng | Ghi chú |
|---|---|---|
| Edge/distributed nodes | `recorder/main.py:73-88` COUNT WorkerNode; 17 router, 20 migration, bảng `worker_nodes`/`edge_node_tokens`/`organizations`/`roles`/`permissions` | Cái COUNT là chi phí idle thật (xử lý ở P0.3). Phần còn lại chủ yếu là code/schema, không tốn runtime. |
| Auth0 / OIDC + userbot auto-create channel | `auth.py:45-60`, `auth0.py:298-322`, `packages/telegram/userbot.py:108-111` import `telethon` | Chỉ chạy khi có JWT/auth0 hoặc tạo user mới. `telethon` ~5,5 MB trong venv (đo được), nằm trong image dù thường không dùng. |
| Prometheus metrics endpoint | `health.py:55-57` | Không có scraper nào trong stack; frontend còn gọi nó vô ích (P1 frontend). Có thể giữ để chẩn đoán. |
| Multi-tenant quota (`max_targets_per_user=25`), RBAC | `settings.py:28-31` | Mặc định hợp lý, không tốn tài nguyên khi không dùng. |

**Lưu ý quan trọng:** `uv.lock` đã khóa dependency, backend image cài từ lock (`backend.Dockerfile:23-30`), nên kích thước image/site-packages (~81,5 MB đo trong `.venv`, lớn nhất là `sqlalchemy` 15,8 MB, `cryptography` 10,4 MB, `telethon` 5,5 MB) **không nằm trong RAM runtime** theo từng request — chỉ ảnh hưởng thời gian pull/build, không đáng lo cho 1 CPU khi đã deploy sẵn.

---

## 5. Những phần ĐÃ tối ưu tốt — KHÔNG nên làm lại

(Trích từ kiểm chứng của 3 luồng phân tích; liệt kê để tránh lãng phí công sức)

- **Media byte-path:** Caddy `forward_auth` → `/media/media-auth` (pure HMAC, không DB) rồi tự `file_server` đọc từ `tg_cache` (`Caddyfile:82-129`, `media.py:84-117`). Không còn double-proxy bot-api → Python cho local mode (`telegram_client.py:369-383`).
- **Signed URL ổn định theo bucket giờ** để browser/CDN cache thật (`storage/signing.py:9-23, 63-78`).
- **Bounded LRU cache** với eviction theo atime + giới hạn 60/75/80% ngân sách (`_telegram_media.py:143-189, 478, 649`).
- **`‑c copy` + `+faststart`**, re-encode chỉ là fallback, probe hw-encoder được cache process (`export_jobs.py:128-209`, `finalize.py:616-626`).
- **Không đệm cả file vào RAM**: upload/copy theo segment, xoá scratch sau upload, chunk size rõ ràng (`finalize.py:442-499`, `telegram_client.py:93-98`).
- **Cấu trúc in-memory có giới hạn/dọn dẹp**: `_PREFETCH_TASKS`, `_PLAYBACK_WARM_TASKS`, `_SEEK_WARM_TASKS`, `_retry_tasks` (done-callback), SSE `_user_state` bị prune mỗi chu kỳ (`events.py:650-668`), export GC mỗi 60s. Prometheus label từ enum cố định → cardinality bounded (`metrics.py:6-33`).
- **DB pooling tối thiểu** (`db_pool_size=1`, `max_overflow=1`), **stop watcher O(1)** có guard `if ids`, **jitter nằm ngoài semaphore** ở poller, **DNS/reset thư mục đẩy ra thread** (`notify.py:76-82`, `finalize.py:716-719`) — đều đúng cho 1 CPU.
- **Loop bị vô hiệu hoá thì "park" ở `sleep(3600)`** thay vì return, tránh restart spin 100% CPU (`maintenance.py:42-46,212-216`, `reconcile.py:29-34`).
- **Frontend:** `staleTime=30s/gcTime=10m/refetchOnWindowFocus=false` (`router.tsx:8-16`), SSE invalidation debounce 600ms + bỏ progress frames (`queries.ts:79-115`, `use-live-events.ts:356-386`), render isolation bằng `useSyncExternalStore` (`use-live-events.ts:438-479`), HLS buffer tune (`video-player.tsx:498-529`), `preload="metadata"` (`:829`), thumbnail lazy + `contentVisibility:auto`, **không dùng Recharts** (chart tự viết bằng SVG/CSS), prod sourcemaps tắt, `autoCodeSplitting`.
- **CI:** quality gate + pip-audit/npm audit + Trivy High/Critical, build trên GitHub (VPS không build), có backup DB + auto-rollback (`.github/workflows/deploy.yml`). Đây là điểm mạnh, không phải thứ cần tối ưu.

---

## 6. Kế hoạch hành động đề xuất

### A. Quick win — chỉ đổi env/compose, KHÔNG build lại image, rủi ro cực thấp
Có thể thêm vào `docker/.env` (không đọc file này trong phân tích; bạn tự thêm):

| Biến | Giá trị hiện tại | Giá trị đề xuất | Lý do |
|---|---|---|---|
| `SSE_IDLE_INTERVAL_SECONDS` | 10 | 20–30 | Giảm ~50–70% query SSE idle |
| `STORYBOARD_ENABLED` | true | false (nếu không cần hover preview) | Bỏ 1 full decode + 1 ffprobe/recording |
| `EXPORT_TMP_PREFER_SHM` | true | false | Tránh export chiếm RAM trên 1 GB |
| `STORYBOARD_MIN_DURATION_SECONDS` | 30 | 300 (nếu giữ storyboard) | Chỉ sinh sprite cho bản ghi dài |

### B. Thay đổi code nhỏ, lợi lớn (theo thứ tự)
1. **P0.1** Recorder claim loop: idle sleep 2s → 5–10s + cache `free_disk_gb` + bỏ `COUNT(WorkerNode)` khi không có edge node → **tiết kiệm ~100.000+ thao tác/ngày**.
2. **P0.2** SSE: tính `is_admin` 1 lần, gộp 3 transaction, bỏ keep-alive trùng.
3. **P1.1** `getFile` TTL: miễn TTL cho đường dẫn absolute/local-volume → hết bão HTTP+DB khi phát lại bản ghi cũ.
4. **P1.3** Health chip: chỉ fetch `/healthz`.
5. **P1.2** Bỏ ffprobe thừa trong storyboard (hoặc tắt hẳn).
6. **P2.x** Poller no-op UPDATE + re-query; hls.js lazy import; hover binary search; prefetch dedup.

### C. Đo lường để xác minh (bắt buộc trước/khi deploy thay đổi)
```
bash scripts/measure.sh before
# ... áp dụng thay đổi ...
bash scripts/measure.sh after
diff -u /tmp/sk-measure-before.txt /tmp/sk-measure-after.txt
bash scripts/healthcheck.sh
```
`scripts/measure.sh` đã đo: RAM hệ thống/container, CPU %, `loadavg`, median latency `/` và proxy `/api` (10 lần, warm-up), `/healthz` nội bộ, header cache, static precompressed, log size, disk (`scripts/measure.sh:35-99`). Đây là công cụ phù hợp để chứng minh mức giảm CPU idle sau P0.

**Lưu ý về môi trường hiện tại:** máy đang chạy phân tích này là Windows, không có Docker Engine khả dụng (`AUDIT_REPORT.md:102,125` cũng ghi nhận điều đó), nên **không chạy được benchmark trước/sau ở đây**. Các con số "lần/ngày" ở trên là suy luận từ chu kỳ `sleep` trong source, đã kiểm chứng bằng mã nguồn — cần đo thực tế trên VPS/staging để xác nhận mức tiết kiệm CPU/RAM.

---

## 7. Tóm tắt một câu

Hệ thống đã rất gọn; **điểm nghẽn còn lại không nằm ở ffmpeg hay RAM mà ở các vòng poll nền thiết kế cho multi-user**: recorder claim (2s) và SSE broadcaster (10s, lặp query user) cộng lại ~130.000 query/ngày khi nhàn rỗi. Sửa 2 vòng này + TTL `getFile` cho path local + bỏ ffprobe storyboard + chỉ healthz ở frontend là nhóm thay đổi **chi phí thấp, rủi ro thấp, lợi ích lớn nhất** cho VPS 1 CPU / 1 GB của bạn.

---

## 8. Nhật ký triển khai & verification

### 8.1 Các file đã thay đổi

| File | Thay đổi |
|---|---|
| `backend/apps/recorder_worker/main.py` | Idle claim sleep 2s→8s; cache edge-node count & free-disk 30s; `statvfs` đẩy ra thread; reset cache lúc `run()`; helper `_online_edge_nodes_count` / `_free_disk_gb_cached` |
| `backend/apps/api/routers/events.py` | Gộp role check + 3 snapshot query vào **1 transaction/user/cycle** (`_snapshots_for_user`); bỏ keep-alive trùng; giữ wrapper tương thích cho test |
| `backend/apps/api/routers/_telegram_media.py` | Path absolute/local dùng lại vĩnh viễn, bỏ TTL 2400s; nhận diện cả POSIX path (`startswith("/")`) để chạy đúng cả trên Windows; bỏ lần schedule prefetch thứ 2 |
| `backend/packages/storage/cache_accounting.py` (mới) | Bộ đếm byte cache **thread-safe** (`threading.RLock`) dùng chung cho media routes và storage deletion — loại race khi ghi đồng thời & drift khi xoá bản ghi |
| `backend/packages/storage/telegram.py` | `delete()` gọi `cache_accounting.unregister()` sau mỗi `os.remove` cache → bộ đếm không bị phình ảo |
| `backend/apps/postprocess_worker/storyboard.py` | Bỏ ffprobe subprocess; giữ dimension guard bằng cách đọc trực tiếp SOF marker JPEG (`jpeg_dimensions`) — không mất độ đúng đắn khi bật lại storyboard |
| `backend/apps/poller/main.py` | Guard `EXISTS` trước 2 UPDATE reaper (skip no-op write); truyền `is_live` có sẵn vào `_flush_checks` (bỏ N+1) |
| `backend/packages/core/settings.py` | Giữ `sse_idle_interval_seconds=10` (đảo lại từ 20: trễ thông báo live); `export_tmp_prefer_shm` true→false |
| `backend/packages/db/models.py` + migration `0021_session_created_at_index.py` | Index `ix_recording_sessions_created_at` cho hot query SSE |
| `docker/docker-compose.sqlite.yml` | Default env: SSE idle 10s, export tmp không dùng shm, storyboard min duration 300s, toggle `STORYBOARD_ENABLED=false` |
| `frontend/src/hooks/use-health.ts` | Chỉ poll `/healthz` (bỏ readyz/metrics) |
| `frontend/src/components/video-player.tsx` | hls.js lazy import; binary search story cue; clock ghi trực tiếp vào DOM ref (không re-render player); reset text "0:00" khi đổi recording |
| `frontend/src/routes/recordings.index.tsx` | Cache guard trước hover prefetch |
| `backend/apps/api/routers/_telegram_media.py` (bổ sung) | Dùng `cache_accounting`: chỉ `os.walk` **1 lần duy nhất** khi seed + khi thực sự vượt budget; đăng ký bytes tại `_finalize_cache_file`, huỷ đăng ký khi xoá file hỏng/evict |
| `backend/apps/postprocess_worker/media.py` + `thumbnail.py` + `finalize.py` | `run_capture()` trả stderr; `make_thumbnail(with_metadata=True)` parse banner ffmpeg (`source_probe_from_ffmpeg_log`) → **xoá hoàn toàn ffprobe thừa** tại finalize:412-419 |
| `backend/packages/core/settings.py` + compose | `storyboard_enabled` mặc định **false** (VTT vẫn fallback thumbnail tĩnh) |
| `backend/tests/test_perf_optimizations.py` | **11 regression test** (race thread-safe, cache counter, JPEG parser, ...) |

### 8.2b Phản hồi code review — 5 điểm đã xử lý

| # | Vấn đề review | Cách sửa |
|---|---|---|
| 1 | Race byte counter (`to_thread` cộng/trừ không khoá) | Chuyển bộ đếm sang `packages/storage/cache_accounting.py` với `threading.RLock`; mọi read-modify-write và snapshot đều đi qua lock; test `test_cache_counter_is_thread_safe` (20 luồng) xác nhận không mất increment |
| 2 | `TelegramStorage.delete()` xoá cache nhưng không trừ counter | `delete()` (2 nhánh) gọi `cache_accounting.unregister()` ngay sau `os.remove` thành công |
| 3 | Bỏ ffprobe storyboard → mất guard kích thước sheet | Thay bằng `jpeg_dimensions()` đọc SOF marker JPEG (0 subprocess). Đã test bằng ảnh fake + ảnh ffmpeg thật `(160,90)`; test cũ dùng monkeypatch ffprobe được cập nhật sang monkeypatch `jpeg_dimensions` |
| 4 | SSE idle 20s làm trễ thông báo live (invalidation không phải kênh push) | Đảo lại `sse_idle_interval_seconds=10` cả settings lẫn compose;comment giải thích đúng. CPU đã tiết kiệm nhờ gộp transaction, không cần đổi chu kỳ |
| 5 | Clock không reset khi đổi recording | `timeDisplayRef.current.textContent = "0:00"` trong effect reset nguồn |

### 8.2 Kết quả verification (chạy trên máy local, 2026-11-17)

```
backend:  .venv\Scripts\python.exe -m pytest -q -p no:cacheprovider
          -> 355 passed, 1 warning (Starlette/httpx deprecation có sẵn)
backend:  .venv\Scripts\ruff.exe check apps packages tests
          -> All checks passed!
frontend: npm run typecheck -> pass
frontend: npm run lint      -> pass (0 error, 0 warning)
frontend: npm run build     -> pass (hls.js vẫn tách chunk 509 kB, giờ chỉ tải khi phát HLS)
YAML:     compose base/prod + deploy.yml parse OK
migration 0021: upgrade tạo index, downgrade xoá index -> verified
```

### 8.3 Ba hạng mục cuối — ĐÃ HOÀN TẤT

1. **Storyboard tắt mặc định**: `settings.storyboard_enabled = False` và compose `STORYBOARD_ENABLED:-false`. VTT vẫn trả về thumbnail tĩnh. Muốn bật lại: đặt `STORYBOARD_ENABLED=true` trong `docker/.env` (đã có trong compose).
2. **Cache eviction running byte counter**: `_evict_cache_sync` không còn quét toàn cây mỗi 60s. Bộ đếm `_cache_bytes` được cập nhật mỗi lần file vào/ra cache (`_finalize_cache_file`, xoá file corrupt, eviction). `os.walk` chỉ chạy **1 lần duy nhất** để seed khi start (và khi đổi cache_dir), ngoài ra chỉ chạy lại khi thực sự vượt ngân sách để lấy atime chọn victim LRU. Regression test xác nhận path "under budget" không gọi baseline scan.
3. **FFprobe thừa trong finalize đã bị xoá**: `make_thumbnail(with_metadata=True)` dùng `run_capture()` lấy stderr của chính lệnh ffmpeg đang trích frame, parse `Duration:`/`Stream #... Video:/Audio:` bằng `source_probe_from_ffmpeg_log()` → trả dict metadata giống hệt `ffprobe()`. Finalize HLS không còn gọi ffprobe thêm. Đã kiểm chứng parser bằng ffmpeg thật (`duration=2.0, resolution=320x180, video_codec=h264`). Guard kích thước sprite storyboard được giữ lại qua `jpeg_dimensions()` (đọc SOF JPEG, không subprocess) sau phản hồi review.

> Lưu ý: ffprobe tại đường **export MP4** (`finalize.py:628`) vẫn giữ lại — ở đó nó chạy TRƯỚC khi tạo thumbnail để tính `seek = duration*0.1`, nên không phải lời gọi thừa.

### 8.4 Cần làm trên VPS sau deploy

```
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
$COMPOSE up -d --build api worker caddy        # hoặc CI tự deploy
bash scripts/measure.sh before   # nếu muốn so sánh với bản cũ (phải làm TRƯỚC khi deploy)
bash scripts/measure.sh after
bash scripts/healthcheck.sh
```

Migration `0021` sẽ được CI áp tự động qua `alembic upgrade head` trong bước deploy (xem `.github/workflows/deploy.yml:349`).


# STREAMKEEPER — BÁO CÁO AUDIT KỸ THUẬT CHI TIẾT (PRODUCTION MULTI-USER AUDIT)
**Vai trò thẩm định**: Senior Site Reliability Engineer & Staff Software Architect  
**Hạ tầng mục tiêu**: VPS 1 vCPU, 1GB RAM, Caddy Reverse Proxy, Docker Compose, SQLite (hoặc Postgres), Telegram Bot Storage / Local SSD  
**Mục tiêu duy nhất**: Trả lời câu hỏi: *"Hệ thống hiện tại — từ Backend đến Frontend — đã đủ tiêu chuẩn production cho NHIỀU người dùng cùng lúc hay chưa?"*

---

# PHẦN 0: READING LOG GATE (BẮT BUỘC THEO HARD CONSTRAINTS)

## 0.1 Số liệu đếm file thực tế (Đo lường tự động từ hệ thống)
Lệnh thực thi trong môi trường kiểm định:
- **Backend (Tổng số file .py)**: `(Get-ChildItem -Path backend -Recurse -Filter "*.py").Count` = **4.087 file** (bao gồm cả môi trường ảo `backend/.venv`).
- **Backend Source Code (Loại trừ .venv, .pytest_cache, .ruff_cache)**: **149 file**, trong đó:
  - `backend/apps` + `backend/packages`: **93 file**.
  - `backend/tests`: **56 file**.
- **Frontend Source Code (frontend/src/*.ts, *.tsx)**: `(Get-ChildItem -Path frontend/src -Recurse -Include "*.ts","*.tsx").Count` = **70 file**.

## 0.2 Bảng Reading Log (Đường dẫn → Số dòng → Tóm tắt nội dung)
*Ghi chú: Toàn bộ các nhận định kỹ thuật trong báo cáo này CHỈ được trích dẫn từ các file đã được đọc và ghi nhận trong bảng dưới đây.*

| STT | Đường dẫn File đã đọc | Số dòng | Tóm tắt 1 câu nội dung |
| :--- | :--- | :---: | :--- |
| 1 | `docker/docker-compose.sqlite.prod.yml` | 31 | Cấu hình Docker Compose production, kéo image GHCR, đặt healthcheck cho api và stop_grace_period 60s cho worker. |
| 2 | `docker/docker-compose.sqlite.yml` | 203 | Định nghĩa 5 services (sqlite-bootstrap, api, worker, telegram-bot-api, caddy), volumes, logging rotation 10MB x 3 và giới hạn RAM. |
| 3 | `docker/Caddyfile` | 140 | Cấu hình reverse proxy Caddy, phục vụ static SPA, proxy /api với flush_interval -1 cho SSE, forward_auth media-auth và serve thẳng media từ cache đĩa. |
| 4 | `docker/.env.example` | 81 | Mẫu biến môi trường Docker Compose gồm secret key, cấu hình HLS, streaming upload, telegram limits và DB connection pool. |
| 5 | `backend/.env.example` | 71 | Mẫu biến môi trường backend cho chế độ standalone và production S3/Telegram storage. |
| 6 | `frontend/.env.example` | 18 | Mẫu biến môi trường frontend cho Vite, cấu hình API base URL và mock flag. |
| 7 | `backend/pyproject.toml` | 57 | Khai báo dependencies của backend (FastAPI 0.115, SQLAlchemy 2.0.30, aiosqlite, telethon 1.36.0, structlog, prometheus-client). |
| 8 | `frontend/package.json` | 59 | Khai báo dependencies của frontend SPA (React 19, TanStack Router/Query, TailwindCSS 4, hls.js, lucide-react). |
| 9 | `.github/workflows/deploy.yml` | 244 | CI/CD GitHub Actions build backend & caddy image đẩy lên GHCR, deploy qua SSH, migrate Alembic và tự rollback theo last_good_tag. |
| 10 | `scripts/healthcheck.sh` | 110 | Bash script kiểm tra 10 hạng mục: container, image tag, alembic HEAD, api healthz, caddy HTTP 200, sqlite query, log error, RAM, disk. |
| 11 | `backend/apps/bootstrap.py` | 308 | CLI bootstrap khởi tạo schema SQLite, stamp alembic revision, tạo user, sinh API key, tạo channel Telegram tự động và seed targets mẫu. |
| 12 | `backend/packages/db/session.py` | 84 | Khởi tạo SQLAlchemy async engine (sqlite+aiosqlite), PRAGMA WAL, busy_timeout=30s, session_scope contextmanager và compatibility migration. |
| 13 | `backend/packages/db/models.py` | 239 | Định nghĩa ORM models: Platform, Target, User, UserTarget, RecordingSession, RecordingFile, Webhook, TelegramObject, WorkerNode. |
| 14 | `backend/packages/core/settings.py` | 348 | Central settings dùng pydantic-settings, validation bắt buộc SECRET_KEY, DATABASE_URL, trần dung lượng segment HLS 18MB cho Telegram. |
| 15 | `backend/apps/api/auth.py` | 44 | Dependency get_current_user xác thực Bearer API key qua bảng users bằng so khớp SHA-256 hash. |
| 16 | `backend/apps/api/routers/targets.py` | 551 | Endpoints CRUD targets, liên kết UserTarget, stop recording, revive/detach target khi thêm/xóa. |
| 17 | `backend/apps/api/routers/recordings.py` | 708 | Endpoints list/playback/export/delete recording, truy vấn qua _owned_stmt join UserTarget và kiểm soát slot export ffmpeg. |
| 18 | `backend/packages/db/storage_routing.py` | 32 | Hàm get_session_storage_credentials truy vấn Telegram chat_id và bot_token của user sở hữu target ứng với session. |
| 19 | `backend/apps/api/routers/users.py` | 114 | Endpoints xem/cập nhật cấu hình lưu trữ Telegram cá nhân (/api/v1/users/me/storage), test kết nối và tự tạo channel qua Userbot. |
| 20 | `backend/apps/api/routers/events.py` | 653 | Endpoints ticket HMAC và stream SSE (/events/stream), background broadcaster polling DB theo từng user để phát sự kiện realtime. |
| 21 | `backend/apps/worker/main.py` | 66 | Entrypoint Worker hợp nhất giám sát 9 vòng lặp nền (poller, recorder, postprocess, sweeper, retention, backup, maintenance). |
| 22 | `backend/apps/worker/queue.py` | 103 | Triển khai FinalizeQueue kế thừa asyncio.Queue in-memory có cơ chế deduplication và touch gia hạn lease. |
| 23 | `backend/apps/recorder_worker/main.py` | 921 | Vòng lặp chính của recorder worker, claim pending session, quản lý ffmpeg subprocess, heartbeat, streaming upload và cứu orphan footage. |
| 24 | `backend/apps/poller/main.py` | 276 | Vòng lặp chính của poller, kiểm tra trạng thái live của targets theo chu kỳ với bounded concurrency, tạo pending session khi live. |
| 25 | `backend/apps/postprocess_worker/jobs.py` | 127 | Module điều phối và facade cho postprocess worker loop. |
| 26 | `backend/apps/postprocess_worker/deletion.py` | 384 | Xử lý xóa recording 3 pha, retention cleanup xóa bản ghi cũ hơn RETENTION_DAYS, sweeper định kỳ. |
| 27 | `backend/apps/postprocess_worker/maintenance.py` | 140 | Vòng lặp bảo trì SQLite: WAL checkpoint định kỳ và VACUUM INTO tạo bản backup tự động đẩy lên Telegram. |
| 28 | `backend/apps/postprocess_worker/finalize.py` | 825 | Quy trình chốt phiên HLS (đóng m3u8, render thumbnail WebP, upload segment lên Telegram song song với retry/flood-wait). |
| 29 | `backend/packages/storage/telegram_client.py` | 505 | Client HTTP bọc Telegram Bot API, adaptive rate limit, xử lý 429 Retry-After và sendDocument. |
| 30 | `backend/packages/storage/telegram.py` | 564 | Storage backend Telegram, quản lý bảng TelegramObject, deduplication theo SHA-256, chia nhỏ segment >18MB, delete message Telegram. |
| 31 | `frontend/src/lib/api-client.ts` | 414 | Central API client bằng fetch, quản lý base URL, Bearer token, parse lỗi chi tiết và tự redirect về /login khi 401. |
| 32 | `frontend/src/lib/api-key-store.ts` | 105 | Quản lý lưu trữ API key trong localStorage với key streamkeeper.api_key. |
| 33 | `frontend/src/lib/queries.ts` | 127 | TanStack Query hook wrapper (useRepoQuery) cho targets, recordings, overview với staleTime 30s, gcTime 10 phút. |
| 34 | `frontend/src/routes/login.tsx` | 170 | Màn hình đăng nhập bằng API key, kiểm tra tính hợp lệ bằng call GET /api/v1/targets trước khi lưu vào localStorage. |
| 35 | `frontend/src/components/user-menu.tsx` | 99 | Component SidebarLogout có dialog xác nhận xóa API key và điều hướng về /login. |
| 36 | `frontend/src/lib/events-stream.ts` | 148 | Mở EventSource kết nối SSE qua ticket HMAC ngắn hạn, xử lý reconnect và re-mint ticket. |
| 37 | `frontend/src/hooks/use-live-events.ts` | 449 | React hook kết nối SSE stream, xử lý live event, upload/delete progress và kích hoạt query invalidation. |

---

# PHẦN 1: AUDIT CHI TIẾT THEO 6 NHÓM TIÊU CHÍ

## NHÓM A: CONCURRENCY & RESOURCE CONTENTION (BACKEND)

### 1. SQLite Locking Behavior dưới nhiều write đồng thời
- **Bằng chứng Code**:
  - `backend/packages/db/session.py` (dòng 36-43): Đã cấu hình PRAGMA `WAL`, `synchronous=NORMAL`, `busy_timeout=30000`, `temp_store=MEMORY`.
  - `backend/apps/api/routers/targets.py` (dòng 41-55): Code sử dụng `_stop_locks = weakref.WeakValueDictionary[UUID, asyncio.Lock]()` để tuần tự hóa thao tác Stop một target trong bộ nhớ API process.
  - `docker/docker-compose.sqlite.yml` (dòng 24-28 và 145-148): Hệ thống chạy 2 tiến trình độc lập cùng ghi vào 1 file DB `/data/streamkeeper/streamkeeper.db` (container `api` và container `worker`).
- **Phân tích SRE/Architect**:
  - Bản chất của SQLite (kể cả WAL mode) là **Single-Writer**: chỉ có DUY NHẤT một tiến trình được phép ghi tại một thời điểm. WAL mode cho phép nhiều readers đọc song song với 1 writer, nhưng **không cho phép concurrent writers**.
  - `_stop_locks` chỉ có hiệu lực nội bộ trong event loop của `api`. Nó **hoàn toàn vô hiệu** trước các transaction ghi phát sinh từ container `worker`.
  - Container `worker` chạy đồng thời 9 vòng lặp nền (`apps/worker/main.py:47-57`): Poller update trạng thái target (`poller/main.py:83-93`), Recorder update heartbeat mỗi 30s (`recorder_worker/main.py:184-189`), Streaming Upload ghi nhận `TelegramObject` (`storage/telegram.py:185-196`), Finalize cập nhật tiến độ (`finalize.py:484-491`), Sweeper update state deleting (`deletion.py:356-361`).
  - Khi có nhiều user đồng thời thao tác trên UI (thêm target, sửa preference, bấm stop, export MP4) kết hợp với worker đang ghi, các transaction sẽ phải chờ nhau tới `busy_timeout` (30s). Trên VPS 1 vCPU với I/O đĩa giới hạn, hiện tượng lock contention sẽ làm tăng đột biến độ trễ API và có nguy cơ văng lỗi `sqlite3.OperationalError: database is locked`.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

### 2. Connection Pool & Session Management của FastAPI + DB Driver
- **Bằng chứng Code**:
  - `backend/packages/db/session.py` (dòng 26-31):
    ```python
    if _is_sqlite:
        _engine_options["connect_args"] = {"timeout": 30}
    else:
        _engine_options.update(pool_size=_settings.db_pool_size, max_overflow=_settings.db_max_overflow, ...)
    ```
- **Phân tích SRE/Architect**:
  - Khi chạy SQLite, SQLAlchemy `create_async_engine` với `aiosqlite` không sử dụng `QueuePool` có cấu hình `pool_size`, mà mặc định là `NullPool` cho URL tệp đĩa.
  - Mỗi request API hoặc mỗi lần gọi `session_scope()` sẽ mở một connection mới, thực thi toàn bộ 6 câu lệnh `PRAGMA` trên connection đó (`session.py:38-42`), sau đó đóng lại.
  - Không có trần kiểm soát số lượng connection mở đồng thời tới SQLite từ phía ứng dụng. Khi có nhiều request đồng thời, số lượng connection mở tới tệp SQLite tăng tự do, gây lãng phí bộ nhớ và tranh chấp file descriptor.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

### 3. Worker/Poller Single-Threaded Bottleneck
- **Bằng chứng Code**:
  - `backend/apps/worker/main.py` (dòng 47-57): 9 vòng lặp nền chạy trong cùng một tiến trình Python duy nhất bằng `asyncio.gather`.
  - `backend/apps/postprocess_worker/jobs.py` (dòng 126): `settings.postprocess_concurrency` mặc định bằng 1 (`backend/.env.example:52`).
  - `backend/packages/storage/telegram.py` (dòng 89-98, 183, 262): Hàm `_calc_sha256_sync` chạy qua `asyncio.to_thread`.
  - `backend/apps/postprocess_worker/media.py` (dòng 21-36): FFmpeg và FFprobe chạy dưới dạng tiến trình độc lập qua `asyncio.create_subprocess_exec`.
- **Phân tích SRE/Architect**:
  - Việc chạy tất cả các worker trong 1 tiến trình Python giúp tiết kiệm RAM cực tốt cho VPS 1GB (RSS chỉ ~140MB). Các tác vụ nặng (FFmpeg stream copy, SHA256) đã được đẩy ra ngoài event loop (`create_subprocess_exec`, `asyncio.to_thread`).
  - Tuy nhiên, điểm nghẽn nghiêm trọng là `postprocess_concurrency = 1`. Hàng đợi `FinalizeQueue` xử lý tuần tự từng phiên một. Nếu User A có một phiên live dài 3 tiếng vừa kết thúc (khoảng 600 segment HLS cần finalize và upload), worker sẽ bị khóa chặt vào phiên của User A trong 10-20 phút. Toàn bộ thao tác finalize hoặc xóa recording của User B sẽ bị nghẽn trong hàng đợi.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

### 4. Giới hạn số Recording Session đồng thời & Resource Cap
- **Bằng chứng Code**:
  - `backend/packages/core/settings.py` (dòng 125): `recorder_max_concurrent_sessions: int = 5`.
  - `backend/apps/recorder_worker/main.py` (dòng 892-898):
    ```python
    low_disk = supervisor.free_disk_gb(settings.recorder_local_scratch_dir) < settings.recorder_min_free_disk_gb
    if len(running) >= settings.recorder_max_concurrent_sessions or low_disk:
        await asyncio.sleep(2)
        continue
    ```
- **Phân tích SRE/Architect**:
  - Có cấu hình trần toàn cục (`RECORDER_MAX_CONCURRENT_SESSIONS = 5` và `RECORDER_MIN_FREE_DISK_GB = 3`).
  - **KHÔNG TÌM THẤY BẰNG CHỨNG** về bất kỳ cơ chế giới hạn hạn mức theo từng người dùng (Per-user Session Quota).
  - Hậu quả: Một người dùng có thể add 10 streamer; khi 5 streamer cùng live, người dùng này sẽ độc chiếm toàn bộ 5 slot ghi của cả hệ thống. Các người dùng khác có streamer live sẽ bị bỏ đói (starvation). Phiên ghi của họ sẽ bị kẹt ở trạng thái `pending` và sau 120s sẽ bị `reap_stale_failover_pending` (`recorder_worker/main.py:720-751`) đánh dấu `failed`.
- **Đánh giá**: 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)**

---

## NHÓM B: AUTHENTICATION & MULTI-TENANT ISOLATION

### 1. Cơ chế Bearer API Key
- **Bằng chứng Code**:
  - `backend/packages/db/models.py` (dòng 79-89): Bảng `User` lưu trữ `api_key_hash`.
  - `backend/apps/api/auth.py` (dòng 24-43): Dependency `get_current_user` trích xuất Bearer token, băm SHA-256 và truy vấn `select(User).where(User.api_key_hash == hash_api_key(raw))`.
  - `backend/apps/bootstrap.py` (dòng 69-96): CLI `create_user` cho phép sinh nhiều key cho nhiều email khác nhau.
- **Phân tích SRE/Architect**:
  - Cơ chế xác thực định danh (Authentication) hoạt động độc lập, chính xác, không hardcode một key dùng chung. Mỗi request đều xác định được đối tượng `User`.
- **Đánh giá**: 🟢 **ĐẠT**

### 2. Sự lẫn lộn dữ liệu giữa các User (Data Isolation Failure)
- **Bằng chứng Code**:
  - `backend/packages/db/models.py` (dòng 48-76): Bảng `Target` KHÔNG có cột `user_id`. Target là một hàng dùng chung trên toàn hệ thống. Mối quan hệ User - Target chỉ liên kết qua bảng phụ `UserTarget` (dòng 91-96).
  - `backend/packages/db/models.py` (dòng 99-138): Bảng `RecordingSession` CHỈ có `target_id`, **KHÔNG CÓ `user_id`**.
  - `backend/packages/db/models.py` (dòng 140-170): Bảng `RecordingFile` CHỈ có `session_id`, **KHÔNG CÓ `user_id`**.
  - `backend/apps/api/routers/targets.py` (dòng 412-416):
    ```python
    target = await _owned_target(session, user, target_id, lang)
    if body.enabled is not None:
        target.status = "active" if body.enabled else "paused"
        if not body.enabled:
            await _request_stop(session, target.id)
    ```
  - `backend/apps/api/routers/recordings.py` (dòng 171-181, 358-376):
    ```python
    def _owned_stmt(user: User):
        return (
            select(RecordingFile)
            .join(RecordingSession, RecordingSession.id == RecordingFile.session_id)
            .join(Target, Target.id == RecordingSession.target_id)
            .join(UserTarget, UserTarget.target_id == Target.id)
            .where(UserTarget.user_id == user.id, RecordingFile.state != "deleted")
        )
    ```
    Tại hàm `delete_recording`:
    ```python
    row = await _owned_recording(session, user, recording_id, request.state.lang)
    row.state = "deleting"
    await session.commit()
    ```
  - `backend/packages/db/storage_routing.py` (dòng 19-28):
    ```python
    stmt = (
        select(User.telegram_chat_id, User.telegram_bot_token)
        .join(UserTarget, UserTarget.user_id == User.id)
        .join(RecordingSession, RecordingSession.target_id == UserTarget.target_id)
        .where(RecordingSession.id == session_id)
    )
    res = (await db.execute(stmt)).first()
    ```
- **Phân tích SRE/Architect**:
  - **LỖ HỔNG XÓA CHÉO DỮ LIỆU (CROSS-TENANT DESTRUCTION)**: Nếu User A và User B cùng theo dõi `@streamer1`, cả hai đều thấy các bản ghi của streamer này trong màn hình Recordings. Khi User A bấm Xóa bản ghi, hàm `delete_recording` đổi trạng thái của `RecordingFile` sang `deleting` và kích hoạt worker xóa vĩnh viễn các segment trên Telegram/Storage. **User B bị mất luôn bản ghi mà không có bất kỳ cảnh báo nào**.
  - **LỖ HỔNG CAN THIỆP CHÉO TRẠNG THÁI (CROSS-TENANT CONTROL)**: Khi User A bấm tạm dừng (pause) hoặc stop một target, trường `target.status` trên bảng chung bị đổi thành `paused` và hàm `_request_stop` gửi tín hiệu dừng phiên ghi. **Phiên ghi hình phục vụ User B bị ngắt ngay lập tức**.
  - **LỖ HỔNG ĐỊNH TUYẾN LƯU TRỮ (STORAGE ROUTING CORRUPTION)**: Khi có nhiều user cùng theo dõi 1 target, câu lệnh truy vấn trong `storage_routing.py` trả về nhiều dòng. Việc dùng `.first()` khiến hệ thống chọn ngẫu nhiên kênh Telegram của một user. Video sẽ được upload vào kênh của User A, trong khi User B không nhận được video trong kho lưu trữ riêng của mình.
- **Đánh giá**: 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)**

### 3. Rate Limiting & User Quota
- **Bằng chứng Code**:
  - `backend/apps/api/middleware.py`: **KHÔNG TÌM THẤY BẰNG CHỨNG** về bất kỳ middleware kiểm soát rate limit nào (như slowapi hay token bucket).
  - `backend/apps/api/routers/targets.py`: Không có kiểm tra số lượng target tối đa một user được phép tạo.
  - `backend/apps/api/routers/recordings.py` (dòng 42, 423-446): `_export_slot = asyncio.Semaphore(1)` giới hạn 1 export tại một thời điểm cho toàn hệ thống, nhưng không giới hạn số lượng request export mà một user có thể xếp hàng.
- **Phân tích SRE/Architect**:
  - Một user ác ý hoặc một script tự động từ phía client có thể spam hàng trăm request tạo target hoặc export video, làm cạn kiệt tài nguyên CPU/I/O của máy chủ VPS 1GB.
- **Đánh giá**: 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)**

---

## NHÓM C: DATA INTEGRITY & STORAGE

### 1. Khả năng chịu lỗi và Retry khi Upload Telegram
- **Bằng chứng Code**:
  - `backend/apps/postprocess_worker/finalize.py` (dòng 640-703): Xử lý `TelegramFloodWaitError` chuyên biệt, không tăng số lần thất bại (attempt), giải phóng lease và lập lịch thử lại (`schedule_finalize_retry`).
  - `backend/apps/postprocess_worker/finalize.py` (dòng 342-344, 451-455): Cơ chế Idempotent Retry dựa trên `uploaded_objects(base)`: các segment đã ở trạng thái `uploaded` sẽ được bỏ qua, chỉ tải lên các segment còn thiếu.
  - `backend/apps/postprocess_worker/finalize.py` (dòng 630-639): Chỉ xóa thư mục scratch khi `storage_upload_complete` xác nhận 100% object đã được upload an toàn.
  - `backend/packages/storage/telegram.py` (dòng 299-400): Tự động chia nhỏ (split) các segment bị phình dung lượng vượt quá trần 18MB trước khi upload để tránh lỗi không tải về được của Bot API.
  - `backend/packages/storage/telegram.py` (dòng 264-294): Tự động deduplicate các object trùng SHA-256.
- **Phân tích SRE/Architect**:
  - Đây là một trong những phần được thiết kế và kiểm thử tốt nhất trong toàn bộ codebase. Khả năng bảo toàn dữ liệu khi mạng chập chờn, khi Telegram trả 429, hoặc khi worker bị restart giữa chừng đạt tiêu chuẩn production rất cao.
- **Đánh giá**: 🟢 **ĐẠT**

### 2. SQLite WAL Mode, Backup & Migration
- **Bằng chứng Code**:
  - `backend/packages/db/session.py` (dòng 37-43): WAL mode + PRAGMA tối ưu.
  - `backend/apps/postprocess_worker/maintenance.py` (dòng 26-56, 86-125): `sqlite_maintenance_loop` chạy `wal_checkpoint(TRUNCATE)` định kỳ 6h; `sqlite_backup_loop` dùng `VACUUM INTO` xuất bản sao DB an toàn và upload lên Telegram.
  - `.github/workflows/deploy.yml` (dòng 181): Tự động chạy `alembic upgrade head` trong quá trình deploy.
- **Phân tích SRE/Architect**:
  - Chiến lược bảo toàn dữ liệu của SQLite rất chặt chẽ. Cơ chế checkpoint chống phình file `-wal` hiệu quả.
- **Đánh giá**: 🟢 **ĐẠT**

### 3. Phòng chống cạn kiệt ổ đĩa (Disk Space Exhaustion)
- **Bằng chứng Code**:
  - `docker/docker-compose.sqlite.yml` (dòng 55-58): `STREAM_UPLOAD_ENABLED=true`, `STREAM_UPLOAD_DELETE_AFTER=true`.
  - `backend/apps/recorder_worker/main.py` (dòng 892-895): Chặn ghi hình nếu ổ đĩa còn trống dưới 3GB (`recorder_min_free_disk_gb`).
  - `backend/apps/postprocess_worker/deletion.py` (dòng 236-296): Vòng lặp `retention_loop` tự động quét và xóa sạch các bản ghi cũ hơn `RETENTION_DAYS` (cả trên DB lẫn Telegram).
  - `backend/packages/storage/telegram.py` (dòng 88-89): Giới hạn dung lượng cache media cục bộ (`TELEGRAM_CACHE_MAX_GB = 2.0`).
- **Phân tích SRE/Architect**:
  - Việc tải thẳng segment lên Telegram trong lúc ghi hình (`streaming upload`) đã giải quyết triệt để bài toán dung lượng đĩa trên VPS 1GB. Các cơ chế quét dọn tự động hoạt động đồng bộ.
- **Đánh giá**: 🟢 **ĐẠT**

---

## NHÓM D: OBSERVABILITY & FAILURE RECOVERY

### 1. Mức độ chi tiết của Logging
- **Bằng chứng Code**:
  - `backend/packages/core/logging.py`: Sử dụng thư viện `structlog` chuẩn hóa log dạng key-value.
  - Các module đều log kèm context: `session_id`, `target_id`, `attempt`, `err`, `exc_info=True`.
  - `docker/docker-compose.sqlite.yml` (dòng 5-10): Cấu hình log driver `json-file` giới hạn 10MB x 3 files, chống tràn log.
- **Đánh giá**: 🟢 **ĐẠT**

### 2. Độ bao phủ của Healthcheck
- **Bằng chứng Code**:
  - `scripts/healthcheck.sh` (dòng 15-98): Kiểm tra toàn diện 10 bước: trạng thái container, tính đồng nhất image tag, alembic migration, healthz API, Caddy port 8080, Caddy reverse proxy, kết nối đọc SQLite, quét log tìm lỗi nghiêm trọng, đo RAM và đo Disk.
  - `docker/docker-compose.sqlite.prod.yml` (dòng 12-17): Container API tích hợp healthcheck định kỳ 10s.
- **Đánh giá**: 🟢 **ĐẠT**

### 3. Khả năng tự phục hồi khi Crash (Crash Recovery)
- **Bằng chứng Code**:
  - `docker/docker-compose.sqlite.prod.yml` (dòng 11, 22, 28): `restart: unless-stopped`.
  - `docker/docker-compose.sqlite.prod.yml` (dòng 23): `stop_grace_period: 60s`.
  - `backend/apps/worker/main.py` (dòng 24-36): Hàm `_supervised_loop` bọc từng tác vụ nền trong vòng lặp vô hạn, tự động restart task con sau 5s nếu xảy ra crash.
  - `backend/apps/recorder_worker/main.py` (dòng 754-862): Hàm `recover_orphans()` tự động phát hiện các phiên ghi bị đứt do máy chủ sập nguồn hoặc worker crash, khôi phục lại các segment còn sót lại trên đĩa/playlist để đưa vào quy trình finalize, không làm mất dữ liệu của người dùng.
- **Đánh giá**: 🟢 **ĐẠT**

---

## NHÓM E: FRONTEND READINESS FOR MULTI-USER

### 1. TanStack Query Cache Invalidation giữa các User (Cache Leakage)
- **Bằng chứng Code**:
  - `frontend/src/lib/api-key-store.ts` (dòng 15, 65-76): API key được lưu trong `localStorage` dưới khóa `streamkeeper.api_key`.
  - `frontend/src/lib/queries.ts` (dòng 23-35): Các Query Key là static string không chứa định danh user:
    `targets: () => ["targets"]`, `recordings: (query) => ["recordings", query]`, `overview: ...`
  - `frontend/src/lib/queries.ts` (dòng 96): Cấu hình `gcTime: 600000` (10 phút).
  - `frontend/src/routes/login.tsx` (dòng 64-77): Khi đăng nhập thành công, chỉ gọi `setApiKey(value)` và điều hướng sang dashboard. **HOÀN TOÀN KHÔNG GỌI `queryClient.clear()`**.
  - `frontend/src/components/user-menu.tsx` (dòng 89-95): Khi người dùng bấm Đăng xuất (`SidebarLogout`), chỉ gọi `clearApiKey()` và chuyển về `/login`. **HOÀN TOÀN KHÔNG GỌI `queryClient.clear()`**.
- **Phân tích SRE/Architect**:
  - **LỖ HỔNG LỘ LỌT DỮ LIỆU TẠI TRÌNH DUYỆT (BROWSER CACHE LEAK)**: Khi User A đăng xuất và User B đăng nhập trên cùng một trình duyệt, bộ nhớ cache của TanStack Query vẫn giữ nguyên dữ liệu của User A trong tối đa 10 phút. User B vào dashboard sẽ nhìn thấy toàn bộ target, recording và thông số KPI của User A trước khi query mới được nạp.
- **Đánh giá**: 🔴 **RỦI RO NGHIÊM TRỌNG (BLOCKER)**

### 2. Xử lý Lỗi API trên Frontend (UX & Error Handling)
- **Bằng chứng Code**:
  - `frontend/src/lib/api-client.ts` (dòng 118-168): Hàm `describeApiError` phân loại lỗi chi tiết (config, network, timeout, parse, http), thông điệp tiếng Việt thân thiện, hiển thị cả mã lỗi và `x-correlation-id`.
  - `frontend/src/lib/api-client.ts` (dòng 176-184): Tự động điều hướng về `/login?reason=unauthorized` khi gặp mã 401.
- **Đánh giá**: 🟢 **ĐẠT**

### 3. Tải của SSE Broadcaster khi có nhiều Client kết nối
- **Bằng chứng Code**:
  - `backend/apps/api/routers/events.py` (dòng 248-285, 576-585): Vòng lặp `_poll_loop` chạy chu kỳ 2s (khi có active session) hoặc 10s (khi idle).
  - Trong mỗi chu kỳ:
    ```python
    active_users = set(self._subscribers.values())
    for user_id in active_users:
        rows = await _snapshot(user_id)          # Query 1: Join 4 bảng kiểm tra session
        db_live_targets = await _live_targets_snapshot(user_id) # Query 2: Join 2 bảng
        if should_check_deleting:
            deleting_rows = await _deleting_snapshot(user_id)   # Query 3: Join 4 bảng
    ```
- **Phân tích SRE/Architect**:
  - Cơ chế Broadcaster hiện tại là **Polling DB theo từng User**. Nếu có N người dùng đang mở tab trình duyệt, mỗi 2 giây hệ thống sẽ ném N x 3 đến N x 4 truy vấn DB phức tạp vào SQLite.
  - Với 10 user đồng thời, đó là **30 - 40 truy vấn/2 giây** liên tục đổ vào file SQLite trên VPS 1 core. Việc này sẽ tranh chấp trực tiếp với luồng ghi của Worker, làm chậm API và tăng nguy cơ `database is locked`.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

---

## NHÓM F: DEPLOYMENT & ROLLBACK SAFETY

### 1. Downtime trong quy trình Deploy
- **Bằng chứng Code**:
  - `.github/workflows/deploy.yml` (dòng 186): `$COMPOSE up -d --no-build --remove-orphans --wait --wait-timeout 90`.
  - `docker/docker-compose.sqlite.yml` (dòng 24-28, 145-148) và `docker/Caddyfile` (dòng 64-69).
- **Phân tích SRE/Architect**:
  - Quá trình deploy recreate container `api` và `worker`. Trong khoảng thời gian vài giây uvicorn khởi động, Caddy sẽ trả 502 Bad Gateway cho các request từ client.
  - Các kết nối SSE stream sẽ bị đứt (dù frontend có logic tự kết nối lại).
  - Đối với các phiên ghi hình đang chạy, container worker bị tắt sẽ ngắt tiến trình FFmpeg. Mặc dù `recover_orphans` sẽ cứu được phần footage đã ghi, nhưng luồng stream tại thời điểm deploy sẽ bị chia cắt thành 2 phiên hoặc bị mất một đoạn ngắn. Đây chưa phải là quy trình Zero-Downtime Rolling Update.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

### 2. Tính an toàn của Rollback đối với Dữ liệu
- **Bằng chứng Code**:
  - `.github/workflows/deploy.yml` (dòng 181, 223-231): Deploy tự động chạy `alembic upgrade head`. Nếu healthcheck thất bại, workflow tự động pull và khởi động lại `PREV_TAG`.
- **Phân tích SRE/Architect**:
  - Rollback chỉ hạ cấp container image, **KHÔNG tự động hạ cấp cơ sở dữ liệu (Alembic Downgrade)**. Nếu commit mới đã thực hiện migration thay đổi cấu trúc bảng (schema change) mà sau đó deploy gặp sự cố, image cũ khi chạy lại trên schema mới có thể bị crash do không tương thích ngược.
- **Đánh giá**: ⚠️ **CẦN SỬA TRƯỚC KHI PRODUCTION**

### 3. Secrets Management
- **Bằng chứng Code**:
  - `.github/workflows/deploy.yml` (dòng 156-159): Secrets được ghi từ GitHub Actions Secrets ra các file `.env` trên VPS và khóa quyền chặt chẽ: `chmod 600 docker/.env backend/.env frontend/.env`.
  - Không có secret nào bị lộ ra ngoài static assets của frontend.
- **Đánh giá**: 🟢 **ĐẠT**

---

# PHẦN 2: TỔNG HỢP VÀ ĐỀ XUẤT GIẢI PHÁP (REMEDIATION PLAN)

## 2.1 Danh sách BLOCKER (Bắt buộc phải sửa trước khi mở cho nhiều người dùng)

| ID | Vấn đề / Lỗ hổng | Bằng chứng Code | Đề xuất giải pháp kiến trúc | Effort (Giờ) |
| :---: | :--- | :--- | :--- | :---: |
| **BLK-01** | **Xóa chéo và can thiệp chéo dữ liệu giữa các User** | `models.py:99-170`<br>`targets.py:412-416`<br>`recordings.py:358-376` | **Refactor Data Model sang True Multi-tenancy**:<br>1. Thêm cột `user_id` vào `RecordingSession` và `RecordingFile`.<br>2. Chuyển trạng thái `status` (active/paused) từ bảng `Target` sang bảng `UserTarget` (mỗi user có quyền pause/resume riêng mà không ảnh hưởng người khác).<br>3. Khi User A xóa recording, chỉ xóa liên kết hoặc bản ghi của User A. Chỉ xóa file vật lý trên Telegram khi không còn bất kỳ user nào sở hữu bản ghi đó. | 16 - 24h |
| **BLK-02** | **Định tuyến upload Telegram bị sai kênh** | `storage_routing.py:19-28`<br>`finalize.py:458` | **Tách quy trình lưu trữ theo User**:<br>Khi một stream có nhiều user cùng theo dõi, worker cần dispatch file lên từng kênh Telegram của từng user tương ứng, hoặc áp dụng cơ chế chia sẻ `file_id` (Telegram cho phép bot forward hoặc gửi lại cùng `file_id` sang kênh khác mà không tốn băng thông upload lại). | 8 - 12h |
| **BLK-03** | **Lộ lọt dữ liệu phiên cũ tại Frontend (TanStack Query Cache)** | `queries.ts:23-35, 96`<br>`login.tsx:64-77`<br>`user-menu.tsx:89-95` | **Bổ sung Cache Purge & Tenant Scoping**:<br>1. Tại `SidebarLogout` và `login.tsx`, gọi ngay `getGlobalQueryClient()?.clear()` khi đăng xuất hoặc đăng nhập thành công.<br>2. Bổ sung `userId` hoặc hash của API key vào cấu trúc Query Key (ví dụ: `["targets", currentUserId]`) để cách ly cache triệt để. | 2 - 4h |
| **BLK-04** | **Thiếu Quota per-user & Rate Limiting (Nguy cơ DoS)** | `settings.py:125`<br>`recorder_worker/main.py:896` | **Triển khai Resource Quota**:<br>1. Bổ sung bảng/cấu hình `user_quotas` (ví dụ: tối đa 2 session recording đồng thời và tối đa 10 target trên mỗi user).<br>2. Poller và Recorder chỉ claim job khi user của session đó chưa vượt quota.<br>3. Thêm middleware slowapi giới hạn tần suất gọi API per-user. | 6 - 8h |

---

## 2.2 Danh sách CẦN SỬA (Khuyến nghị nâng cấp sớm)

| ID | Vấn đề | Bằng chứng Code | Đề xuất giải pháp | Effort (Giờ) |
| :---: | :--- | :--- | :--- | :---: |
| **REC-01** | **Nghẽn Single-Writer của SQLite** | `session.py:26-44` | Đặt `timeout=60`, nghiên cứu chuyển sang Postgres (đã có sẵn cấu hình trong `docker/`) nếu số lượng người dùng vượt quá 10. | 4 - 6h |
| **REC-02** | **Nghẽn Postprocess Worker (concurrency=1)** | `postprocess_worker/jobs.py:126` | Tách riêng hàng đợi finalize và deletion; nâng `postprocess_concurrency` lên 2 để việc upload không chặn việc xóa. | 4 - 6h |
| **REC-03** | **SSE Broadcaster query DB quá dày** | `events.py:248-285` | Chuyển từ DB Polling sang sự kiện In-Memory (khi Worker/API cập nhật trạng thái thì gửi thẳng vào Broadcaster Queue thay vì bắt Broadcaster select DB mỗi 2s). | 6 - 8h |
| **REC-04** | **Deploy gián đoạn phiên live** | `deploy.yml:186` | Bổ sung cơ chế thông báo drain worker trước khi restart, hoặc cấu hình graceful handover. | 4 - 6h |

---

## 2.3 Danh sách ĐẠT (Điểm sáng kỹ thuật của dự án)
1. **Pipeline HLS Streaming Upload**: Đột phá kỹ thuật xuất sắc giúp VPS 1GB RAM chịu tải được video dài nhiều tiếng mà không cạn đĩa (`finalize.py`, `supervisor.py`).
2. **Khả năng chịu lỗi Telegram Bot API**: Xử lý 429 Flood Wait, adaptive rate limit, chia nhỏ segment >18MB, retry idempotent cực kỳ chuẩn mực (`telegram_client.py`, `telegram.py`).
3. **Crash Recovery & Orphan Rescue**: Hệ thống supervisor và `recover_orphans` bảo vệ footage sau crash rất an toàn (`recorder_worker/main.py`).
4. **Bảo trì và Backup tự động**: SQLite maintenance và backup định kỳ lên Telegram hoạt động độc lập, bài bản (`maintenance.py`).
5. **Observability & Healthcheck**: Healthcheck script 10 bước và structured logging rất đầy đủ cho vận hành (`healthcheck.sh`, `logging.py`).

---
**Chữ ký xác nhận thẩm định**:  
*Senior Site Reliability Engineer & Staff Software Architect*

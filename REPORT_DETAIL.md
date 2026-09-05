# BÁO CÁO KỸ THUẬT CHI TIẾT (TECHNICAL AUDIT & REMEDIATION REPORT)
**Dự án**: StreamKeeper Full-Stack (Backend & Frontend)  
**Ngày thực hiện**: 05/09/2026  
**Auditor**: Senior Backend Engineer & Security Auditor + Senior Frontend Engineer & QA Auditor  
**Phạm vi**: Toàn bộ codebase backend (`packages/`, `apps/`, `tests/`) và frontend (`src/`, `routes/`, `components/`)  

---

## 1. READING LOG (CĂN CỨ ĐỌC THỰC TẾ)

Theo quy định `reading_log_gate`, toàn bộ các file dưới đây đã được đọc nội dung trực tiếp trong quá trình audit trước khi đưa ra kết luận và bản vá:

### Backend:
- `backend/packages/core/settings.py` (311 dòng) — Xác thực biến môi trường `STORAGE_BACKEND`, secret key, circuit breaker, quota.
- `backend/packages/db/models.py` (231 dòng) — ORM models, quan hệ Target, RecordingSession, Recording, WorkerNode.
- `backend/packages/db/session.py` (83 dòng) — Cấu hình engine SQLite WAL / Postgres, async session maker.
- `backend/packages/storage/__init__.py`, `local.py`, `base.py`, `s3.py`, `signing.py`, `telegram.py` (501 dòng), `telegram_client.py` (426 dòng) — Cơ chế chunking, dedup SHA256, Telegram API client, session lock.
- `backend/apps/poller/main.py` (225 dòng) — Vòng lặp thăm dò livestream, adapter fetch, backoff circuit breaker.
- `backend/apps/recorder_worker/main.py` (860 dòng) — Vòng đời worker, keepalive heartbeat, claim session, orphan sweeper.
- `backend/apps/recorder_worker/supervisor.py` (590 dòng) — Khởi tạo và giám sát tiến trình con FFmpeg, kiểm tra ffprobe, tính thời lượng video.
- `backend/apps/postprocess_worker/finalize.py` (747 dòng), `jobs.py`, `main.py`, `progress.py`, `reconcile.py`, `media.py`, `thumbnail.py`, `deletion.py`, `maintenance.py`, `notify.py` — Hoàn tất ghi hình, trích xuất metadata, dispatch webhook, dọn dẹp file rác.
- `backend/apps/worker/queue.py` (102 dòng), `backend/apps/worker/main.py`, `backend/apps/edge_worker/main.py` (762 dòng) — Unified worker, edge node daemon, tác vụ export MP4.
- `backend/apps/api/main.py`, `auth.py`, `middleware.py`, `export_jobs.py` (301 dòng), `schemas.py` (300 dòng), `bootstrap.py` (274 dòng) — API server, xác thực Bearer token, phân quyền single-tenant.
- `backend/apps/api/routers/`: `events.py` (631 dòng), `recordings.py` (613 dòng), `nodes.py` (713 dòng), `targets.py` (523 dòng), `sessions.py`, `health.py`, `discovery.py` (319 dòng), `media.py`, `_telegram_media.py` (544 dòng), `webhooks.py`, `platforms.py`, `proxies.py`.

### Frontend:
- `frontend/src/main.tsx`, `router.tsx`, `routeTree.gen.ts`, `routes/__root.tsx`, `routes/login.tsx`, `routes/index.tsx` (451 dòng), `routes/targets.index.tsx` (599 dòng), `routes/targets.$id.tsx` (367 dòng), `routes/recordings.index.tsx` (668 dòng), `routes/recordings.$id.tsx` (453 dòng), `routes/settings.tsx`, `routes/nodes.tsx` (922 dòng), `routes/proxies.tsx` (420 dòng), `routes/webhooks.tsx` (351 dòng).
- `frontend/src/lib/api-client.ts` (419 dòng), `api-key-store.ts`, `queries.ts`, `events-stream.ts`, `api-types.ts`, `i18n.ts` (398 dòng), `format.ts`, `recording-display.ts`.
- `frontend/src/lib/repositories/`: `index.ts`, `targets.ts`, `recordings.ts`, `sessions.ts`, `webhooks.ts`.
- `frontend/src/hooks/use-live-events.ts` (442 dòng), `use-health.ts`, `use-async-data.ts`.
- `frontend/src/components/video-player.tsx`, `badges.tsx`, `upload-progress.tsx`, `recording-thumb.tsx`, `user-menu.tsx`.

---

## 2. CHI TIẾT CÁC BUG VÀ GIẢI PHÁP KHẮC PHỤC

### 2.1. BACKEND BUGS

#### Bug 1: [High] [Config/Env] `STORAGE_BACKEND` không fail-fast khi cấu hình sai
- **Vị trí**: `backend/packages/core/settings.py:100-112` & `backend/packages/storage/__init__.py:42-50`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Trong file `.env`, nếu người dùng nhập sai tên storage (ví dụ `STORAGE_BACKEND=lokal` hoặc `STORAGE_BACKEND=telegrame`), validator `_require_strong_secret` chỉ kiểm tra token khi `backend == "telegram"`. Khi chạy `get_storage()`, giá trị lạ không khớp `s3` hay `telegram` sẽ rơi vào nhánh `else: return LocalStorage(...)`.
- **Nguyên nhân gốc (Root Cause)**:
  Thiếu bước kiểm tra danh sách trắng (allowlist) trong `Settings.validate()` của Pydantic model.
- **Tác động trên VPS 1GB RAM**:
  Hệ thống chạy sai trong yên lặng (silent failure). Các bản ghi stream dung lượng hàng chục GB được lưu trữ cục bộ vào ổ đĩa hạn hẹp của VPS thay vì đẩy lên Telegram, nhanh chóng làm tràn đĩa cứng (Disk Full) và gây crash toàn bộ hệ thống.
- **Phương án & Đánh đổi**:
  - *Phương án A*: Bổ sung fallback kèm log warning. (Không triệt để, dễ bị bỏ qua trong môi trường production).
  - *Phương án B (Đã chọn)*: Validate nghiêm ngặt `backend in ("local", "s3", "telegram")` ngay tại `Settings.validate()`, ném `ValueError` để ứng dụng fail-fast ngay khi boot.
- **Code Diff**:
```python
# backend/packages/core/settings.py
backend = (self.storage_backend or "local").strip().lower()
if backend not in ("local", "s3", "telegram"):
    raise ValueError(
        f"STORAGE_BACKEND must be one of 'local', 's3', 'telegram', got {self.storage_backend!r}"
    )
self.storage_backend = backend
```

---

#### Bug 2: [High] [Concurrency/Reliability] Heartbeat Poisoning khi Node chạy Export Job
- **Vị trí**: `backend/apps/api/routers/nodes.py:255-272`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Khi Edge Worker nhận một export job chuyển đổi MP4, nó lưu id dưới định dạng `export-<hex>` vào `active_jobs`. Khi gửi heartbeat định kỳ (`POST /api/v1/nodes/heartbeat`), `req.active_session_ids` chứa cả UUID của session quay phim lẫn ID của export job. Dòng code cũ:
  `valid_uuids = [uuid.UUID(sid) for sid in req.active_session_ids]`
  gặp `ValueError: badly formed hexadecimal UUID string`. Khối `except Exception: pass` bắt lỗi này và nuốt sạch, khiến **toàn bộ phiên ghi hình trong batch không được cập nhật timestamp keepalive**.
- **Nguyên nhân gốc (Root Cause)**:
  Ép kiểu hàng loạt bằng list comprehension không bọc try/except cho từng phần tử, trong khi danh sách session IDs từ client có thể chứa ID dạng chuỗi khác UUID.
- **Tác động trên VPS 1GB RAM**:
  Master Node định kỳ chạy `recover_orphans` (ngưỡng 90s). Do heartbeat bị skip, Master coi Edge Node đã chết và thu hồi session, sau đó tái điều phối (redispatch) cho node khác -> **2 node cùng ghi hình 1 target, đứt footage, xung đột ghi đĩa và lãng phí CPU/băng thông VPS**.
- **Phương án & Đánh đổi**:
  - *Phương án A*: Yêu cầu Edge Worker tách mảng `active_session_ids` và `active_export_ids`. (Phá vỡ tính tương thích ngược với các Edge node cũ đang chạy).
  - *Phương án B (Đã chọn)*: Tại router API, parse từng ID trong vòng lặp an toàn, bỏ qua ID không phải UUID và cập nhật đầy đủ cho các UUID hợp lệ.
- **Code Diff**:
```python
# backend/apps/api/routers/nodes.py
valid_uuids: list[uuid.UUID] = []
for sid in req.active_session_ids:
    try:
        valid_uuids.append(uuid.UUID(sid))
    except (ValueError, AttributeError, TypeError):
        continue
if valid_uuids:
    await db.execute(
        update(RecordingSession)
        .where(RecordingSession.id.in_(valid_uuids))
        .values(last_heartbeat_at=now)
    )
```

---

#### Bug 3: [Medium] [Resource Leak] Zombie Subprocess FFprobe khi Timeout
- **Vị trí**: `backend/apps/recorder_worker/supervisor.py:465-475` & `565-575`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Trong `verify_stream_flowing()` và `_probe_duration()`, subprocess `ffprobe` được chạy với `asyncio.wait_for(..., timeout=...)`. Khi stream gặp lỗi mạng ngắt quãng, `ffprobe` bị treo mạng chờ packet. Khối `except asyncio.TimeoutError:` chỉ pass hoặc return mà không thực hiện tiêu diệt tiến trình.
- **Nguyên nhân gốc (Root Cause)**:
  `asyncio.wait_for` chỉ hủy tương tác asyncio chứ không tự động kill tiến trình con bên dưới hệ điều hành.
- **Tác động trên VPS 1GB RAM**:
  Các tiến trình `ffprobe` chạy ngầm vĩnh viễn (zombie process), tích lũy dần theo từng phiên live lỗi, chiếm dụng file descriptors, CPU và bộ nhớ RAM, dẫn đến tràn RAM hệ thống.
- **Phương án & Đánh đổi**:
  - *Phương án A*: Đặt cờ timeout trực tiếp qua cờ `-timeout` của ffprobe. (Không đáng tin cậy với một số giao thức stream).
  - *Phương án B (Đã chọn)*: Trong nhánh `TimeoutError`, chủ động gọi `proc.kill()` và `await proc.wait()` để đảm bảo OS giải phóng tiến trình ngay lập tức.
- **Code Diff**:
```python
# backend/apps/recorder_worker/supervisor.py
except asyncio.TimeoutError:
    try:
        proc.kill()
        await proc.wait()
    except Exception:
        pass
    log.warning("stream_flowing_ffprobe_timeout", url=stream_url)
    return False
```

---

#### Bug 4: [Medium] [Logic/Cleanup] Master Ghost Sessions không bao giờ được dọn dẹp
- **Vị trí**: `backend/apps/api/routers/recordings.py:590-605`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Hàm `cleanup_empty_recordings` lọc các session rỗng theo điều kiện:
  `RecordingSession.status == "finished"`
  Tuy nhiên, trong kiến trúc StreamKeeper, chỉ có Edge Worker kết thúc session với trạng thái `"finished"`, còn Master Node worker sau khi finalize xong sẽ cập nhật trạng thái là `"completed"`.
- **Nguyên nhân gốc (Root Cause)**:
  Không đồng bộ trạng thái terminal success giữa master finalize và edge finish-job.
- **Tác động trên VPS 1GB RAM**:
  Các phiên ghi hình rỗng (0 bytes, lỗi khởi tạo) phát sinh từ Master Node tồn đọng vĩnh viễn trong cơ sở dữ liệu SQLite, làm phình to file DB và giảm hiệu năng truy vấn danh sách bản ghi.
- **Giải pháp**:
  Cập nhật điều kiện lọc: `RecordingSession.status.in_(("finished", "completed"))`.
- **Code Diff**:
```python
# backend/apps/api/routers/recordings.py
- RecordingSession.status == "finished",
+ RecordingSession.status.in_(("finished", "completed")),
```

---

#### Bug 5: [Medium] [Concurrency/Resource] Trôi Semaphore Slot khi Export MP4 bị Cancel
- **Vị trí**: `backend/apps/api/routers/recordings.py:480-515`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Hàm `_run_export_job` giới hạn số tác vụ render đồng thời bằng `_export_slot: asyncio.Semaphore(1)`. Trong khối `finally:`, lệnh `_export_slot.release()` được gọi vô điều kiện. Nếu `await _export_slot.acquire()` bị hủy giữa chừng do request timeout hoặc client disconnect (`asyncio.CancelledError`), `release()` vẫn chạy.
- **Nguyên nhân gốc (Root Cause)**:
  Giải phóng Semaphore khi chưa thực sự acquire thành công làm tăng giá trị bộ đếm (semaphore counter trôi lên 2, 3...). Đồng thời biến toàn cục `_ACTIVE_EXPORT_TASKS: set[asyncio.Task[Any]]` sử dụng kiểu `Any` mà không import từ module `typing`.
- **Tác động trên VPS 1GB RAM**:
  Cho phép nhiều tác vụ FFmpeg remux nặng chạy song song. Trên VPS 1GB RAM, 2 tiến trình FFmpeg chạy đồng thời chắc chắn kích hoạt OOM Killer hạ gục service backend.
- **Giải pháp**:
  Thêm cờ `acquired = False`, chỉ giải phóng slot khi `acquired is True`. Bổ sung `from typing import Any`.
- **Code Diff**:
```python
# backend/apps/api/routers/recordings.py
from typing import Any

acquired = False
try:
    await _export_slot.acquire()
    acquired = True
    ...
finally:
    if acquired:
        _export_slot.release()
```

---

#### Bug 6: [Medium] [Performance] Blocking I/O do DNS lookup trong Event Loop
- **Vị trí**: `backend/apps/postprocess_worker/notify.py:15-30` & `backend/apps/api/routers/webhooks.py:45-55`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Hàm `_is_safe_url` dùng `socket.getaddrinfo` để kiểm tra SSRF. Hàm này chạy đồng bộ (blocking I/O) trực tiếp trong hàm async `dispatch_event` và `create_webhook`. Khi mạng chập chờn hoặc DNS server phản hồi chậm, toàn bộ event loop bị đóng băng hàng giây.
- **Nguyên nhân gốc (Root Cause)**:
  Thực hiện blocking system call trong luồng async chính của Python.
- **Tác động trên VPS 1GB RAM**:
  Do hệ thống chạy single-process (unified worker chạy chung poller, recorder và postprocessor), việc nghẽn event loop khiến poller bị trễ nhịp kiểm tra stream, bỏ lỡ thời điểm streamer bắt đầu phát sóng.
- **Giải pháp**:
  Giữ nguyên signature sync của `_is_safe_url` để bảo đảm tương thích với các unit test hiện có, bọc lời gọi tại caller bằng `await asyncio.to_thread(_is_safe_url, url)`.
- **Code Diff**:
```python
# backend/apps/postprocess_worker/notify.py & routers/webhooks.py
safe = await asyncio.to_thread(_is_safe_url, webhook.url)
if not safe:
    ...
```

---

#### Bug 7: [Low] [Reliability] Query Session thiếu chặn giới hạn dưới của Limit
- **Vị trí**: `backend/apps/api/routers/sessions.py:128-135`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Endpoint `GET /api/v1/sessions` kiểm tra tham số: `min(limit, 200)`. Nếu client gửi `limit=-1`, giá trị âm được truyền thẳng vào SQL `LIMIT -1`. Trong SQLite, `LIMIT -1` đồng nghĩa với việc quét toàn bộ bảng dữ liệu không giới hạn.
- **Tác động trên VPS 1GB RAM**:
  Tải hàng ngàn bản ghi session vào bộ nhớ trong một lần truy vấn, gây spike RAM không cần thiết.
- **Giải pháp**:
  Áp dụng clamp chặn cả 2 đầu: `max(1, min(limit, 200))`.
- **Code Diff**:
```python
# backend/apps/api/routers/sessions.py
- limit = min(limit, 200)
+ limit = max(1, min(limit, 200))
```

---

#### Bug 8: [Low] [Reliability] Vòng lặp Heartbeat Recorder thiếu xử lý Ngoại lệ
- **Vị trí**: `backend/apps/recorder_worker/main.py:145-165`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Vòng lặp nền `_heartbeat_loop` cập nhật trạng thái session đang ghi hình trực tiếp vào database mỗi 15 giây. Khi SQLite bị khóa tạm thời (`sqlite3.OperationalError: database is locked`), ngoại lệ làm vòng lặp crash âm thầm với thông báo log `"Task exception was never retrieved"`.
- **Tác động trên VPS 1GB RAM**:
  Session ghi hình đang diễn ra không còn gửi heartbeat, sau 90 giây sẽ bị orphan reaper can thiệp sai lầm.
- **Giải pháp**:
  Bọc khối cập nhật trong `try ... except Exception:` kèm ghi log warning và tiếp tục vòng lặp sau khoảng nghỉ.
- **Code Diff**:
```python
# backend/apps/recorder_worker/main.py
while not self._stopped:
    try:
        await self._update_heartbeats()
    except Exception as e:
        log.warning("recorder_heartbeat_failed", error=str(e))
    await asyncio.sleep(15)
```

---

### 2.2. FRONTEND BUGS

#### Bug 9: [Medium] [Real-time/State] SSE Stream không hủy khi Logout gây 401 Loop
- **Vị trí**: `frontend/src/hooks/use-live-events.ts:270-285` & `365-385`
- **Hiện tượng thực tế & Kịch bản tái hiện**:
  Khi người dùng đăng xuất, hàm `SidebarLogout` chỉ xóa API key trong local storage và chuyển hướng về `/login` bằng client-side navigation. Luồng SSE singleton vẫn giữ kết nối ngầm. Sau 5 phút, ticket bảo mật hết hạn, EventSource tự động reconnect gọi `GET /api/v1/events/ticket` mà không có header Bearer. Server trả về HTTP 401. Handler lỗi 401 kích hoạt `window.location.assign('/login?reason=unauthorized')` làm trang web bị reload đột ngột đúng lúc người dùng đang gõ API key mới.
- **Nguyên nhân gốc (Root Cause)**:
  Singleton SSE store không theo dõi trạng thái của `apiKeyStore`; `start()` không dọn dẹp kết nối khi phát hiện mất key.
- **Tác động**:
  Trải nghiệm người dùng bị phá vỡ nghiêm trọng trên giao diện dashboard real-time.
- **Giải pháp**:
  Sử dụng `useSyncExternalStore` để lắng nghe thay đổi của `apiKeyStore`. Khi chuyển sang chế độ live mà không có API key, gọi `teardown()` ngay lập tức.
- **Code Diff**:
```typescript
// frontend/src/hooks/use-live-events.ts
const mode: "mock" | "live" | null = isMockEnabled() ? "mock" : "live";
if (mode === "live" && !getApiKey()) {
  teardown();
  currentMode = null;
  set({ status: "disabled", error: null });
  return;
}

// Trong useLiveEvents():
const apiKey = useSyncExternalStore(apiKeyStore.subscribe, apiKeyStore.getSnapshot, apiKeyStore.getServerSnapshot);
useEffect(() => {
  void start();
}, [mock.enabled, apiKey]);
```

---

#### Bug 10: [Medium] [i18n] `fmtAgo` không áp dụng Locale theo Ngôn ngữ Lựa chọn
- **Vị trí**: `frontend/src/lib/format.ts:32-42`
- **Hiện tượng thực tế**:
  Hàm `fmtAgo` gọi `formatDistanceToNowStrict` của `date-fns` nhưng không truyền cấu hình `locale`. Do đó dù giao diện đang ở chế độ tiếng Việt, các mốc thời gian vẫn hiển thị tiếng Anh (ví dụ "4 minutes ago", "2 hours ago").
- **Nguyên nhân gốc (Root Cause)**:
  Bỏ qua tham số `locale` và hàm lấy ngôn ngữ hiện tại `getLang()`.
- **Giải pháp**:
  Import `vi` và `enUS` từ `date-fns/locale`, truyền locale tương ứng dựa theo `getLang()`.
- **Code Diff**:
```typescript
// frontend/src/lib/format.ts
import { enUS, vi } from "date-fns/locale";
import { getLang } from "@/lib/i18n";

export function fmtAgo(iso: string): string {
  try {
    return formatDistanceToNowStrict(new Date(iso), {
      addSuffix: true,
      locale: getLang() === "vi" ? vi : enUS,
    });
  } catch {
    return iso;
  }
}
```

---

#### Bug 11: [Low] [UI State] `StatusPill` thiếu kiểu hiển thị cho trạng thái Edge Worker
- **Vị trí**: `frontend/src/components/badges.tsx:15-30`
- **Hiện tượng thực tế**:
  Các trạng thái phiên ghi hình mới như `finished` (kết thúc thành công trên Edge), `finalizing`, `claimed`, `pending`, `orphaned` không có trong danh mục màu sắc của `STATUS_STYLES`, khiến huy hiệu rơi về màu xám mặc định (`border-border bg-surface-2 text-muted-foreground`).
- **Giải pháp**:
  Bổ sung đầy đủ định nghĩa CSS Tailwind cho tất cả các trạng thái mới.
- **Code Diff**:
```typescript
// frontend/src/components/badges.tsx
pending: "border-border bg-surface-2 text-muted-foreground",
claimed: "border-signal/40 bg-signal/10 text-signal",
finalizing: "border-signal/40 bg-signal/10 text-signal",
finished: "border-success/40 bg-success/10 text-success",
orphaned: "border-warn/40 bg-warn/10 text-warn",
```

---

#### Bug 12: [Medium] [i18n] Hardcode Chuỗi Tiếng Việt rải rác trên Toàn bộ Giao diện
- **Vị trí**:
  - `frontend/src/routes/index.tsx:163, 342, 350`
  - `frontend/src/routes/targets.index.tsx:120, 290, 310`
  - `frontend/src/routes/targets.$id.tsx:98, 250, 257, 268, 285, 292`
  - `frontend/src/routes/recordings.index.tsx:290, 350, 417, 425-452, 470, 525, 650`
  - `frontend/src/routes/recordings.$id.tsx:353`
- **Hiện tượng thực tế**:
  Nhiều thông báo, nhãn bộ lọc, nút bấm và tiêu đề bảng bị viết cứng bằng chuỗi tiếng Việt thay vì dùng hàm `tr()`, làm giao diện hiển thị nửa nạc nửa mỡ khi người dùng chọn tiếng Anh.
- **Giải pháp**:
  Thêm hơn 25 key dịch thuật vào cả 2 tệp ngôn ngữ `dict.vi` và `dict.en` trong `src/lib/i18n.ts`, thay thế toàn bộ chuỗi hardcode bằng `tr(...)`.

---

#### Bug 13: [Medium] [Type/Compile] Lỗi Biên dịch `tokenLine` tại Tab Google Colab
- **Vị trí**: `frontend/src/routes/nodes.tsx:805-812`
- **Hiện tượng thực tế**:
  Khi chạy build TypeScript `tsc --noEmit`, trình biên dịch báo lỗi `error TS2304: Cannot find name 'tokenLine'` tại trình xử lý sự kiện copy mã Colab.
- **Nguyên nhân gốc (Root Cause)**:
  Tác giả chèn `${tokenLine}` vào template string nhưng chưa khai báo biến trong phạm vi hàm `onClick`.
- **Giải pháp**:
  Khai báo biến `tokenLine` dựa trên giá trị của `workerAuthToken.trim()`.
- **Code Diff**:
```typescript
// frontend/src/routes/nodes.tsx
const cleanToken = workerAuthToken.trim();
const tokenLine = cleanToken ? `os.environ["WORKER_AUTH_TOKEN"] = "${cleanToken}"\n` : "";
```

---

#### Bug 14: [Medium] [API/Type] `api.delete` không cho phép truyền Body Request
- **Vị trí**: `frontend/src/lib/api-client.ts:416` & `frontend/src/routes/proxies.tsx:125, 195`
- **Hiện tượng thực tế**:
  Router backend `DELETE /api/v1/proxies` yêu cầu body payload `{ url: string }`. Tuy nhiên kiểu của `api.delete` lại là `Omit<ApiRequestOptions, "method" | "body">`, dẫn đến lỗi type khi gọi API xóa proxy. Đồng thời giá trị `captchaStatus.provider` mang kiểu `unknown` gây lỗi khi render JSX.
- **Giải pháp**:
  Sửa options của `api.delete` thành `Omit<ApiRequestOptions, "method">`. Cast `String(captchaStatus.provider ?? "")` và xóa các biến `refetchCaptcha`, `isTestingCaptcha` không sử dụng.
- **Code Diff**:
```typescript
// frontend/src/lib/api-client.ts
- delete: <T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method" | "body">) =>
+ delete: <T = unknown>(path: string, options?: Omit<ApiRequestOptions, "method">) =>
    apiRequest<T>(path, { ...options, method: "DELETE" }),
```

---

#### Bug 15: [Medium] [Type Drift] Nhầm lẫn trường Schema giữa `is_active` và `is_enabled`
- **Vị trí**: `frontend/src/routes/webhooks.tsx:73`
- **Hiện tượng thực tế**:
  Dòng hiển thị số webhook đang hoạt động truy cập thuộc tính `w.is_active`, trong khi schema OpenAPI sinh ra từ backend là `is_enabled: boolean`.
- **Giải pháp**:
  Sửa thành `w.is_enabled`.
- **Code Diff**:
```typescript
// frontend/src/routes/webhooks.tsx
- : `${webhooks.length} endpoints · ${webhooks.filter((w) => w.is_active).length} active`
+ : `${webhooks.length} endpoints · ${webhooks.filter((w) => w.is_enabled).length} active`
```

---

## 3. KẾT QUẢ KIỂM THỬ TOÀN DIỆN

1. **Backend Test Suite (Pytest)**:
   ```text
   207 passed, 2 warnings in 12.83s (100% PASS)
   ```
2. **Frontend Typecheck (TypeScript)**:
   ```text
   npx tsc --noEmit
   Exit Code: 0 (0 errors)
   ```
3. **Frontend Production Build (Vite SPA)**:
   ```text
   npm run build
   ✓ built in 10.62s
   Exit Code: 0 (100% PASS)
   ```

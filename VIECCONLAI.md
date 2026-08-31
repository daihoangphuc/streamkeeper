# VIEC CON LAI — BẢNG TIẾN ĐỘ CẢI TIẾN STREAMKEEPER

> Bắt đầu từ phân tích audit toàn bộ BE + FE (2026-08-31). Mỗi mục là một commit riêng, chạy test sau từng bước. **167 tests BE baseline — giữ green xuyên suốt.**

## ✅ GIAI ĐOẠN 1 — Chống mất dữ liệu + bảo mật (ĐÃ XONG)

- [x] **P1.1** Timeout cho mọi subprocess postprocess (`_run`/`_ffprobe`/`_get_duration`) + kill proc khi treo — `media.py`
- [x] **P1.2** Finalize retry: `finalize_max_attempts=5`, requeue delay 30s, skip segment đã upload (idempotent), nha lease khi thất bại, scratch session `failed` giữ 72h thay vì 6h
- [x] **P1.3** Claim/lease CAS (`claim_finalize`) thay stale-key 1h; `queue.touch()` giữ key sống khi progress đang ghi; maxsize đọc từ Settings
- [x] **P1.4** SSE HMAC ticket: `POST /events/ticket` (Bearer) → `/stream?uid&exp&sig`, TTL 300s; FE tự mint lại + reconnect backoff 1s→30s
- [x] **P1.5** Export GC chạy độc lập (`export_gc_loop` trong lifespan API); xóa legacy `GET /export` + `GET /export-url`

## ✅ GIAI ĐOẠN 2 — Cấu trúc BE (ĐÃ XONG)

- [x] **P2.1** Tách `jobs.py` (1.530 dòng) → 7 module: `media` / `thumbnail` / `progress` / `finalize` / `deletion` / `maintenance` / `reconcile`; `jobs.py` còn `postprocess_loop` + facade
- [x] **P2.2** `packages/storage/base.py`: `UploadResult` gộp 1 chỗ + `Storage` Protocol; `get_storage()` có type; `TelegramStorage.cache_path_for()` công khai (router không còn gọi private)
- [x] **P2.3** `packages/media_errors.py`: `SubprocessTimeoutError`/`SubprocessFailedError` (kế thừa RuntimeError để tương thích); `finalize.error` log `exc_info=True`
- [x] **P2.4** Response models: `RecordingDeleteOut`, `PlaybackOut`, `MediaUrlOut`, `ExportJobOut`, `TargetStopOut`, `EventsTicketOut`… gắn vào 8 endpoint; OpenAPI đủ cho FE codegen
- [x] **P2.5** Migration `0011_recording_files_state_index` + Index trong `models.py`
- [x] **P2.6** Gộp cấu hình: queue maxsize + nhip sweep đọc từ `Settings` (bỏ env riêng / getattr fallback)

## ✅ GIAI ĐOẠN 3 — FE hiện đại hóa (ĐÃ XONG)

- [x] **P3.1** TanStack Query: `lib/queries.ts` (qk factory, `useRepoQuery` giữ shape `useAsyncData`, `useInvalidation`), 7 route migrate; cache dùng chung + retry không refetch 4xx
- [x] **P3.2** Tách `routes/index.tsx` (752 dòng) → `components/overview/`: `kpi.tsx`, `archive-trend.tsx`, `by-target.tsx`
- [x] **P3.3** Codegen API types từ `openapi.json` (`openapi-typescript`, script `generate:api`); `api-types.ts` chỉ còn re-export. **Fix bug thật mà codegen bắt ra:** Select quality gửi "1080p"/"720p" (BE enum chỉ nhận source/fhd/hd/sd), EVENT_CATALOG webhook có giá trị bịa ("target.went_live", "session.heartbeat" không tồn tại ở BE)
- [x] **P3.4** i18n cơ sở `lib/i18n.ts` (VI/EN, không dependency) + migrate 21 chuỗi trang Overview + `LangToggle` trong topbar
- [x] **P3.5** Strict: `noUnusedLocals/noUnusedParameters=true`, bỏ `no-unused-vars: off`, dọn 10 unused imports, xóa `lovable-error-reporting.ts` (telemetry template)

## 🔄 GIAI ĐOẠN 4 — Bền vững (ĐANG LÀM)

- [x] **P4.2** Filter recordings phía BE: `q` (LIKE storage_key|username) + `date_from/date_to`; FE đẩy filter lên BE thay vì lọc 1 trang client
- [x] **P4.1** Test mới: `test_webhook_notify.py` (SSRF/signing/delivery) + `test_finalize_reliability.py` (claim CAS, retry, terminal fail); đổi tên test theo behavior
- [ ] **P4.3** CI: workflow chạy `pytest` + `ruff` + `tsc` + `eslint`

## 📋 Việc còn lại KHÔNG gói trong 4 giai đoạn (để sau)

1. **Full i18n FE**: chỉ Overview đã migrate; các route còn lại (targets/recordings/webhooks/settings/discovery/login) vẫn trộn EN/VI — migrate dần theo key của `lib/i18n.ts`
2. **Repo/postgres test**: `testcontainers[postgres]` khai báo trong pyproject nhưng chưa test nào chạy thật (path `FOR UPDATE SKIP LOCKED` chưa được verify) — viết 1 smoke test hoặc bỏ dependency
3. **`_upload_single` upsert race**: `SELECT`→`INSERT` trên `telegram_objects` có thể đua `IntegrityError` khi 2 coroutine cùng upload — thêm upsert `ON CONFLICT` / retry-on-unique
4. **DNS-rebinding TOCTOU** trong `_is_safe_url`: pin IP đã resolve khi request (hiện chỉ screen trước)
5. **SSE `_poll_loop` (events.py ~325 dòng)**: chưa tách method theo concern (snapshot diff / ETA / delete-progress) — đã có tickets + GC độc lập nhưng chưa refactor cấu trúc
6. **Backup >18MB**: vẫn skip + warning khi DB vượt 18MB (cần chunk/rotate nếu dữ liệu lớn)
7. **m3u8 rewrite khi split** (`telegram.py:_rewrite_manifest_on_split`): ghi file không atomic như `_close_playlist`
8. **README**: đã stale (`generate:api` giờ có thật nhưng các lệnh venv/uvicorn khác cần soát lại + ghi event ticket flow)
9. **Pagination**: `list_targets`/`list_target_sessions` chưa giới hạn; recordings offset-pagination sẽ chậm khi N lớn (cần cursor)

---

## Lệnh chạy kiểm tra

```bash
# BE
cd backend && .venv/Scripts/python.exe -m pytest -q && .venv/Scripts/python.exe -m ruff check apps packages tests

# FE
cd frontend && npx tsc --noEmit && npx eslint src

# Codegen lại API types sau khi đổi BE schema
cd backend && ENV=development SECRET_KEY=x .venv/Scripts/python.exe -c "import json; from apps.api.main import app; json.dump(app.openapi(), open('../frontend/openapi.json','w'))"
cd ../frontend && npm run generate:api
```

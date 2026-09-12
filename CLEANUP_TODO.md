# Cleanup & Bug-fix Checklist — StreamKeeper

> Tạo ngày 2026-09-12 sau khi rà soát toàn bộ backend + frontend.
> Đánh dấu `[x]` = đã hoàn thành và kiểm tra pass 100%.

## A. Đã sửa xong (backend)

- [x] **CRASH** `apps/api/routers/recordings.py` — thiếu import `RedirectResponse` / `FileResponse` → 3 endpoint (`download?redirect=1`, `thumbnail?redirect=1`, `export-download`) raise `NameError` mọi lần gọi. Đã thêm import.
- [x] `recordings.py` — xóa hàm chết `_has_online_edge_worker()` (không ai gọi), xóa biến vestigial `copy_audio = True` và sửa nhánh fallback dùng biến đã bị xóa (gây `NameError`).
- [x] `packages/storage/telegram.py` — annotation `**kwargs: Any` nhưng không import `Any` (chỉ sống nhờ `from __future__ import annotations`). Đã thêm import.
- [x] `apps/api/routers/nodes.py` (heartbeat) — `except Exception: pass` nuốt lỗi UPDATE heartbeat → session sống bị poller thu hồi là "stale". Đã thêm log warning.
- [x] `nodes.py` (claim_job) — `adapter = None` nằm *sau* dòng có thể raise trong `try` → `UnboundLocalError` ở fallback. Đã chuyển lên trước `try`. Xóa local import `timedelta` trùng.
- [x] `apps/postprocess_worker/reconcile.py` — **BUG**: retry upload Telegram không truyền `chat_id`/`bot_token` per-user → segment mất của user có channel riêng bị đẩy lên channel hệ thống, recording chia 2 chat, playback 404. Đã resolve credentials qua `get_session_storage_credentials`. Xóa `get_storage()` gán 2 lần.
- [x] `apps/api/routers/_telegram_media.py` — xóa bản sao `_rewrite_manifest` trùng byte-identical với `media.py`, giờ import chung.
- [x] `apps/api/auth.py` — xóa dependency chết `require_permission()` (không router nào dùng).

## B. Đã hoàn thành — BACKEND

### Bug risk & Logic safety
- [x] `packages/core/settings.py:353` — fallback trong `bot_tokens_pool` là unreachable (token đã được insert ở dòng trên). Đã dọn dẹp.
- [x] `apps/api/routers/recordings.py:260` — `_download_key_to_cache` fire-and-forget qua `asyncio.create_task` không giữ reference → Đã tạo `_ACTIVE_BACKGROUND_TASKS` và helper `_spawn_background_task` giữ strong reference chống GC thu hồi sớm.
- [x] `apps/api/routers/users.py:41` — `request: Request = None` → Đã chuẩn hóa thành `request: Request` chuẩn FastAPI syntax.
- [x] `apps/api/routers/audit.py:53` — nhánh `isinstance(user_id, uuid.UUID)` unreachable từ `Query(None)` → Đã sửa parse UUID an toàn; sửa `total=len(rows)` thành `(await db.scalar(count_stmt)) or 0` chuẩn semantics phân trang.
- [x] `apps/edge_worker/main.py:1020,1066` — `except (ValueError, Exception): pass` nuốt lỗi trong progress-report loop → Đã thu hẹp về `except (ValueError, httpx.HTTPError)` và log warning/debug.
- [x] `apps/api/routers/events.py:352-358` — cleanup `_upload_start_times` cô lập đa người dùng → Đã tạo wrapper `UploadStartTimes(dict)` hỗ trợ key `(user_id, sid)` đồng thời giữ fallback `sid` đơn để bảo toàn 100% test compatibility.
- [x] `apps/bootstrap.py:149` — `DELETE FROM webhooks` khi bootstrap: Đã bổ sung docstring rõ ràng xác nhận chủ đích của lệnh admin `reset_all`.

### Dead code & Cleanup
- [x] `packages/core/settings.py:29` — Đã xóa dead setting `max_concurrent_recordings_per_user`.
- [x] `packages/core/settings.py:68` — Đã xóa dead setting `telegram_userbot_phone`.
- [x] `packages/core/captcha_solver.py` — Đã dọn dead code `solve_tiktok_challenge()` và `CaptchaSolveError` trên cả 3 provider (~90 dòng), giữ nguyên `get_balance()`.
- [x] `packages/telegram/generate_session.py` — Đã xóa CLI chết không dùng.
- [x] `packages/adapters/tiktok/strategies.py:500` — Đã loại bỏ `MobileApiStrategy` rỗng khỏi chain adapter để tránh lặp request làm gấp đôi latency.

### Cấu trúc & Tái sử dụng code
- [x] `ADMIN_EMAILS = {"nguyendaihoangphuc24@gmail.com"}` hardcode 3 nơi → Đã chuyển thành `settings.admin_emails` và `settings.admin_emails_set` tập trung một nơi duy nhất.
- [x] `_ensure_vod` (telegram media) trùng logic `close_playlist` (finalize.py) → Đã tạo module chung `packages/core/hls.py:ensure_vod_manifest()` và tích hợp vào cả hai worker/router.

## C. Đã hoàn thành — FRONTEND

### Bug risk & Rules of Hooks
- [x] `hooks/use-live-events.ts` — Bổ sung cơ chế teardown với `safeSetTimeout` lưu vào `pendingTimeouts` để clear toàn bộ timer khi stream ngắt hoặc logout.
- [x] `components/video-player.tsx` — Xóa anonymous `"playing"` listener bị leak bộ nhớ mỗi khi thay đổi source video; gộp xử lý vào prop `onPlaying`. Sửa kiểu payload lỗi `HlsErrorPayload` chuẩn TypeScript.
- [x] `routes/recordings.$id.tsx` — Dừng polling vô hạn khi endpoint export job trả 404 hoặc vượt quá số lần thử tối đa.
- [x] `lib/api-client.ts` — Dùng cơ chế shared promise `waitForAuth0Token` khi đợi token Auth0; tôn trọng `options.signal` để ngắt kịp thời; sửa `prefer-const`.
- [x] `routes/proxies.tsx` — Xử lý lỗi `/captcha/test` phân biệt giữa 400/404 (chưa cấu hình) và 500 (lỗi máy chủ); đổi key bảng từ index sang `p.url || idx` ổn định.
- [x] `lib/queries.ts` — `purgeGlobalQueryCache()` đã xóa timer debounce `_invalidationTimer` và clear queue `_pendingKeys`.
- [x] **React Rules of Hooks** (`lib/auth0.tsx`, `routes/__root.tsx`, `routes/login.tsx`, `components/user-menu.tsx`, `use-current-user.ts`) — Cung cấp `AppAuthContext` an toàn, cho phép gọi `useAuth0()` top-level chuẩn React Hook mà không cần bọc `try/catch` có điều kiện.

### Dead code & Dependencies
- [x] `src/lib/api-key-store.ts` — Đã xóa file chết.
- [x] `src/lib/user-storage-api.ts` — Đã xóa file chết.
- [x] `package.json` — Đã gỡ bỏ `@hookform/resolvers` không sử dụng.
- [x] `routes/__root.tsx` — Đã xóa `useEffect(() => { getTheme(); }, [])` no-op.

### Cấu hình & Môi trường
- [x] `vite.config.ts` — Đổi mặc định mock API thành `false` khi thiếu env để dev mode kết nối trực tiếp backend thật.

## D. Không được xóa (giữ nguyên theo quy định)
- `lib/repositories/` + `lib/mock/` — UI dùng repositories ở 14 file; mock là dev mode có chủ đích.
- `lib/api-schema.gen.ts` (codegen target, chỉ api-types.ts import — đúng thiết kế) và `lib/api-types.ts`.
- `components/overview/*`, `lib/format.ts`, `lib/health-api.ts`, toàn bộ `ui/*`, mọi `qk.*`.
- `apps/api/routers/users.py` PUT+PATCH+POST triple-stack — có chủ đích (docstring).
- `media.router` mount 3 lần — intentional legacy URL compat.

## E. Kết quả kiểm tra
- [x] `cd backend && python -m compileall apps packages` — **PASS 100%**.
- [x] `cd backend && python -m pytest` — **268/268 PASSED (100%)**.
- [x] `cd frontend && npx tsc -b --noEmit` — **0 ERRORS (PASS 100%)**.
- [x] `cd frontend && npm run lint` — **0 ERRORS (PASS 100%)**.
- [x] `cd frontend && npm run build` — **PRODUCTION BUILD THÀNH CÔNG (100%)**.


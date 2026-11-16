# StreamKeeper Production Readiness Audit

Phase 1 findings and implementation record. Code changes were applied locally in small commits; no production deploy or volume data changes were made. The findings below are ranked for the SQLite + Telegram stack and stated 1 CPU / 1 GB VPS budget.

## Findings

> [Mức độ: High] [Reliability] API khởi động tiếp tục sau khi kiểm tra tương thích schema thất bại
> - Tìm thấy ở: `backend/apps/api/main.py:38-43`
> - Vấn đề: API và unified worker trước đây có thể tiếp tục chạy sau khi kiểm tra compatibility lỗi, dẫn tới xử lý request/job trên schema không xác định.
> - Đổi thành: để lỗi `ensure_schema_compatibility()` làm startup thất bại ở cả API (`backend/apps/api/main.py`) và worker (`backend/apps/worker/main.py`); có regression tests cho cả hai.

> [Mức độ: High] [Reliability / dedup] Finalize coi lỗi đọc trạng thái upload là chưa có object
> - Tìm thấy ở: `backend/apps/postprocess_worker/finalize.py:88-119`
> - Vấn đề: `uploaded_objects()` bắt mọi lỗi DB rồi trả map rỗng; lần finalize tiếp có thể upload lại toàn bộ segment đã có trên archive, phá idempotency và tạo object trùng.
> - Đổi thành: để lỗi DB đi vào retry hiện có của finalize; chỉ tiếp tục khi trạng thái upload đã đọc thành công.

> [Mức độ: Medium] [Reliability / recorder] Lỗi check live bị xem như livestream đã kết thúc
> - Tìm thấy ở: `backend/apps/recorder_worker/main.py:354-359`
> - Vấn đề: mọi exception từ adapter bị nuốt và trả `still_live=False`; lỗi mạng/WAF tạm thời sau khi ffmpeg thoát có thể kết thúc recording dù chưa xác nhận streamer offline.
> - Đổi thành: `TargetNotFoundError` kết thúc phiên; `AdapterError` retryable được log và cho phép refresh rendition tiếp theo; exception không mong đợi truyền ra handler phiên.

> [Mức độ: High] [Security / supply chain] Backend không khóa phiên bản dependency và chưa có kết quả CVE audit
> - Tìm thấy ở: `backend/pyproject.toml:10-23`, `docker/backend.Dockerfile:26-33`
> - Vấn đề: backend khai báo các khoảng phiên bản tối thiểu và Docker cài trực tiếp từ `pyproject.toml`; repository không có `uv.lock`. Build có thể kéo dependency khác nhau theo thời điểm, không thể xác nhận phiên bản Starlette/FastAPI đã vá chỉ từ source, và chưa có kết quả backend CVE audit.
> - Đổi thành: commit `uv.lock`, cài production dependency từ lock ở Docker build, và để CI chạy `pip-audit` trên đúng lockfile trước khi build/push.

> [Mức độ: Medium] [Security] Image backend chạy bằng root
> - Tìm thấy ở: `docker/backend.Dockerfile:43-64`
> - Vấn đề: runtime stage không tạo/chuyển sang user riêng; tiến trình API và worker mặc định chạy bằng root trong container.
> - Đổi thành: tạo user/group hệ thống không có shell, cấp quyền chỉ trên các thư mục cần ghi (`/data`, scratch và export temp), rồi thêm `USER` trước `CMD`.

> [Mức độ: High] [Security] Error detail của media có thể phản hồi URL Bot API chứa token
> - Tìm thấy ở: `backend/apps/api/routers/_telegram_media.py:737,859`; `backend/apps/api/routers/recordings.py:966`
> - Vấn đề: các `HTTPException.detail` nối trực tiếp exception text từ HTTP client; lỗi HTTP có thể chứa URL Bot API với bot token trong path và trả lại cho caller.
> - Đổi thành: log lỗi qua structured logger (đã có bộ lọc Telegram token) và trả thông báo chung, không nối exception vào response.

> [Mức độ: Medium] [Security] Caddy chưa phát Strict-Transport-Security
> - Tìm thấy ở: `docker/Caddyfile:10-18`
> - Vấn đề: Caddy đặt một số security headers nhưng không có HSTS. TLS được kết thúc phía Cloudflare Tunnel theo comment; browser vì thế không nhận HSTS từ cấu hình này.
> - Đổi thành: thêm `Strict-Transport-Security` với thời hạn phù hợp cho domain HTTPS production sau khi xác nhận mọi hostname dùng HTTPS; không bật `includeSubDomains`/`preload` nếu chưa xác nhận phạm vi domain.

> [Mức độ: Medium] [Security] API không giới hạn Host header
> - Tìm thấy ở: `backend/apps/api/main.py` middleware configuration
> - Vấn đề: thiếu `TrustedHostMiddleware`, khiến API chấp nhận hostname tùy ý qua reverse proxy.
> - Đổi thành: cấu hình middleware theo allowlist `TRUSTED_HOSTS`; hostname production đã xác nhận là `streamkeeper.phucndh.tech`.

> [Mức độ: Medium] [Security / rate limiting] Có thể né giới hạn bằng cách xoay bearer token
> - Tìm thấy ở: `backend/apps/api/middleware.py:95-154`
> - Vấn đề: bucket chỉ theo raw bearer token, nên nhiều token giả tạo các bucket mới; đồng thời middleware giữ raw credential trong memory.
> - Đổi thành: băm token trước khi dùng làm key và áp bucket thứ hai theo source IP (tối đa 5× per-token limit, trần 900/min); test xác nhận token rotation bị chặn.

> [Mức độ: Medium] [Performance / reliability] Tổng giới hạn RAM khai báo vượt mức dự phòng được ghi trong compose
> - Tìm thấy ở: `docker/docker-compose.sqlite.yml:148-191`
> - Vấn đề: giới hạn mặc định cộng lại là API 192 MiB + worker 512 MiB + Telegram Bot API 128 MiB + Caddy 64 MiB = 896 MiB. Comment chỉ cộng 768 MiB và nói còn khoảng 256 MiB; thực tế chỉ còn 128 MiB cho kernel, Docker và các tiến trình khác trên VPS 1 GiB. Các dịch vụ cùng chạm giới hạn có thể đẩy host vào áp lực bộ nhớ/OOM.
> - Đổi thành: đặt giới hạn mặc định tổng không quá 768 MiB, tính cả Telegram Bot API (ví dụ API 160 MiB, worker 448 MiB, Bot API 96 MiB, Caddy 64 MiB), rồi cập nhật comment và xác nhận worker còn đủ headroom với số phiên ghi hình dự kiến.

> [Mức độ: Medium] [Reliability / TikTok polling] Poller thiếu backoff khi TikTok trả lỗi và jitter quá ngắn
> - Tìm thấy ở: `backend/apps/poller/main.py:39-58,251`
> - Vấn đề: target lỗi lặp lại vẫn được gọi theo chu kỳ thường, còn jitter 0–0,5 giây hầu như không phân tán burst của nhiều target đến TikTok.
> - Đổi thành: exponential backoff riêng target theo số lỗi liên tiếp, giới hạn 5 phút và jitter ngẫu nhiên tối đa 5 giây; lần check thành công reset bộ đếm hiện có.

> [Mức độ: Medium] [Reliability / user settings] Poller bỏ qua chu kỳ kiểm tra từng watcher
> - Tìm thấy ở: `backend/apps/poller/main.py:41`; `backend/apps/api/routers/targets.py:430-447,568-573`; `backend/packages/db/models.py:161-168`
> - Vấn đề: API/UI lưu `check_interval_seconds` trên `UserTarget`, nhưng poller chỉ dùng `Target.check_interval_seconds`, nên lựa chọn theo watcher không ảnh hưởng thời điểm poll.
> - Đổi thành: aggregate chu kỳ watcher trong một query và dùng giá trị ngắn nhất cho target dùng chung, sau đó áp backoff khi có lỗi.

> [Mức độ: Medium] [Video playback] Player yêu cầu tải trước toàn bộ nội dung
> - Tìm thấy ở: `frontend/src/components/video-player.tsx:556-564`
> - Vấn đề: `<video preload="auto">` có thể khiến browser tải nhiều dữ liệu video trước khi người dùng bấm phát; điều này tăng băng thông/cache churn và tạo tải cạnh tranh trên máy chủ nhỏ. Poster đã có sẵn.
> - Đổi thành: dùng `preload="metadata"`; giữ poster hiện tại và chỉ bắt đầu tải nội dung phát khi người dùng yêu cầu.

> [Mức độ: High] [Operations] Healthcheck không nhận dạng revision Alembic có tên migration
> - Tìm thấy ở: `scripts/healthcheck.sh:39-44`; migration head hiện là `0020_edge_node_tokens`
> - Vấn đề: regex cũ chỉ nhận dạng `NNNN (head)` nhưng Alembic in `0020_edge_node_tokens (head)`, nên healthcheck báo lỗi dù DB ở HEAD.
> - Đổi thành: kiểm tra đúng một dòng revision kết thúc bằng `(head)`; báo fail nếu không có hoặc có nhiều head.

> [Mức độ: High] [Operations / backup retention] Snapshot SQLite tích lũy vô hạn trên storage Telegram local
> - Tìm thấy ở: `backend/apps/postprocess_worker/maintenance.py:22-25,133-135,155-171`
> - Vấn đề: worker upload snapshot mỗi 6 giờ, tối đa 18 MiB mỗi file; không có cleanup. Local Bot API lưu các file archive trên `tg_bot_api_data`, nên dung lượng máy chủ tăng liên tục (tối đa xấp xỉ 72 MiB/ngày trước compression).
> - Đổi thành: cấu hình thời hạn giữ backup và xóa snapshot quá hạn trong khi giữ ít nhất một backup mới nhất. Cần người dùng chọn retention trước khi triển khai logic xóa.

> [Mức độ: Medium] [Documentation] Hướng dẫn tiếng Việt mô tả stack và cấu hình production cũ
> - Tìm thấy ở: `backend/DOCUMENTATION_VI.md:90-118`, `122-146`, `189-220`; đối chiếu `README.md` phần deployment reality check và `docker/docker-compose.sqlite.yml`
> - Vấn đề: tài liệu tiếng Việt vẫn mô tả PostgreSQL/Redis/Garage, nhiều recorder worker và mặc định storage local/S3; cấu hình production hiện tại là SQLite + Telegram + một unified worker. README có ghi kiến trúc cũ là legacy, nhưng hướng dẫn vận hành chi tiết vẫn chứa lệnh/cấu hình không khớp stack production.
> - Đổi thành: chuyển các đoạn PostgreSQL/Redis/Garage sang mục legacy/development có nhãn rõ ràng; viết lại quick start, env, migration, backup, storage và vận hành VPS theo compose SQLite hiện tại.

## Kiểm tra bảo mật theo lệnh yêu cầu

- Route decorators: phát hiện route API ở `backend/apps/api/routers/`. Các CRUD route dùng `Depends(get_current_user)` hoặc `Depends(require_role(...))`; node worker route dùng `Depends(require_node_auth)`. `/media` dùng chữ ký URL HMAC/credential node theo `backend/apps/api/routers/media.py`; health endpoints là ngoại lệ công khai có chủ đích. SSE cấp ticket ngắn hạn thay vì đưa API key thô vào URL (`backend/apps/api/routers/events.py`, `frontend/src/lib/events-stream.ts`).
- `Depends(`/`Security(`: có dependencies auth trên các route nghiệp vụ; `/media` kiểm tra signed capability riêng. CORS middleware và `allow_origins`/`allow_credentials` không được khai báo; SPA dùng same-origin.
- `TrustedHostMiddleware`: đã thêm với allowlist production lấy từ `TRUSTED_HOSTS`; domain public xác nhận là `streamkeeper.phucndh.tech`. Host test chỉ tự bật trong development. HTTPS được kết thúc ở Cloudflare Tunnel; Caddy phát HSTS qua response.
- Production docs: `/docs`, `/redoc`, `/openapi.json` được tắt khi `ENV=production` tại `backend/apps/api/main.py:92-99`.
- Rate limiting: sliding window mặc định 180 request/phút mỗi bearer token và tối đa 900/phút mỗi source IP; raw bearer được băm trước khi lưu trong bộ nhớ. Streaming/SSE/node endpoints được bỏ qua có chủ đích; node upload có giới hạn kích thước riêng.
- Secrets grep: `SECRET_KEY`/Telegram token được inject qua compose env interpolation; không thấy literal secret trong source. API key được hash trước lưu database (`backend/apps/api/auth.py:19-23,63`). Không thể chứng minh runtime logs/image layers không chứa secret chỉ từ grep source.
- Lúc audit ban đầu, npm/PyPI bị sandbox chặn. Sau đó dependency được khóa và kiểm tra: `npm audit` báo 0 vulnerabilities; `pip-audit --strict` trên dependency production export từ `uv.lock` báo không có known vulnerabilities. Một lần thử lại `npm audit` trong lượt xác minh cuối không truy cập được registry; package manifest/lockfile không đổi kể từ lần audit pass trước đó.

## Kết quả kiểm tra hiện trạng

- Backend sau thay đổi: `uv run --locked --no-sync pytest -q -p no:cacheprovider` — **330 passed**, 1 warning còn lại là Starlette TestClient/httpx deprecation. Không có test fail/skip; mock `AsyncClient` đã được chỉnh để loại coroutine warning.
- Frontend: `npm run lint` — 0 errors, 5 warnings; 2 warnings ở `node-detail-modal.tsx` (Fast Refresh export và dependency `node` trong `useEffect`), 3 warnings Fast Refresh trong `auth0.tsx`. `npm run typecheck` — pass.
- `uv run --extra dev pytest -q` không dùng được vì uv cố truy cập PyPI trong môi trường network bị chặn; chạy test trực tiếp bằng virtualenv có sẵn thành công như trên.
- `docker compose config -q` thành công với overlay SQLite và production, dùng biến môi trường giả lập. Không chạy được `scripts/measure.sh` hoặc `scripts/healthcheck.sh`: Docker Engine pipe không khả dụng trên máy local, và production SSH/deploy bị cấm trong yêu cầu. Vì vậy không có benchmark before/after.

## Hạng mục đã kiểm tra, chưa ghi nhận lỗi hiện tại

- Video Range: local media trả `FileResponse`; Telegram cold Range được materialize vào cache rồi trả `FileResponse`; đường streaming không quảng bá `Accept-Ranges`. HTTP regression test xác nhận 206, body bytes và Content-Range. Starlette 1.7.0 bị khóa trong `uv.lock`, đã vượt bản vá 0.49.1 cho CVE-2025-62727.
- Telegram download/cache: production compose chạy `aiogram/telegram-bot-api:10.3` (prod overlay), `TELEGRAM_LOCAL=true`; cache volume dùng chung với Caddy. Không thấy đường đi bắt buộc tải toàn bộ video qua cloud Bot API mỗi lần phát.
- Fast-start: remux/export dùng `-movflags +faststart` trong `backend/apps/api/routers/recordings.py` và edge worker. Thumbnails và seek storyboard đã được triển khai.
- SQLite: WAL, busy timeout 60s, cache 8 MiB, engine async; PostgreSQL pool mặc định 1 + overflow 1. Chưa có bằng chứng N+1 hoặc writer-lock incident từ static audit.
- Vite bật `autoCodeSplitting`; thumbnail component dùng lazy loading; TanStack Query có `staleTime=30s`, `gcTime=10m` và SSE invalidation. HLS/transcode pipeline tồn tại; chưa có benchmark chứng minh cần thêm rendition/transcode trên 1 CPU.
- Có sweeper scratch và reconciliation/finalize theo trạng thái upload; retention và deletion đang có guard/state logic. Chưa thấy cơ sở để kết luận dọn nhầm recording đang chạy trong lượt audit tĩnh.
- Poller dùng chu kỳ ngắn nhất trong các `UserTarget` của target (một aggregate query), ghi nhận lỗi bằng `consecutive_failures`, và áp exponential backoff tối đa 5 phút cùng jitter tối đa 5 giây; polling thành công reset counter.
- CI quality job gồm Ruff, pytest, ESLint, TypeScript, frontend build và dependency audits; image build/push phụ thuộc vào quality; Trivy High/Critical scan chặn deploy.

## Kết quả triển khai (Phase 3)

Các fix đã commit riêng theo nhóm: schema fail-closed, media error redaction, trusted-host allowlist, dependency/runtime hardening, video preload, Alembic healthcheck, CI gate, và tài liệu. CI khóa backend bằng `uv.lock`, chạy backend/frontend checks, audits và frontend production build trước khi build/push image; Trivy chặn deploy khi phát hiện High/Critical. Image backend chạy UID 10001; lệnh chuẩn bị quyền chỉ thay đổi owner metadata trên các thư mục runtime cần ghi, không xóa hoặc ghi đè nội dung volume. Tổng memory cap stack mặc định được giảm xuống 768 MiB. Caddy phát HSTS không bật `includeSubDomains`/`preload`.

Kiểm tra bổ sung: Ruff pass; frontend lint pass với 5 cảnh báo có sẵn; frontend typecheck và build pass. Compose config validation pass. Regression HTTP qua ASGI xác nhận `Range: bytes=10-19` và suffix range đều trả 206 đúng body/`Content-Range`; Starlette đang khóa ở `1.7.0` (CVE-2025-62727 đã được vá từ `0.49.1`). Không thay schema DB, token/secret, retention policy, hay public API response shape.

**Chờ quyết định trước khi hoàn tất:** chọn thời hạn giữ SQLite backup (ví dụ 7 ngày, 30 ngày, hoặc không tự xóa). Không tự triển khai vì thao tác này xóa dữ liệu archive và yêu cầu gốc bắt buộc xin xác nhận trước.

## Giới hạn Phase 4

Không đo được benchmark trước/sau và không chạy healthcheck end-to-end do Docker Engine local không hoạt động. Không truy cập/deploy/SSH production, đúng giới hạn yêu cầu; cũng không thay đổi dữ liệu trong các volume. Vì vậy RAM/CPU/latency thực tế và độ phù hợp của các memory caps cần được kiểm chứng khi stack chạy trong môi trường staging/local có Docker Engine.

| Chỉ số từ `scripts/measure.sh` | Trước sửa | Sau sửa | Trạng thái |
|---|---:|---:|---|
| RAM host/container | Chưa đo | Chưa đo | Docker Engine không khả dụng |
| CPU/container | Chưa đo | Chưa đo | Docker Engine không khả dụng |
| HTTP latency median | Chưa đo | Chưa đo | Không có local stack đang chạy |
| `/healthz` latency | Chưa đo | Chưa đo | Không có API container đang chạy |

**Chưa thể xác minh runtime:** cần chạy `scripts/measure.sh before`, `scripts/measure.sh after` và `scripts/healthcheck.sh` trên một stack staging/local có Docker Engine. Không chạy chúng trên VPS production trong lượt này.

## Theo dõi CI sau push `d7fe7e9`

- GitHub Actions run `36235852312`: quality gate pass; hai image build/push pass; deploy bị skip vì Trivy chặn cả hai image.
- Backend Trivy: 2 High — `msgpack 1.1.2` (vá từ `1.2.1`) và `setuptools 70.3.0` (vá từ `78.1.1`), nằm trong Python runtime image tooling, không có trong `uv.lock`.
- Caddy Trivy: 17 High từ Go stdlib/modules trong base image build cũ (`caddy:2`, image build date 2026-08-28; Go `1.26.3`).
- Scan Caddy sau khi rebuild bằng Go `1.26.8` giảm từ 17 xuống 6 High; 6 findings còn lại đều ở Go modules (`x/crypto`, `x/net`, `x/text`, gRPC), không phải stdlib. Dùng `xcaddy --replace` để nâng dependency mà không thêm import plugin; lần thử `--with` fail vì các module này không có package tại module root. Backend Trivy pass sau khi pip/setuptools bị loại khỏi runtime. CI buộc pull mới và build không cache; kết quả xác nhận module overrides nằm ở workflow kế tiếp.

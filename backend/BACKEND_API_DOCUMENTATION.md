# StreamKeeper — Backend API Documentation

> **Nguồn sự thật:** tài liệu được đối chiếu trực tiếp với `backend/apps/api`, Pydantic schemas, SQLAlchemy models, migrations, tests, Docker Compose và `frontend/openapi.json` (đã đồng bộ schema OpenAPI).

## 1. Tổng quan hệ thống

| Hạng mục | Giá trị từ code |
|---|---|
| Ngôn ngữ | Python `>=3.13` |
| API framework | FastAPI `>=0.115`, Uvicorn `>=0.32` |
| Validation | Pydantic `>=2.7`, pydantic-settings `>=2.4` |
| ORM | SQLAlchemy async `>=2.0.30`; Alembic `>=1.13` |
| Database | SQLite WAL qua `aiosqlite` (production) / PostgreSQL qua `asyncpg` |
| Kiến trúc | Modular monolith; API routers + service/engine helpers + domain/adapters + persistence + storage |
| Storage | `local`, S3-compatible, hoặc Telegram private channel |
| Realtime | Server-Sent Events (SSE); không có WebSocket |
| API version | `/api/v1` (health/metrics và `/media` không version) |

### Các service/process
- `apps.api.main`: HTTP API (FastAPI).
- `apps.worker.main`: unified worker hợp nhất chạy poller (`apps.poller.main`), recorder (`apps.recorder_worker`), postprocess/retention/backup/reconcile loops (`apps.postprocess_worker.*`, dùng như thư viện, không còn entrypoint `apps.postprocess_worker.main`).
- `edge-worker` (`streamkeeper-edge-worker`): standalone Rust edge agent tại `edge-worker/`, tách biệt hoàn toàn với `packages.core.settings` hoặc `packages.db`, giao tiếp qua Node API với scoped token (`x-node-auth`).
- `gateway` (service `caddy`): Cloudflare Pingora HTTP edge gateway bằng Rust.

### Cấu trúc thư mục
| Thư mục | Vai trò |
|---|---|
| `apps/api/routers` | Route/controller FastAPI |
| `apps/api/` (`target_service`, `sse_broadcaster`, `export_engine`, `runtime_probes`, `schemas`, `system_schemas`) | Services, SSE fan-out, HLS export engine, probes & Pydantic DTO |
| `apps/api/auth.py`, `apps/api/oidc.py` | Dual-Auth (Google OIDC RS256 JWKS + API key) & RBAC (`require_admin`) |
| `apps/api/middleware.py` | language + correlation ID + security headers |
| `packages/core` | settings, net/SSRF, security, timeutil, enum domain, i18n, logging, metrics |
| `packages/db` | model SQLAlchemy, session, migrations |
| `packages/adapters` | adapter nền tảng (TikTok + `parsers.py`, dummy) |
| `packages/storage` | local/S3/Telegram + `telegram_splitter.py`, ký URL HMAC |
| `tests` | kiểm thử route/storage/worker/hardening |

### Base URL
Code không khai báo hostname/base URL theo môi trường. Backend nghe cổng nội bộ `API_INTERNAL_PORT` (mặc định `8000`); Pingora Gateway (`caddy` trong Compose) phục vụ static SPA, ký/verify media cache hit và reverse-proxy `/api`.

## 2. Authentication & Authorization

- **Dual-Auth**: Hỗ trợ đồng thời **Google OIDC ID Token** (RS256 qua Google JWKS, `apps/api/oidc.py`) và **API key** (`sk_...`, hash SHA-256 trong `users.api_key_hash`, `apps/api/auth.py`). Header giả mạo email từ client luôn bị bỏ qua.
- Gửi `Authorization: Bearer <token-or-api-key>`. API key sinh bởi `apps.bootstrap` có tiền tố `sk_`.
- Edge worker sử dụng token riêng theo node qua header `x-node-auth` (hash SHA-256 trong `edge_node_tokens`, hết hạn sau 90 ngày).
- **Authorization & RBAC**: Các route quản trị (`users`, `nodes`, `proxies`, `webhooks`, `system`, `audit`) kiểm tra vai trò qua `require_admin` (`owner`/`admin`); dữ liệu người dùng cô lập theo ownership (`user_targets`).
- SSE dùng query `token=<api-key-or-jwt>` (hoặc HMAC ticket ngắn hạn cho `/system/logs/stream`). Signed media/export dùng `exp` + `sig`.

## 3. Quy ước chung

### Response và lỗi
- Không có success envelope chung; route trả object/list/dict/FileResponse/RedirectResponse/StreamingResponse trực tiếp.
- `HTTPException`: `{"detail":"..."}`.
- Validation FastAPI/Pydantic: HTTP `422`, `{"detail":[{"type":"...","loc":["query|path|body","field"],"msg":"...","input":...}]}`.
- Middleware luôn thêm `x-correlation-id` và `content-language`; client có thể gửi `x-correlation-id`. Ngôn ngữ: `?lang` > `Accept-Language` > `DEFAULT_LANGUAGE`.

### Pagination/filter/sort
- Chỉ recordings có `limit` (mặc định 50, 1..200) và `offset` (mặc định 0, >=0). Response vẫn là array, không có `total`/metadata.
- Target sessions dùng `limit` (mặc định 50, 1..200).
- Discovery dùng `q`, `platform`, `limit` (1..20).
- Không có sort parameter công khai; thứ tự do từng query cố định trong code.

### Rate limit, CORS, versioning
- Không thấy middleware rate limiting HTTP; Telegram client có limiter nội bộ, không phải API client rate limit.
- Không thấy `CORSMiddleware`: backend không tự phát header CORS. ⚠️ CẦN XÁC NHẬN cấu hình CORS/reverse proxy production.
- API business dùng `/api/v1`; không thấy endpoint deprecated/v2. Docs/OpenAPI tắt khi `ENV=production`.

## 4. Bảng tổng hợp toàn bộ API (Quick Reference)

| Method | Endpoint | Module | Cần Auth? | Role | Mô tả ngắn |
|---|---|---|---|---|---|
| GET | `/api/v1/discovery/search` | Discovery | Bearer | Không kiểm tra role | `search_profiles` |
| GET | `/api/v1/events/stream` | Realtime SSE | Query token | Không kiểm tra role | `stream` |
| GET | `/healthz` | Health & Metrics | Public | Không kiểm tra role | `healthz` |
| GET | `/metrics` | Health & Metrics | Public | Không kiểm tra role | `metrics` |
| GET | `/readyz` | Health & Metrics | Public | Không kiểm tra role | `readyz` |
| GET | `/media/{key:path}` | Signed Media | Signed URL | Không kiểm tra role | `serve_media` |
| GET | `/api/v1/platforms` | Platforms | Bearer | Không kiểm tra role | `list_platforms` |
| GET | `/api/v1/recordings` | Recordings & Export | Bearer | Không kiểm tra role | `list_recordings` |
| GET | `/api/v1/recordings/export-jobs/{job_id}` | Recordings & Export | Bearer | Không kiểm tra role | `get_export_job` |
| DELETE | `/api/v1/recordings/{recording_id}` | Recordings & Export | Bearer | Không kiểm tra role | `delete_recording` |
| GET | `/api/v1/recordings/{recording_id}` | Recordings & Export | Bearer | Không kiểm tra role | `get_recording` |
| GET | `/api/v1/recordings/{recording_id}/download` | Recordings & Export | Bearer | Không kiểm tra role | `download_recording` |
| GET | `/api/v1/recordings/{recording_id}/export` | Recordings & Export | Signed URL | Không kiểm tra role | `export_recording` |
| GET | `/api/v1/recordings/{recording_id}/export-download` | Recordings & Export | Signed URL | Không kiểm tra role | `export_download` |
| POST | `/api/v1/recordings/{recording_id}/export-jobs` | Recordings & Export | Bearer | Không kiểm tra role | `create_export_job` |
| GET | `/api/v1/recordings/{recording_id}/export-url` | Recordings & Export | Bearer | Không kiểm tra role | `export_url_recording` |
| GET | `/api/v1/recordings/{recording_id}/playback` | Recordings & Export | Bearer | Không kiểm tra role | `playback_recording` |
| GET | `/api/v1/recordings/{recording_id}/thumbnail` | Recordings & Export | Bearer | Không kiểm tra role | `thumbnail_recording` |
| GET | `/api/v1/sessions/{session_id}` | Sessions | Bearer | Không kiểm tra role | `get_session_detail` |
| GET | `/api/v1/targets` | Targets | Bearer | Không kiểm tra role | `list_targets` |
| POST | `/api/v1/targets` | Targets | Bearer | Không kiểm tra role | `create_target` |
| DELETE | `/api/v1/targets/{target_id}` | Targets | Bearer | Không kiểm tra role | `delete_target` |
| GET | `/api/v1/targets/{target_id}` | Targets | Bearer | Không kiểm tra role | `get_target` |
| PATCH | `/api/v1/targets/{target_id}` | Targets | Bearer | Không kiểm tra role | `update_target` |
| GET | `/api/v1/targets/{target_id}/sessions` | Targets | Bearer | Không kiểm tra role | `list_target_sessions` |
| POST | `/api/v1/targets/{target_id}/stop` | Targets | Bearer | Không kiểm tra role | `stop_target_recording` |
| GET | `/api/v1/webhooks` | Webhooks | Bearer | Không kiểm tra role | `list_webhooks` |
| POST | `/api/v1/webhooks` | Webhooks | Bearer | Không kiểm tra role | `create_webhook` |
| DELETE | `/api/v1/webhooks/{webhook_id}` | Webhooks | Bearer | Không kiểm tra role | `delete_webhook` |

**Đối chiếu route:** 29 decorator endpoint trong code: 25 route có thể vào OpenAPI và 4 route `include_in_schema=False`. File `frontend/openapi.json` chỉ chứa 21 route nên không dùng làm inventory cuối.

## 5. Chi tiết API theo từng Module

### Module: Health & Metrics

#### `GET /healthz`

- **Handler:** `healthz` trong `health.py`.
- **Quyền:** Public.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| 422 | Path/query/body không đạt Pydantic/FastAPI validation | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /metrics`

- **Handler:** `metrics` trong `health.py`.
- **Quyền:** Public.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| 422 | Path/query/body không đạt Pydantic/FastAPI validation | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /readyz`

- **Handler:** `readyz` trong `health.py`.
- **Quyền:** Public.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| 422 | Path/query/body không đạt Pydantic/FastAPI validation | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

### Module: Platforms

#### `GET /api/v1/platforms`

- **Handler:** `list_platforms` trong `platforms.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `list[PlatformOut]`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
[
  {
    "code": "tiktok",
    "display_name": "TikTok"
  }
]
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

### Module: Discovery

#### `GET /api/v1/discovery/search`

- **Handler:** `search_profiles` trong `discovery.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `ProfileSearchOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `q` | `str` | `default=''` | query/body; `Query(default='', max_length=80, description='Handle, name or profile URL')` |
| `platform` | `str` | `default='tiktok'` | query/body; `Query(default='tiktok')` |
| `limit` | `int | None` | `default=None` | query/body; `Query(default=None, ge=1, le=20)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "query": "creator",
  "platform": "tiktok",
  "supported": true,
  "cached": false,
  "results": [
    {
      "username": "creator",
      "display_name": "Creator",
      "avatar_url": "https://example.com/avatar.jpg",
      "is_live": false,
      "follower_count": 1000,
      "profile_url": "https://www.tiktok.com/@creator",
      "verified": false
    }
  ]
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `404` | `t('error.platform_not_found', lang, platform=platform)` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

### Module: Targets

#### `GET /api/v1/targets`

- **Handler:** `list_targets` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `list[TargetOut]`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "platform": "tiktok",
    "username": "example_creator",
    "status": "active",
    "quality_pref": "source",
    "check_interval_seconds": 60,
    "last_checked_at": "2026-07-28T10:00:00Z",
    "last_live_at": null,
    "is_live": false
  }
]
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `POST /api/v1/targets`

- **Handler:** `create_target` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `201`. **Response model:** `TargetOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `body` | `TargetCreate` | `required` | query/body; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{
  "platform": "tiktok",
  "username": "example_creator"
}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "platform": "tiktok",
  "username": "example_creator",
  "status": "active",
  "quality_pref": "source",
  "check_interval_seconds": 60,
  "last_checked_at": "2026-07-28T10:00:00Z",
  "last_live_at": null,
  "is_live": false
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `422` | `t('error.target_username_required', lang)` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.

#### `DELETE /api/v1/targets/{target_id}`

- **Handler:** `delete_target` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `TargetDeleteOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "detail": "target deleted",
  "purged": true,
  "archived": false,
  "stopped_sessions": [],
  "deleting_recordings": []
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.
- Có thao tác xóa/queue xóa.

#### `GET /api/v1/targets/{target_id}`

- **Handler:** `get_target` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `TargetOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "platform": "tiktok",
  "username": "example_creator",
  "status": "active",
  "quality_pref": "source",
  "check_interval_seconds": 60,
  "last_checked_at": "2026-07-28T10:00:00Z",
  "last_live_at": null,
  "is_live": false
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `PATCH /api/v1/targets/{target_id}`

- **Handler:** `update_target` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `TargetOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `body` | `TargetUpdate` | `required` | query/body; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{
  "enabled": true,
  "quality_pref": "source",
  "check_interval_seconds": 60,
  "is_favorite": true
}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "platform": "tiktok",
  "username": "example_creator",
  "status": "active",
  "quality_pref": "source",
  "check_interval_seconds": 60,
  "last_checked_at": "2026-07-28T10:00:00Z",
  "last_live_at": null,
  "is_live": false,
  "is_favorite": true
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `400` | `is_favorite` được gửi nhưng user hiện tại không có `UserTarget` cho target (vd. admin xem target của member khác); detail i18n `error.target_not_in_watchlist` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.

#### `GET /api/v1/targets/{target_id}/sessions`

- **Handler:** `list_target_sessions` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `list[SessionOut]`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440001",
    "target_id": "550e8400-e29b-41d4-a716-446655440000",
    "status": "recording",
    "room_external_id": "room-123",
    "worker_id": "worker-1",
    "started_at": "2026-07-28T10:00:00Z",
    "ended_at": null,
    "heartbeat_at": "2026-07-28T10:01:00Z",
    "quality": "source",
    "error_message": null,
    "created_at": "2026-07-28T09:59:55Z"
  }
]
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `POST /api/v1/targets/{target_id}/stop`

- **Handler:** `stop_target_recording` trong `targets.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "detail": "stop requested"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.
- Đặt cờ yêu cầu dừng session.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

### Module: Sessions

#### `GET /api/v1/sessions/{session_id}`

- **Handler:** `get_session_detail` trong `sessions.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `SessionOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `session_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440001",
  "target_id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "recording",
  "room_external_id": "room-123",
  "worker_id": "worker-1",
  "started_at": "2026-07-28T10:00:00Z",
  "ended_at": null,
  "heartbeat_at": "2026-07-28T10:01:00Z",
  "quality": "source",
  "error_message": null,
  "created_at": "2026-07-28T09:59:55Z"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `404` | `t('error.session_not_found', request.state.lang)` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

### Module: Recordings & Export

#### `GET /api/v1/recordings`

- **Handler:** `list_recordings` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `list[RecordingOut]`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `target_id` | `UUID | None` | `None` | query/body; `None` |
| `limit` | `int` | `50` | query/body; `Query(50, ge=1, le=200)` |
| `offset` | `int` | `0` | query/body; `Query(0, ge=0)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440002",
    "session_id": "550e8400-e29b-41d4-a716-446655440001",
    "storage_key": "recordings/example/index.m3u8",
    "file_size_bytes": 1048576,
    "duration_seconds": 120,
    "checksum_sha256": null,
    "created_at": "2026-07-28T10:02:00Z",
    "thumbnail_key": "recordings/example/thumb.webp",
    "format": "hls",
    "segment_count": 20
  }
]
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `GET /api/v1/recordings/export-jobs/{job_id}`

- **Handler:** `get_export_job` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `job_id` | `str` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "job_id": "job-id",
  "status": "queued",
  "progress": 0
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `404` | `'job not found'` | `{"detail":"..."}` |
| `403` | `'forbidden'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `DELETE /api/v1/recordings/{recording_id}`

- **Handler:** `delete_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `202`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "detail": "accepted"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.
- Có thao tác xóa/queue xóa.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}`

- **Handler:** `get_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `RecordingOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440002",
  "session_id": "550e8400-e29b-41d4-a716-446655440001",
  "storage_key": "recordings/example/index.m3u8",
  "file_size_bytes": 1048576,
  "duration_seconds": 120,
  "checksum_sha256": null,
  "created_at": "2026-07-28T10:02:00Z",
  "thumbnail_key": "recordings/example/thumb.webp",
  "format": "hls",
  "segment_count": 20
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `GET /api/v1/recordings/{recording_id}/download`

- **Handler:** `download_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `redirect` | `bool` | `True` | query/body; `Query(True)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `409` | `'This recording is segmented (HLS); use /export to download an MP4.'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có thể redirect tới URL signed/storage.
- Sinh URL có thời hạn.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}/export`

- **Handler:** `export_recording` trong `recordings.py`.
- **Quyền:** Signed URL (`exp`,`sig`).
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `exp` | `str` | `...` | query/body; `Query(...)` |
| `sig` | `str` | `...` | query/body; `Query(...)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `403` | `'invalid or expired export link'` | `{"detail":"..."}` |
| `404` | `t('error.recording_not_found', request.state.lang)` | `{"detail":"..."}` |
| `507` | `'not enough disk space to build the export file'` | `{"detail":"..."}` |
| `404` | `'manifest not found'` | `{"detail":"..."}` |
| `501` | `'export is not supported by this storage backend'` | `{"detail":"..."}` |
| `429` | `'another export is running, try again shortly'` | `{"detail":"..."}` |
| `500` | `'export failed'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có thể redirect tới URL signed/storage.
- Trả file từ local filesystem.
- Sinh URL có thời hạn.
- Có xử lý background/in-memory.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}/export-download`

- **Handler:** `export_download` trong `recordings.py`.
- **Quyền:** Signed URL (`exp`,`sig`).
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `job_id` | `str` | `...` | query/body; `Query(...)` |
| `exp` | `str` | `...` | query/body; `Query(...)` |
| `sig` | `str` | `...` | query/body; `Query(...)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `403` | `'invalid or expired export link'` | `{"detail":"..."}` |
| `404` | `'job not found'` | `{"detail":"..."}` |
| `404` | `'file not found'` | `{"detail":"..."}` |
| `404` | `'file not found'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Trả file từ local filesystem.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `POST /api/v1/recordings/{recording_id}/export-jobs`

- **Handler:** `create_export_job` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `202`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `response` | `Response` | `required` | query/body; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "job_id": "job-id",
  "status": "queued",
  "progress": 0
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `400` | `'only HLS recordings need export'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}/export-url`

- **Handler:** `export_url_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}/playback`

- **Handler:** `playback_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `501` | `'HLS playback requires the local or telegram storage backend'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Sinh URL có thời hạn.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

#### `GET /api/v1/recordings/{recording_id}/thumbnail`

- **Handler:** `thumbnail_recording` trong `recordings.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `recording_id` | `UUID` | `required` | path; `Không có validator tường minh` |
| `redirect` | `bool` | `True` | query/body; `Query(True)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `404` | `t('error.thumbnail_not_found', request.state.lang)` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có thể redirect tới URL signed/storage.
- Sinh URL có thời hạn.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

### Module: Webhooks

#### `GET /api/v1/webhooks`

- **Handler:** `list_webhooks` trong `webhooks.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `list[WebhookOut]`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| — | — | — | Không có tham số public |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440003",
    "url": "https://example.com/webhook",
    "events": [
      "recording.started"
    ],
    "is_enabled": true,
    "created_at": "2026-07-28T10:00:00Z"
  }
]
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Handler chỉ đọc/trả dữ liệu hoặc delegate; không thấy mutation tường minh trong thân handler.

#### `POST /api/v1/webhooks`

- **Handler:** `create_webhook` trong `webhooks.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `201`. **Response model:** `WebhookOut`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `body` | `WebhookCreate` | `required` | query/body; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{
  "url": "https://example.com/webhook",
  "events": [
    "recording.started"
  ]
}
```

**Ví dụ response thành công**
```json
{
  "id": "550e8400-e29b-41d4-a716-446655440003",
  "url": "https://example.com/webhook",
  "events": [
    "recording.started"
  ],
  "is_enabled": true,
  "created_at": "2026-07-28T10:00:00Z"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.

#### `DELETE /api/v1/webhooks/{webhook_id}`

- **Handler:** `delete_webhook` trong `webhooks.py`.
- **Quyền:** Bearer API key; dữ liệu giới hạn theo ownership.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `webhook_id` | `UUID` | `required` | path; `Không có validator tường minh` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "detail": "accepted"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `API key thiếu/sai; detail i18n `unauthorized`` | `{"detail":"..."}` |
| `404` | `t('error.webhook_not_found', request.state.lang)` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Có mutation DB và commit.
- Có thao tác xóa/queue xóa.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

### Module: Signed Media

#### `GET /media/{key:path}`

- **Handler:** `serve_media` trong `media.py`.
- **Quyền:** Signed URL (`exp`,`sig`).
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `key` | `str` | `required` | path; `Không có validator tường minh` |
| `exp` | `str` | `...` | query/body; `Query(...)` |
| `sig` | `str` | `...` | query/body; `Query(...)` |
| `dl` | `int` | `0` | query/body; `Query(0)` |
| `p` | `int` | `0` | query/body; `Query(0)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "note": "Response là redirect/file/stream, không phải JSON"
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `403` | `'invalid or expired link'` | `{"detail":"..."}` |
| `404` | `'not found'` | `{"detail":"..."}` |
| `400` | `'bad key'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Trả file từ local filesystem.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

### Module: Realtime SSE

#### `GET /api/v1/events/stream`

- **Handler:** `stream` trong `events.py`.
- **Quyền:** Query `token` API key.
- **Success status khai báo:** `200`. **Response model:** `không khai báo; shape là dict/response class trong handler`.

**Request parameters**

| Tên | Kiểu annotation | Mặc định/bắt buộc | Validation/nguồn |
|---|---|---|---|
| `token` | `str | None` | `default=None` | query/body; `Query(default=None)` |

**Ví dụ request hợp lệ**
```json
{}
```

**Ví dụ response thành công**
```json
{
  "event": "snapshot",
  "data": {
    "sessions": [],
    "deleting_recordings": []
  }
}
```

**Lỗi được raise trực tiếp trong handler**

| HTTP | Điều kiện/detail trong code | Ví dụ body |
|---|---|---|
| `401` | `'unauthorized'` | `{"detail":"..."}` |
| 422 | Validation request thất bại | `{"detail":[{"loc":["..."],"msg":"...","type":"..."}]}` |

**Side effects / business rules nhìn thấy trực tiếp**

- Trả streaming response.
- ⚠️ CẦN XÁC NHẬN — route không khai báo `response_model`; FE phải bám shape dict/response runtime đã mô tả, OpenAPI có thể thiếu chính xác.

## 6. Data Models

### Pydantic DTOs (field giữ nguyên từ code)

#### `TargetCreate`

| Field | Kiểu | Default/validation |
|---|---|---|
| `platform` | `str` | `'tiktok'` |
| `username` | `str` | `REQUIRED` |

#### `TargetUpdate`

| Field | Kiểu | Default/validation |
|---|---|---|
| `enabled` | `bool | None` | `None` |
| `quality_pref` | `QualityPref | None` | `None` |
| `check_interval_seconds` | `int | None` | `Field(default=None, ge=5, le=3600)` |
| `is_favorite` | `bool | None` | `None` (per-user favorite flag on `user_targets`) |

#### `TargetOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `id` | `UUID` | `REQUIRED` |
| `platform` | `str` | `REQUIRED` |
| `username` | `str` | `REQUIRED` |
| `status` | `str` | `REQUIRED` |
| `quality_pref` | `str` | `REQUIRED` |
| `check_interval_seconds` | `int` | `REQUIRED` |
| `last_checked_at` | `UtcDatetime | None` | `None` |
| `last_live_at` | `UtcDatetime | None` | `None` |
| `is_live` | `bool` | `False` |
| `is_favorite` | `bool` | `False` |

#### `SessionOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `id` | `UUID` | `REQUIRED` |
| `target_id` | `UUID` | `REQUIRED` |
| `status` | `str` | `REQUIRED` |
| `room_external_id` | `str | None` | `None` |
| `worker_id` | `str | None` | `None` |
| `started_at` | `UtcDatetime | None` | `None` |
| `ended_at` | `UtcDatetime | None` | `None` |
| `heartbeat_at` | `UtcDatetime | None` | `None` |
| `quality` | `str | None` | `None` |
| `error_message` | `str | None` | `None` |
| `created_at` | `UtcDatetime` | `REQUIRED` |

#### `RecordingOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `id` | `UUID` | `REQUIRED` |
| `session_id` | `UUID` | `REQUIRED` |
| `storage_key` | `str` | `REQUIRED` |
| `thumbnail_key` | `str | None` | `None` |
| `file_size_bytes` | `int | None` | `None` |
| `duration_seconds` | `int | None` | `None` |
| `resolution` | `str | None` | `None` |
| `video_codec` | `str | None` | `None` |
| `audio_codec` | `str | None` | `None` |
| `format` | `str` | `REQUIRED` |
| `storage_tier` | `str` | `REQUIRED` |
| `state` | `str` | `'active'` |
| `delete_progress_done` | `int` | `0` |
| `delete_progress_total` | `int` | `0` |
| `delete_error` | `str | None` | `None` |
| `created_at` | `UtcDatetime` | `REQUIRED` |

#### `WebhookCreate`

| Field | Kiểu | Default/validation |
|---|---|---|
| `url` | `HttpUrl` | `REQUIRED` |
| `event_types` | `list[EventType]` | `REQUIRED` |
| `target_id` | `UUID | None` | `None` |
| `secret` | `str | None` | `None` |

#### `WebhookOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `id` | `UUID` | `REQUIRED` |
| `url` | `str` | `REQUIRED` |
| `event_types` | `list[str]` | `REQUIRED` |
| `target_id` | `UUID | None` | `None` |
| `is_enabled` | `bool` | `REQUIRED` |

#### `PlatformOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `code` | `str` | `REQUIRED` |
| `display_name` | `str` | `REQUIRED` |
| `is_enabled` | `bool` | `REQUIRED` |

#### `ProfileSuggestionOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `platform` | `str` | `REQUIRED` |
| `username` | `str` | `REQUIRED` |
| `display_name` | `str | None` | `None` |
| `avatar_url` | `str | None` | `None` |
| `follower_count` | `int | None` | `None` |
| `is_live` | `bool` | `False` |
| `room_id` | `str | None` | `None` |
| `profile_url` | `str | None` | `None` |
| `verified` | `bool` | `False` |

#### `ProfileSearchOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `query` | `str` | `REQUIRED` |
| `platform` | `str` | `REQUIRED` |
| `supported` | `bool` | `True` |
| `cached` | `bool` | `False` |
| `results` | `list[ProfileSuggestionOut]` | `Field(default_factory=list)` |

#### `TargetDeleteOut`

| Field | Kiểu | Default/validation |
|---|---|---|
| `detail` | `str` | `REQUIRED` |
| `purged` | `bool` | `False` |
| `archived` | `bool` | `False` |
| `stopped_sessions` | `list[str]` | `Field(default_factory=list)` |
| `deleting_recordings` | `list[str]` | `Field(default_factory=list)` |

### SQLAlchemy entities

#### `Platform`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `int` | Không | `mapped_column(Integer, primary_key=True, autoincrement=True)` |
| `code` | `str` | Không | `mapped_column(Text, unique=True, nullable=False)` |
| `display_name` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `adapter_class` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `is_enabled` | `bool` | Không | `mapped_column(Boolean, nullable=False, default=True)` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |
| `targets` | `list[Target]` | Có/không ghi rõ | `relationship(back_populates='platform')` |

#### `Target`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `platform_id` | `int` | Không | `mapped_column(ForeignKey('platforms.id'), nullable=False)` |
| `external_username` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `external_user_id` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `display_name` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `avatar_url` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `status` | `str` | Không | `mapped_column(Text, nullable=False, default='active', server_default='active')` |
| `quality_pref` | `str` | Không | `mapped_column(Text, nullable=False, default='source', server_default='source')` |
| `check_interval_seconds` | `int` | Không | `mapped_column(Integer, nullable=False, default=60)` |
| `last_checked_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `last_live_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `consecutive_failures` | `int` | Không | `mapped_column(Integer, nullable=False, default=0)` |
| `metadata_json` | `dict` | Không | `mapped_column('metadata', JSON().with_variant(JSONB, 'postgresql'), nullable=False, default=dict)` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |
| `platform` | `Platform` | Có/không ghi rõ | `relationship(back_populates='targets', lazy='selectin')` |

#### `User`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `email` | `str` | Không | `mapped_column(Text, unique=True, nullable=False)` |
| `api_key_hash` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `role` | `str` | Không | `mapped_column(Text, nullable=False, default='owner')` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |

#### `UserTarget`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `user_id` | `uuid.UUID` | Không | `mapped_column(ForeignKey('users.id'), primary_key=True)` |
| `target_id` | `uuid.UUID` | Không | `mapped_column(ForeignKey('targets.id'), primary_key=True)` |
| `added_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |

#### `RecordingSession`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `target_id` | `uuid.UUID` | Không | `mapped_column(ForeignKey('targets.id'), nullable=False)` |
| `status` | `str` | Không | `mapped_column(Text, nullable=False, default='pending', server_default='pending')` |
| `room_external_id` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `worker_id` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `started_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `ended_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `heartbeat_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `quality` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `error_message` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `retry_count` | `int` | Không | `mapped_column(Integer, nullable=False, default=0)` |
| `stop_requested` | `bool` | Không | `mapped_column(Boolean, nullable=False, default=False, server_default='false')` |
| `phase` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `progress_done` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `progress_total` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `progress_bytes_done` | `int` | Không | `mapped_column(BigInteger, nullable=False, default=0, server_default='0')` |
| `progress_bytes_total` | `int` | Không | `mapped_column(BigInteger, nullable=False, default=0, server_default='0')` |
| `progress_updated_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |

#### `RecordingFile`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `session_id` | `uuid.UUID` | Không | `mapped_column(ForeignKey('recording_sessions.id'), nullable=False)` |
| `storage_key` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `thumbnail_key` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `file_size_bytes` | `int | None` | Có/không ghi rõ | `mapped_column(BigInteger)` |
| `duration_seconds` | `int | None` | Có/không ghi rõ | `mapped_column(Integer)` |
| `resolution` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `video_codec` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `audio_codec` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `format` | `str` | Không | `mapped_column(Text, nullable=False, default='mp4')` |
| `segment_count` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `checksum` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `state` | `str` | Không | `mapped_column(Text, nullable=False, default='active', server_default='active')` |
| `delete_progress_done` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `delete_progress_total` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `delete_error` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `deleted_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |

#### `Webhook`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `user_id` | `uuid.UUID` | Không | `mapped_column(ForeignKey('users.id'), nullable=False)` |
| `target_id` | `uuid.UUID | None` | Có/không ghi rõ | `mapped_column(ForeignKey('targets.id'))` |
| `url` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `event_types` | `list[str]` | Không | `mapped_column(JSON().with_variant(ARRAY(Text), 'postgresql'), nullable=False)` |
| `secret` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `is_enabled` | `bool` | Không | `mapped_column(Boolean, nullable=False, default=True)` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |

#### `TelegramObject`

| Field | Python type | Nullable | Mapping/constraint chính xác |
|---|---|---|---|
| `id` | `uuid.UUID` | Không | `mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)` |
| `storage_key` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `file_id` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `message_id` | `int | None` | Có/không ghi rõ | `mapped_column(BigInteger)` |
| `chat_id` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `size_bytes` | `int` | Không | `mapped_column(BigInteger, nullable=False, default=0, server_default='0')` |
| `sha256` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `content_type` | `str` | Không | `mapped_column(Text, nullable=False)` |
| `state` | `str` | Không | `mapped_column(Text, nullable=False, default='pending', server_default='pending')` |
| `attempts` | `int` | Không | `mapped_column(Integer, nullable=False, default=0, server_default='0')` |
| `last_error` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `file_path_cache` | `str | None` | Có/không ghi rõ | `mapped_column(Text)` |
| `file_path_expires_at` | `datetime | None` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True))` |
| `refcount` | `int` | Không | `mapped_column(Integer, nullable=False, default=1, server_default='1')` |
| `created_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now())` |
| `updated_at` | `datetime` | Có/không ghi rõ | `mapped_column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())` |

### Quan hệ chính
```mermaid
erDiagram
  Platform ||--o{ Target : has
  User ||--o{ UserTarget : owns
  Target ||--o{ UserTarget : watched_by
  Target ||--o{ RecordingSession : records
  RecordingSession ||--o{ RecordingFile : produces
  RecordingFile ||--o{ TelegramObject : segments
  User ||--o{ Webhook : configures
```

## 7. Realtime/WebSocket

- Không có WebSocket. SSE: `GET /api/v1/events/stream?token=<raw-api-key>`.
- Xác thực query token; sai trả 401. `Content-Type: text/event-stream`.
- SSE frame được tạo dưới dạng `data: <JSON>\n\n`; code không đặt trường SSE `event:` riêng.
- Snapshot lọc theo user ownership, gồm trạng thái session/recording đang xóa; broadcaster dùng heartbeat/snapshot polling.
- ⚠️ CẦN XÁC NHẬN — danh sách đầy đủ subtype JSON SSE không được khai báo bằng Pydantic/OpenAPI; cần contract test riêng nếu FE phân nhánh theo payload.

## 8. Upload/Download file

- Không có endpoint upload multipart/form-data.
- Download/playback/thumbnail đi qua recording routes; local có thể redirect sang `/media/{key}?exp=...&sig=...`, S3 trả presigned URL, Telegram proxy/cache segment.
- `/media/{key:path}` bắt buộc `exp`, `sig`; `dl=1` yêu cầu download; `p` điều khiển prefetch Telegram. Manifest HLS được rewrite để segment URL giữ signature.
- Export HLS có cả đồng bộ `/export`, job bất đồng bộ `/export-jobs`, và signed `/export-download`.
- MIME/Content-Disposition phụ thuộc nhánh `FileResponse`/manifest/segment; ⚠️ CẦN XÁC NHẬN với storage production và reverse proxy cho mọi định dạng.

## 9. Lưu ý & các mục cần xác nhận thêm

1. Base URL/hostname cho development, staging, production được cấu hình tại `.env` / Compose ingress.
2. CORS được xử lý same-origin qua Pingora Gateway / ingress; app không cài `CORSMiddleware`.
3. Contract JSON của một số endpoint hành động (đặc biệt export jobs, stop, playback/download/thumbnail và SSE) tham chiếu thêm qua runtime OpenAPI khi `ENV=development`.
4. Subtype payload SSE được phát qua `apps/api/sse_broadcaster.py` (`use-live-events.ts` ở frontend).
5. MIME/headers thực tế phụ thuộc từng storage backend và cache hit tại Pingora Gateway.
6. `frontend/openapi.json` và `frontend/src/lib/api-schema.gen.ts` đã được regenerate đồng bộ từ `apps.api.main:app`.
7. Phân quyền RBAC (`owner`/`admin`) đã được áp dụng qua `require_admin` cho các route quản trị (`users`, `nodes`, `proxies`, `webhooks`, `system`, `audit`).
8. Cấp/thu hồi API key thực hiện qua `apps.bootstrap` (`create-user`, `reset-key`).

### Kết quả tự rà soát

- Route decorator đếm từ code: **29**.
- Endpoint trong Quick Reference: **29**.
- Endpoint có mục chi tiết: **29**.
- Route ẩn OpenAPI: **4**.
- Tổng số mục/marker `⚠️ CẦN XÁC NHẬN`: **26**.
- Mỗi endpoint có JSON request, JSON success và bảng lỗi/JSON error template. Với response file/stream/redirect, JSON example ghi rõ đây không phải JSON payload.

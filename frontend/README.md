# StreamKeeper console (frontend)

Static SPA: React 19 + TanStack Router (file-based) + TanStack Query + Tailwind v4 + shadcn/ui.

## Kiến trúc & Clean DAG 0-cycle

Toàn bộ tầng frontend được tổ chức theo **DAG không chu trình (0 import cycles)**:

- `src/lib/api-error.ts`: `ApiError`, `describeApiError` (leaf module).
- `src/lib/query-client.ts`: registry `getGlobalQueryClient`, `registerCachePurger`, `purgeGlobalQueryCache`.
- `src/lib/api-client.ts`: HTTP client (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`), Auth0/API-key token attachment, re-export `ApiError`/`describeApiError`.
- `src/lib/repositories/*`: REST resource clients gọi live backend qua `api-client` (đã loại bỏ hoàn toàn mock layer).
- `src/lib/queries.ts`, `src/lib/playback-prefetch.ts`: query keys, hooks, cache invalidation & playback prefetch.
- `src/components/{nodes,recordings,targets,users}/*`: các modal/dialog/card tách riêng khỏi route files để giữ route gọn và chuẩn React Fast Refresh.

## Vì sao KHÔNG dùng TanStack Start (SSR)

Hạ tầng production của StreamKeeper chạy trên VPS gọn nhẹ, deploy bằng `docker/frontend.Dockerfile` + `docker/docker-compose.sqlite.yml`: build SPA ra `dist/` rồi nhúng vào container gateway **Rust Cloudflare Pingora** (tên service `caddy` trong Compose). Gateway vừa serve static nén sẵn (Brotli/gzip), vừa xác thực HMAC cho `/media` và reverse-proxy `/api` sang `api`.

## Biến môi trường

| Biến                | Dev                         | Prod                                |
| ------------------- | --------------------------- | ----------------------------------- |
| `VITE_API_BASE_URL` | `http://localhost:9000`     | `/` (same-origin qua Pingora Gateway) |
| `VITE_BACKEND_URL`  | target proxy của `vite dev` | không dùng                          |

`.env.production` được commit (không chứa secret) để build production luôn dùng same-origin `/` qua gateway.

## Đăng nhập

Console hỗ trợ 2 chế độ (Dual-Auth), tự động chọn theo biến `VITE_AUTH0_*`:

- **API key (mặc định / break-glass admin):** Trang `/login` cho nhập `sk_...`. Key lưu trong `localStorage` (`streamkeeper.api_key`) và gửi kèm `Authorization: Bearer <key>`. Tạo key bằng `python -m apps.bootstrap create-user <email>` ở backend.
- **Auth0 OIDC:** Bật khi khai báo `VITE_AUTH0_DOMAIN` và `VITE_AUTH0_CLIENT_ID` (lazy chunk). Xác thực qua JWT RS256 JWKS.

Khi nhận `401` từ backend, client xóa key/token đang lưu và redirect an toàn về `/login` (kiểm tra same-origin tránh open redirect).

## Lệnh kiểm thử & Build

```sh
npm ci
cp .env.example .env
npm run dev          # http://localhost:5173
npm run typecheck    # tsc --noEmit
npm run lint         # eslint . (0 errors / 0 warnings)
npm run test         # regression tests (i18n retry, overview chart & log filter)
npm run build        # -> dist/
node scripts/audit-dependencies.mjs
```

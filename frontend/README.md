# StreamKeeper console (frontend)

Static SPA: React 19 + TanStack Router (file-based) + TanStack Query + Tailwind v4 + shadcn/ui.

## Vi sao KHONG dung TanStack Start (SSR)

Ban goc tu Lovable la mot app TanStack Start (SSR + nitro, target cloudflare).
Ha tang production cua StreamKeeper la 1 VPS ~1GB RAM, deploy bang
`docker/frontend.Dockerfile`: build ra `dist/` roi nhet vao image Caddy, Caddy
vua serve static vua reverse-proxy `/api` va `/media` sang container `api`.
Giu SSR se can them mot container Node chay 24/7 (them RAM, them healthcheck,
phai sua compose + Caddyfile + deploy.yml). App nay khong dung server function
nao ngoai route `sitemap.xml`, nen build static la lua chon dung.

Nhung gi da doi so voi ban zip:

- Them `index.html` + `src/main.tsx` (entry SPA), bo `src/server.ts`,
  `src/start.ts`, `src/lib/error-capture.ts`, `src/lib/error-page.ts`.
- `src/routes/__root.tsx`: bo `shellComponent` / `HeadContent` / `Scripts` /
  `styles.css?url`; the va font chuyen sang `index.html`, CSS import trong
  `main.tsx`.
- `src/routes/sitemap[.]xml.ts` (server handler) -> file tinh `public/sitemap.xml`.
- `vite.config.ts`: thay `@lovable.dev/vite-tanstack-config` bang cau hinh Vite
  thuan (`tanstackRouter` + `react` + `tailwindcss`), alias `@ -> src`, proxy dev
  sang backend, chunk splitting.
- `src/lib/api-client.ts`: `VITE_API_BASE_URL=/` (hoac `same-origin`) duoc hieu la
  "cung origin" thay vi "chua cau hinh".

`package.json` / `package-lock.json` GIU NGUYEN de `npm ci` trong Docker khong
bao gio lech lockfile. Vai package chi con dung cho SSR (`@tanstack/react-start`,
`nitro`, `@lovable.dev/vite-tanstack-config`) van nam trong devDeps/deps nhung
khong duoc import - go chung sau nay phai chay `npm install` de sinh lai lock.

## Bien moi truong

| Bien                | Dev                         | Prod                        |
| ------------------- | --------------------------- | --------------------------- |
| `VITE_API_BASE_URL` | `http://localhost:8000`     | `/` (same-origin qua Caddy) |
| `VITE_USE_MOCK_API` | `true`                      | `false`                     |
| `VITE_BACKEND_URL`  | target proxy cua `vite dev` | khong dung                  |

`.env.production` duoc commit (khong chua secret) va `vite.config.ts` con ep
gia tri mac dinh khi build o mode production, nen bundle production khong the
vo tinh tro ve `localhost` hay bat mock data.

## Dang nhap

Console ho tro 2 che do, tu dong chon theo bien `VITE_AUTH0_*`:

- **API key (mac dinh / 1 nguoi dung):** khong can Auth0. Trang `/login` co o
  nhap `sk_...`. Key duoc luu trong `localStorage` (khoa `streamkeeper.api_key`)
  va gui lam `Authorization: Bearer <key>`. Dang xuat xoa key nay. Tao key bang
  `python -m apps.bootstrap create-user <email>` o backend.
- **Auth0 OIDC:** bat khi khai bao `VITE_AUTH0_DOMAIN` va `VITE_AUTH0_CLIENT_ID`.
  Ma Auth0 van duoc giu trong tree nhung se khong bao gio chay khi cac bien nay
  trong (dormant), de co the bat lai sau nay.

Khi nhan 401 tu backend, client xoa ca key da luu de tranh vong lap redirect.

## Lenh

```sh
npm ci
cp .env.example .env
npm run dev      # http://localhost:5173
npm run build    # -> dist/
npm run lint
```

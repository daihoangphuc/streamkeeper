# StreamKeeper Dashboard (frontend)

A production-quality dashboard for the StreamKeeper live-recording backend:
watch TikTok creators' live status, browse and play back finished recordings,
and manage notification webhooks.

- **Vite 8 + React 19 + TypeScript** (SPA, behind auth, deploys as static files)
- **TanStack Router** (file-based), **TanStack Query**, **TanStack Table**
- **Orval** generated API client (TanStack Query hooks + Zod) from the live `openapi.json`
- **shadcn/ui** on **Tailwind CSS v4** (Radix primitives), **lucide-react**
- **Vidstack** player, **Recharts**, **Zustand** (UI-only state)
- **react-hook-form + Zod**, **Vitest + Testing Library + MSW**, **Playwright + axe**
- Real-time via **Server-Sent Events** (native `EventSource`), not WebSocket

## Prerequisites

This machine had **no network access**, so dependencies were **not** installed and
the app was **not** built or type-checked here. You need Node 20+ and network
access to install and generate the API client.

## Build & run

```bash
cp .env.example .env          # point VITE_BACKEND_URL at your running backend
npm install
npm run generate:api          # Orval -> src/api/generated (REQUIRED before build)
npm run routes:gen            # optional; the Vite plugin also generates routes on dev/build
npm run dev                   # http://localhost:5173  (proxies /api, /media, /openapi.json)
# or
npm run build && npm run preview
```

### Codegen is required first

`src/api/generated/` and `src/routeTree.gen.ts` are **generated** (gitignored) and
do **not** exist until you run codegen. Until then, TypeScript will report missing
modules under `@/api/endpoints` and `./routeTree.gen`. This is expected.

- `npm run generate:api` reads `<VITE_BACKEND_URL>/openapi.json` and writes the
  Orval client + Zod schemas. Re-run it any time the backend changes.
- **Never hand-edit** anything under `src/api/generated/`.
- The whole app imports the generated code through exactly two adapter files so
  there is one place to adjust if Orval's output layout ever changes:
  - `src/api/endpoints.ts` (hooks + model types)
  - `src/api/schemas.ts` (Zod schemas, used by forms)

## Tests

```bash
npm run test        # Vitest unit/component (MSW mocks the API)
npm run e2e         # Playwright smoke + axe on the login screen
```

`src/lib/format.test.ts` runs without codegen. Component tests that import feature
code require `npm run generate:api` first (they exercise the real generated client
through MSW).

## Backend changes (scope)

Per the task's backend boundary, the only backend change is **one new, additive,
self-contained route**: `apps/api/routers/events.py` implementing
`GET /api/v1/events/stream` (SSE), wired into `apps/api/main.py` only at the
routing layer. Nothing else under `apps/`, `packages/`, or `docker/` was touched.
The legacy Vite frontend that shipped in the repo was moved to `frontend/legacy/`.

### Notable discrepancies vs. the brief (live behavior wins)

1. **`openapi.json` was derived from the backend source**, not fetched over HTTP,
   because this environment has no network and the backend cannot run here. It
   mirrors the real routers/schemas; regenerate against the live server before
   shipping to be 100% certain.
2. **SSE transport:** the backend has no Redis pub/sub channel today (live events
   only leave via HTTP webhooks), so the additive stream route derives events by
   polling + diffing the DB. The event **shapes** match the brief's \u00a76 exactly,
   so the frontend hook is unchanged if a pub/sub channel is added later.
   `EventSource` can't send an `Authorization` header, so the API key is passed as
   `?token=` and the route authenticates on it.
3. **Cache invalidation:** Orval keys queries by request path (e.g.
   `["/api/v1/targets"]`), not the literal `["targets"]` keys in \u00a76's snippet, so
   `useEventStream` invalidates by path-substring predicate (documented in the file).
4. **Recordings filters:** the API only supports a `target_id` filter server-side
   and `RecordingOut` exposes no platform/status fields, so the platform/status
   filters from \u00a74 are omitted; target + date-range filtering is implemented
   (date range client-side). All filter state lives in the URL.
5. **API key storage:** kept in memory + `sessionStorage` (per-tab), never
   `localStorage`; residual XSS exposure is documented in `src/store/auth.ts`.

## Project structure

```
src/
  routes/            # TanStack Router file-based routes
  api/               # client.ts (auth/error), endpoints.ts + schemas.ts (adapters), generated/
  features/          # feature-sliced: targets, recordings, overview, webhooks, realtime
  components/ui/      # shadcn/ui primitives (owned code)
  components/layout/  # AppShell, Sidebar, TopBar, CommandPalette
  components/shared/  # StatusBadge, LiveDot, VideoPlayer, state components
  lib/  store/  styles/
```

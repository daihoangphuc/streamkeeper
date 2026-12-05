# StreamKeeper

Multi-platform live-stream auto-recorder with a **TikTok-first** backend. The
current production stack records HLS and stores it in Telegram, with SQLite WAL,
a React dashboard and a documented REST API. Local and S3 storage adapters are
also available in code. Adding a platform uses one adapter module + one
`platforms` row (see `ADAPTER_GUIDE.md`).

> **Production deployment:** the stack is
> `docker/docker-compose.sqlite.yml` + `docker-compose.sqlite.prod.yml` —
> **SQLite (WAL) + Telegram cold storage + ONE unified worker** that runs the
> poller, recorder, post-process and maintenance loops in a single process,
> plus optional remote Edge Worker nodes.

The API and the small status page are bilingual: **English / Vietnamese**,
selectable per request via `?lang=en` / `?lang=vi`, the `Accept-Language`
header, or the `DEFAULT_LANGUAGE` env var.

## Architecture

```mermaid
flowchart LR
  Client["API consumer / Dashboard"] --> Gateway["Pingora Edge Gateway (Rust) / SPA"]
  Gateway -->|REST + Google OIDC/API key + SSE| API["API (FastAPI)"]
  API --> DB[(SQLite WAL)]
  Poller["Live poller"] -->|check_live via adapters| Platform["Platform webcast API"]
  Poller --> DB
  DB -->|session claim| RW["Unified worker"]
  RW -->|spawn + supervise| FF["FFmpeg"]
  FF -->|pull FLV / HLS| Platform
  RW -->|HLS segments| Scratch[(scratch volume)]
  RW -->|chunked upload| TG["Telegram archive"]
  Gateway -->|HMAC verify + cache hit| Cache[(tg_cache volume)]
  TG -->|cache miss| API
  RW --> DB
```

Production services (in `docker/docker-compose.sqlite.yml`):

1. **API** (`apps/api`) - stateless CRUD, SSE event fan-out, runtime error tracking & Dual-Auth (Google OIDC RS256 JWKS + API key).
2. **Unified Worker** (`apps/worker/main.py`) - runs poller, recorder, postprocess, retention, backup, alerting and reconciliation loops in one async process.
3. **Local Bot API Server** - handles large Telegram files internally (no host port exposed) and shares its data volume with playback.
4. **Pingora Gateway** (`caddy` service, `gateway/`) - non-root Rust HTTP edge gateway serving precompressed SPA assets, verifying media HMAC-SHA256 in-process, and streaming cached Range bytes straight off disk.

## Quick start (SQLite + Telegram)

```bash
# Create docker/.env with SECRET_KEY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
docker compose -f docker/docker-compose.sqlite.yml up -d --build

# create a user + API key (printed once) -- stack phải đang chạy (sau `up -d`)
docker compose -f docker/docker-compose.sqlite.yml exec api python -m apps.bootstrap create-user you@example.com

# add a TikTok target
curl -X POST localhost:8080/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

Dashboard: `http://localhost:8080/`. The production environment disables
`/docs`, `/redoc` and `/openapi.json`; they are available only in development.
For VPS deployment, use the CI workflow and both base + production compose
files; the VPS pulls prebuilt images and never builds from source.

## API surface (v1)

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/v1/targets` | add a target |
| GET | `/api/v1/targets` | list your targets |
| GET | `/api/v1/targets/{id}` | per-target status (live?, last checked) |
| PATCH | `/api/v1/targets/{id}` | enable/disable, quality, check interval |
| DELETE | `/api/v1/targets/{id}` | stop watching |
| GET | `/api/v1/targets/{id}/sessions` | recording sessions |
| GET | `/api/v1/sessions/{id}` | session detail |
| GET | `/api/v1/recordings` | list (filters + pagination) |
| GET | `/api/v1/recordings/{id}` | recording detail |
| GET | `/api/v1/recordings/{id}/download` | file: 302 or URL JSON; HLS: 409, create an export job |
| DELETE | `/api/v1/recordings/{id}` | delete recording |
| POST/GET/DELETE | `/api/v1/webhooks` | webhook management |
| GET | `/api/v1/platforms` | registered platforms |
| GET | `/healthz` `/readyz` `/metrics` | ops |

User routes require `Authorization: Bearer <api-key>`; edge node routes use
individual node tokens and media uses short-lived signed URLs.

## Language switching (EN/VI)

- Messages live in `locales/en.json` and `locales/vi.json`.
- `packages/core/i18n.py` resolves the language and formats messages.
- Middleware sets the language per request; responses include `Content-Language`.
- Add a language by dropping in `locales/<code>.json` and extending `SUPPORTED`.

## Tests

`tests/` are network-free and use a temporary SQLite database:

```bash
uv sync --locked --extra dev
uv run --locked pytest
```

## Assumptions & production defaults

- **Auth & RBAC**: Dual-Auth supporting Google OIDC RS256 JWKS ID tokens and SHA-256 hashed
  API keys (`sk_...`), with role-based admin checks (`owner`/`admin`) and ownership
  scoping via `user_targets`.
- **Modular layout**: shared network/SSRF (`packages/core/net.py`), time
  (`packages/core/timeutil.py`), and crypto/masking (`packages/core/security.py`)
  utilities; decomposed API services (`target_service`, `sse_broadcaster`,
  `export_engine`, `runtime_probes`); chunking logic in
  `packages/storage/telegram_splitter.py`; and a standalone 8-module
  `apps/edge_worker/` agent (`config`, `telemetry`, `tiktok_resolver`, `retained`,
  `exporter`, `recorder`, `node`, `main`) with zero DB/master-settings coupling.
- **Storage**: production uses Telegram as cold storage and a bounded local
  playback cache. Local and S3-compatible adapters remain available in code.
- **Recorder scale**: one unified worker is the default for the 1 CPU / 1 GB
  production host. Optional edge nodes use scoped node credentials and upload
  through the node API.
- **TikTok access** is isolated behind `packages/adapters/tiktok/` with a
  config-driven fallback chain (`OwnScraperStrategy` -> optional
  `ManagedProviderStrategy`) and a per-target circuit breaker. It is best-effort and
  expected to need maintenance; configure `TIKTOK_MANAGED_API_PROVIDER` to delegate
  signing.
- The bundled **dummy** adapter lets you exercise the full pipeline offline.

## Guardrails honored

- SQLite WAL + Telegram + a unified worker are the documented production stack;
  PostgreSQL/Redis topology is legacy/development code.
- Recording is a supervised process with DB heartbeat + orphan recovery, not a
  Celery/ARQ task.
- FFmpeg is always invoked with an argument list, never `shell=True`.
- No secrets in code - everything via env.
- Production writes HLS segments and uploads them incrementally; finalize builds
  the VOD manifest and playback assets.
- Stream URLs are treated as short-lived/signed and re-resolved per segment.
- A stream-flowing ffprobe check runs before committing to a recording.

See `NOTICE.md` for the legal/ToS note and `ADAPTER_GUIDE.md` to add a platform.

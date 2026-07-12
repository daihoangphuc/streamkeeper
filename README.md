# StreamKeeper

Multi-platform live-stream auto-recorder with a **TikTok-first** backend. Add a
creator by username; when they go live it is recorded end-to-end to a seekable
MP4 with a thumbnail and metadata, stored in S3-compatible object storage, and
exposed through a documented REST API. Adding a second platform is one adapter
module + one `platforms` row (see `ADAPTER_GUIDE.md`).

The API and the small status page are bilingual: **English / Vietnamese**,
selectable per request via `?lang=en` / `?lang=vi`, the `Accept-Language`
header, or the `DEFAULT_LANGUAGE` env var.

## Architecture

```mermaid
flowchart LR
  Client["API consumer / Swagger UI"] -->|REST + API key| API["API (FastAPI)"]
  API --> DB[(PostgreSQL)]
  Poller["Live poller"] -->|check_live via adapters| Platform["Platform webcast API"]
  Poller --> DB
  DB -->|"SELECT ... FOR UPDATE SKIP LOCKED"| RW["Recorder workers"]
  RW -->|spawn + supervise| FF["FFmpeg"]
  FF -->|pull FLV / HLS| Platform
  RW -->|.mkv segments| Scratch[(scratch disk)]
  RW -->|ARQ enqueue| Redis[(Redis)]
  Redis --> PP["Post-process workers (ARQ)"]
  Scratch --> PP
  PP -->|concat + remux + thumb + probe + upload| S3[(S3: Garage / R2 / B2)]
  PP --> DB
  PP -->|webhook| Notify["Webhook / Telegram / Discord"]
```

Five independently-deployable components (all in `docker/docker-compose.yml`):

1. **API** (`apps/api`) - stateless CRUD + API-key auth, no platform logic.
2. **Poller** (`apps/poller`) - bounded-concurrency live checks; opens a pending
   session on an offline->live transition.
3. **Recorder workers** (`apps/recorder_worker`) - claim sessions with
   `SKIP LOCKED`, supervise FFmpeg, heartbeat, continue segments on URL expiry,
   recover orphans on boot. Deliberately **not** a queue job.
4. **Post-process workers** (`apps/postprocess_worker`) - ARQ jobs: concat /
   remux (`+faststart`) / thumbnail / ffprobe / upload / notify / retention.
5. **Adapters** (`packages/adapters`) - all platform-specific knowledge.

## Quick start

```bash
cp .env.example .env            # fill SECRET_KEY, S3 keys, etc.
cd docker
docker compose up -d --build    # postgres, redis, garage, migrate, api, poller,
                                # 2x recorder-worker, postprocess-worker, caddy

# Or dont use cache
docker compose build --no-cache && docker compose up -d                                

# create a user + API key (printed once) -- stack phải đang chạy (sau `up -d`)
docker compose exec api python -m apps.bootstrap create-user you@example.com

# add a TikTok target
curl -X POST localhost/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"platform":"tiktok","username":"someone"}'
```

Interactive API docs: `http://localhost/docs`. Localized status page:
`http://localhost/?lang=vi`.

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
| GET | `/api/v1/recordings/{id}/download` | 302 -> presigned URL |
| DELETE | `/api/v1/recordings/{id}` | delete recording |
| POST/GET/DELETE | `/api/v1/webhooks` | webhook management |
| GET | `/api/v1/platforms` | registered platforms |
| GET | `/healthz` `/readyz` `/metrics` | ops |

All mutating routes require `Authorization: Bearer <api-key>`.

## Language switching (EN/VI)

- Messages live in `locales/en.json` and `locales/vi.json`.
- `packages/core/i18n.py` resolves the language and formats messages.
- Middleware sets the language per request; responses include `Content-Language`.
- Add a language by dropping in `locales/<code>.json` and extending `SUPPORTED`.

## Tests

`tests/` are network-free and DB-free (i18n, adapter registry, dummy adapter):

```bash
pip install -e '.[dev]'
pytest
```

## Assumptions & production defaults

- **Auth**: API keys (SHA-256 hashed at rest); the schema is multi-tenant-ready
  (`users`, `user_targets`) though v1 usage may be single-tenant. JWT can be
  layered on without schema changes.
- **Storage**: Garage by default (self-hosted, S3-compatible). Swap the `S3_*`
  env vars for Cloudflare R2 / Backblaze B2 with no code change.
- **Recorder scale-out**: recorder workers share a `scratch` volume in the
  bundled compose file so any worker can finalize/recover a session; in a
  multi-host deployment give each host its own scratch and orphan recovery keys
  off the local segments as described in the spec.
- **TikTok access** is isolated behind `packages/adapters/tiktok/` with a
  config-driven fallback chain (own scraper -> alt strategy -> optional managed
  provider) and a per-target circuit breaker. It is best-effort and expected to
  need maintenance; flip `TIKTOK_MANAGED_API_PROVIDER` to delegate signing.
- The bundled **dummy** adapter lets you exercise the full pipeline offline.

## Guardrails honored

- Not MinIO (archived 2026) - Garage / R2 / B2 instead.
- Recording is a supervised process with DB heartbeat + orphan recovery, not a
  Celery/ARQ task.
- FFmpeg is always invoked with an argument list, never `shell=True`.
- No secrets in code - everything via env.
- Live writes go to `.mkv`; the seekable `.mp4` is produced only at finalize.
- Stream URLs are treated as short-lived/signed and re-resolved per segment.
- A stream-flowing ffprobe check runs before committing to a recording.

See `NOTICE.md` for the legal/ToS note and `ADAPTER_GUIDE.md` to add a platform.

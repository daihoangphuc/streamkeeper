# Production checks: Master and edge workers

Run Master commands from `~/streamkeeper` on the Master VPS. Run the edge commands on the specific VPS that hosts that worker; the Master only accepts pull requests and cannot stop a remote edge container.

## Diagnose slow recording playback

For a slow first play or seek, compare one recording with a cold cache and
again after the requested segments have been loaded. In browser DevTools, inspect
the `.m3u8` request and the requested `seg_*.ts` response. The
`X-StreamKeeper-Media-Source` response header identifies `local-cache`,
`origin-volume`, or `origin-fetch`; Pingora gateway (`caddy` service) cache hits are served directly
from disk and do not pass through the API. The player also writes
`[streamkeeper.playback] first-frame` and `seek-frame` timing records to the
browser console.

On the Master, inspect the structured worker/API logs for
`playback.cache_fill_complete`. It reports the segment key, source
(`local_bot_api` or `telegram_http`), bytes and fetch duration. Existing
`telegram.cache_eviction` entries indicate when the bounded hot cache is
removing old files. Never print the full environment or bot token while checking
the effective `TELEGRAM_API_BASE` value.

`TELEGRAM_CACHE_MAX_GB` can raise or lower the hot-cache ceiling without a code
build (default 20 GiB). Set it only within the VPS's free disk budget; the cache
is disposable, but a limit larger than available disk can still fill the volume.
After a Telegram HLS recording finalizes, the worker prewarms its opening window
into `tg_cache` through the bounded warm path (up to 60 segments or 60% of the
cache budget) so first playback hits disk; set
`TELEGRAM_POST_FINALIZE_PREWARM=false` to disable that background copy. Playback
look-ahead defaults to three segments to cover the player's 12–24 second buffer
without pulling six segments ahead on every cache miss.

## Local Bot API volume growth (tg_bot_api_data)

The local Bot API stores every uploaded segment as a real file under
`TELEGRAM_BOT_API_DATA_DIR` (`/var/lib/telegram-bot-api`). Deleting a Telegram
message does **not** remove that file, so the volume grows over time. A GC loop
in the worker (`apps/postprocess_worker/botapi_gc.py`) handles this. It is
**dry-run by default** and only considers a file collectible when every
`TelegramObject` referencing it is `deleted`, no live row shares its `file_id`,
the path resolves inside the data dir, and both the file mtime and the newest
deletion are older than `retention_days` (7). Each candidate is logged as
`telegram.botapi_gc_candidate`; the pass ends with `telegram.botapi_gc_complete`.

To enable actual deletion (after reviewing a dry-run pass in the logs):

```
TELEGRAM_BOT_API_GC_ENABLED=true
```

in the backend environment (`ENV_BACKEND` secret), then let the worker restart
on deploy. The loop re-runs every `TELEGRAM_BOT_API_GC_INTERVAL_SECONDS`
(default 3600) and once at startup. Keep `retention_days` as the grace period:
lowering it makes both recording deletion and file collection more aggressive.
Never remove the volume itself — `file_id` values point at these files and
playback on a cache miss reads them directly.

The Compose default remains `https://api.telegram.org` to avoid silently
migrating a live bot during deploy. The local Bot API container is useful for
local file paths only when API and worker use `http://telegram-bot-api:8081`.
Before switching a production bot, verify old recording `file_id` lookups and a
new upload in a controlled environment. Schedule the cloud-to-local Bot API
`logOut` and endpoint change together; Telegram requires logging out from the
cloud server before starting the local server. Keep the previous API base for
rollback, noting Telegram's documented 10-minute wait before returning to the
cloud API ([Bot API `logOut`](https://core.telegram.org/bots/api#logout)).

Do not add a CDN unless cold/warm measurements show that local cache misses or
VPS egress remain the bottleneck after this check. Any CDN cache policy must
preserve media signature validation.

## Check Master migration and worker authentication

```bash
cd ~/streamkeeper
COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
$COMPOSE ps
$COMPOSE exec -T api alembic current
$COMPOSE logs --since=10m api | grep -E 'node_register_unauthorized|node_auth_unauthorized|edge_node.request'
```

Healthy edge workers produce `edge_node.request` events for heartbeat/job requests. Repeated `node_register_unauthorized` means that edge container still has a rejected token. Find the host from the `node_name`, then inspect that host as below. The deploy workflow now fails and rolls back if migration or service startup fails; a healthy API alone is no longer treated as a successful deploy.

## Stop a rejected or retired edge worker

Run on the VPS that owns the edge worker, not on Master:

```bash
docker inspect streamkeeper-edge --format '{{range .Config.Env}}{{println .}}{{end}}' | grep -E '^(NODE_NAME|MASTER_API_URL)='
```

If `NODE_NAME` is the rejected worker and you are retiring it, wait until its active recording and any footage you need have been uploaded, then stop and remove only that worker container:

```bash
docker rm -f streamkeeper-edge
```

If you still need the worker, rotate its token in `/nodes` and run the generated launch command on this VPS. Keep the Watchtower container; it is separate from the edge worker.

## Scratch reconciliation warnings

`telegram.reconcile.scratch_lost` means an upload retry record exists but its local scratch file is gone. The affected object is marked failed and is no longer retried or warned about every 15 minutes. This cannot recreate missing local footage. Do not remove an edge container while it still holds footage you need; previously emitted log lines remain in Docker's retained log history until normal log rotation.

## SQLite backups & restore

Master logs `backup.success` when the database snapshot passes `PRAGMA quick_check`, is compressed, and is uploaded. New objects are named `backups/streamkeeper-<timestamp>.db.gz`.

To verify and atomically restore a backup (cleaning stale WAL/SHM sidecars):

```bash
$COMPOSE stop --timeout 120 api worker
$COMPOSE run --rm --no-deps --user 0:0 api \
  python -m apps.bootstrap restore-backup /data/streamkeeper/backups/streamkeeper-<timestamp>.db.gz
$COMPOSE up -d --no-deps --wait api
$COMPOSE up -d --no-deps --wait worker telegram-bot-api caddy
```

See [`../docs/RUNBOOK.md`](../docs/RUNBOOK.md) for complete incident response, rollback, and on-call SOPs.

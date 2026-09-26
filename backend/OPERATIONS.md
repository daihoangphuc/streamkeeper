# Production checks: Master and edge workers

Run Master commands from `~/streamkeeper` on the Master VPS. Run the edge commands on the specific VPS that hosts that worker; the Master only accepts pull requests and cannot stop a remote edge container.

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

## SQLite backups

Master logs `backup.success` when the database snapshot is compressed and uploaded. New objects are named `backups/streamkeeper-<timestamp>.db.gz`; decompress a downloaded backup before opening it with SQLite:

```bash
gzip -dc streamkeeper-<timestamp>.db.gz > streamkeeper-restored.db
```

Keep the compressed file unchanged as the recovery copy. The upload guard applies to the compressed file size, so a database larger than 18 MiB can still be backed up when its compressed snapshot fits the Telegram download limit.

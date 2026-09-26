# Migrating existing edge nodes to individual tokens

## What changes at deployment

After the Master is upgraded and restarted, all operational requests authenticated only with the former `EDGE_NODE_AUTH_SECRET` or a user API key are rejected with HTTP 401 (`Invalid node auth token`). Existing `worker_nodes` rows and `auth_token_hash` values are retained, but that legacy column is ignored. Nodes will stop heartbeating and claiming jobs; `/nodes` will show them offline after the heartbeat timeout. The edge worker logs request failures and retries; it does not delete its scratch footage just because authentication failed. There is no dual-auth preparation window: the old Master cannot provision the new `edge_node_tokens` credentials, and the new Master refuses legacy operational credentials. Expect a brief interruption while upgrading and reconfiguring each worker.

## Upgrade and issue a token

Back up the production database first. From the repository root on the production host, with its production `.env` and new backend image available, apply the migration before restarting the API:

```sh
docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml run --rm --no-deps api alembic upgrade head
```

Then use the admin UI at `/nodes` and choose **Provision node** for each existing node name (or issue a distinct new name and retire the old node). The response displays the token once. Do not put it in logs, shell history, or tickets. There is no supported CLI command that safely prints an existing token; lost tokens must be rotated in the UI.

Alternatively, provision through the authenticated API. Replace the URL and bearer value, and save the returned `worker_token` securely; it cannot be retrieved later:

```sh
curl --fail-with-body -X POST 'https://MASTER.example.com/api/v1/nodes/provision' \
  -H 'Authorization: Bearer ADMIN_API_KEY' -H 'Content-Type: application/json' \
  -d '{"node_name":"edge-sg-01","region":"sg","max_slots":5}'
```

Provision creates a new node; for an existing node use the UI's **Rotate token** action so the existing node record is retained. Rotation revokes its prior credentials immediately.

## Restart each edge worker

Recreate the worker container with the one-time token from provisioning/rotation. Preserve the existing image, volume mounts, resource limits, and other environment values used by that node. The entry point is `python -m apps.edge_worker.main`; use the same backend image repository and tag configured by `IMAGE_REPO` and `IMAGE_TAG` in the production `.env`.

```sh
docker run -d --name streamkeeper-edge --restart unless-stopped \
  -e MASTER_API_URL='https://MASTER.example.com' \
  -e NODE_NAME='edge-sg-01' -e NODE_REGION='sg' \
  -e WORKER_AUTH_TOKEN='PASTE_ONE_TIME_TOKEN' \
  IMAGE_REPO/streamkeeper-backend:IMAGE_TAG \
  python -m apps.edge_worker.main
```

Replace `IMAGE_REPO/streamkeeper-backend:IMAGE_TAG` with the fully resolved image reference used by the production deployment. Avoid passing the token in a shared terminal session. Verify that the node returns online in `/nodes`, then confirm heartbeat and job claims in Master logs before moving to the next VPS.

## If a node is missed

It cannot heartbeat or claim new jobs until a valid token is configured. Existing completed recordings and database rows are not deleted by authentication failure. Work already in progress may fail or be reassigned through the normal stale-worker/failover path; local unuploaded scratch footage remains on the edge volume unless an operator removes that volume. Once the node token is provisioned or rotated and the worker is restarted, it can resume normal operation.

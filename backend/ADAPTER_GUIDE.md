# Adapter Guide - adding a second platform

StreamKeeper is architected so a new platform requires **only three things** and
**zero changes** to the poller, recorder worker, database core, or API layer
(spec FR14 / section 5). This guide proves it with the bundled `dummy` adapter.

## The contract

Every platform implements `PlatformAdapter` (see `packages/adapters/base.py`):

```python
class PlatformAdapter(Protocol):
    platform_code: str
    async def resolve_target(self, username: str) -> ResolvedTarget: ...
    async def check_live(self, target: ResolvedTarget) -> LiveStatus: ...
    async def get_stream_renditions(self, target: ResolvedTarget) -> list[StreamRendition]: ...
    async def bulk_check_live(self, targets: list[ResolvedTarget]) -> dict[str, LiveStatus]: ...
```

Inherit `BaseAdapter` to get a bounded-concurrency `bulk_check_live` for free;
override it only if the platform has a real batch endpoint.

## Step 1 - write the adapter module

Create `packages/adapters/<platform>/adapter.py`. Everything platform-specific
(HTTP, parsing, signing, anti-bot) lives inside this package and nowhere else.
The bundled example is `packages/adapters/dummy/adapter.py`:

```python
class DummyAdapter(BaseAdapter):
    platform_code = "dummy"

    async def resolve_target(self, username):
        u = username.lstrip("@")
        return ResolvedTarget(platform_code=self.platform_code, external_username=u,
                              external_user_id=f"dummy-{u}", room_id=f"room-{u}")

    async def check_live(self, target):
        live = target.external_username.endswith("_live")
        return LiveStatus(is_live=live, room_id=target.room_id)

    async def get_stream_renditions(self, target):
        return [StreamRendition(quality="source", protocol="hls", url="https://.../x36xhzz.m3u8")]
```

## Step 2 - add one registry entry (a `platforms` row)

The registry is populated at startup from the `platforms` table; the
`adapter_class` column holds the dotted import path. Insert one row:

```sql
INSERT INTO platforms (code, display_name, adapter_class)
VALUES ('dummy', 'Dummy', 'packages.adapters.dummy.adapter.DummyAdapter');
```

(That is the "one registry entry + one platforms row" from FR14 - they are the
same row. `AdapterRegistry.from_rows` imports the class by its dotted path.)

## Step 3 - use it

```bash
curl -X POST localhost/api/v1/targets \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"platform": "dummy", "username": "demo_live"}'
```

The poller now checks `demo_live` through `DummyAdapter`, sees it "live", opens a
recording session, and the recorder + post-processing pipeline runs unchanged.

## Proof of isolation

- `tests/test_adapter_registry.py` builds the registry from a dotted path and
  asserts the instance satisfies the `PlatformAdapter` protocol.
- `tests/test_dummy_adapter.py` exercises the full adapter surface with no
  network and no database.
- No file under `apps/` imports any concrete adapter - they only touch the
  registry and the `PlatformAdapter` interface.

## Edge worker node credentials and traffic

The `/nodes` console provisions a `WorkerNode` and issues a random credential
for that node. The plaintext token is returned once; only its SHA-256 hash,
node ID, worker scopes, creation/expiry, revocation, and last-use times are
stored in `edge_node_tokens`. Tokens expire after 90 days. Admins can rotate a
token (the old token is revoked in the same operation) or revoke every token
for a node from the console. Rotation requires updating the worker's
`WORKER_AUTH_TOKEN` and restarting it.

The worker uses `x-node-auth` to call only the worker API:
`POST /api/v1/nodes/register`, `/heartbeat`, `/claim-job`, `/refresh-stream`,
`/report-progress`, `/upload-segment`, `/upload-manifest`, `/finish-job`,
`/claim-export-job`, `/report-export-progress`, `/upload-export-file`, and
`/fail-export-job`. The worker uses only its individual token;
`EDGE_NODE_AUTH_SECRET`, `EDGE_NODE_ALLOW_OPEN_REGISTRATION`, and user API
keys do not authenticate worker registration or operations. A previously
registered legacy node must be rotated by an administrator and reconfigured
with its individual token. This is an intentional breaking change: old
shared-secret/API-key worker authentication and open registration no longer
work, preventing one node credential from authenticating the fleet.
The old node column `worker_nodes.auth_token_hash`, when present on an older
database, is retained and ignored.

All node API operations derive identity from the credential, not the submitted
`node_name`. Session mutations and uploads check that the session belongs to
that node. Admin list/detail/configuration/provision/revoke/rotate routes still
require an owner/admin user credential. Upload endpoints enforce size and
content signatures before storage; uploaded bytes are treated as data only.

Traffic is pull-only: the edge worker initiates HTTPS requests to Master for
registration, heartbeats, job claims, progress, and uploads. Master does not
connect to an edge node's address or listen for worker commands. Watchtower
uses the Docker socket of the edge host where it runs; never mount a Master
host socket, Master volume, or Master SSH key into an edge host/container.

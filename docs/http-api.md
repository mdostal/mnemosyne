# MnemosyneClient HTTP API

A thin REST wrapper around [`MnemosyneClient`](../lib/mnemosyne/client.ts) for
external, non-TypeScript consumers (CLI tools, non-TS agents). Every request
is a straight pass-through to the client library — this service does
transport only, no memory logic of its own.

Story: `s2-03-http-service` (epic: `mnemosyne-operational-slice-2`).

> **Served by `src/server.mjs` under `/client` (PANT-2174, resolves #61).**
> `src/server.mjs` (`:8477` by default) is the production service wrapping
> the swarm-memory/Qdrant engine. This API (`lib/mnemosyne/server.ts`) wraps
> the newer `MnemosyneClient` (code-graph/vector/file routing). It used to be
> a second process on `:3141`; it is now mounted on the same port, so every
> route below is `/client/<route>` (e.g. `GET /client/health`).

## Run

```bash
bin/mnemosyne                         # http://127.0.0.1:8477/client/*
bin/mnemosyne --home ~/mnemo/a --port 0   # see SERVICE.md "Instances"
```

- The port and bind host are the service's own (`--port` / `MNEMOSYNE_PORT`,
  `--host` / `MNEMOSYNE_HOST`).
- `MNEMOSYNE_ROOT_DIR` — directory the file layer searches (default `process.cwd()`).
- Auth is the service's: reads need the API token when one is set
  (`MNEMOSYNE_API_TOKEN`), and `POST /client/*` goes through the same write
  gate as every other write route (`MNEMOSYNE_ADMIN_TOKEN`, or loopback when
  it is unset).
- When the TypeScript runtime (`tsx`) isn't available, as in the desktop app
  bundle, `/client/*` answers `503`.

**Deprecated:** `npm run start:client-api` / `bin/mnemosyne-client-api` still
start the old standalone listener (`MNEMOSYNE_PORT`, default `3141`, no auth
of its own; keep it on loopback). The examples below use the mounted form.

## Endpoints

### `GET /health`

Layer availability status.

```bash
curl -s http://127.0.0.1:8477/client/health
```

```json
{
  "ok": true,
  "layers": [
    { "layer": "file", "available": true, "root_directory": "/path/to/root" }
  ]
}
```

Returns `503` with `ok: false` when a layer is unavailable (e.g. the root
directory does not exist).

### `POST /recall`

```bash
curl -s -X POST http://127.0.0.1:8477/client/recall \
  -H 'content-type: application/json' \
  -d '{"query": "provenance", "scope": "project"}'
```

Body:

| field    | type                             | required |
|----------|-----------------------------------|----------|
| `query`  | `string`                          | yes |
| `scope`  | `"project" \| "enterprise" \| "meta"` | yes |
| `intent` | `"narrow" \| "broad"`             | no |

Returns the client library's `RecallResult` JSON verbatim (`RecallSuccess` on
`ok: true` with `hits`, `layers_queried`, `layers_skipped`, `escalated`,
`degraded`; `RecallFailure` on `ok: false` with a structured `error`). See
[`interfaces.ts`](../lib/mnemosyne/interfaces.ts) for the full contract.

### `POST /remember`

```bash
curl -s -X POST http://127.0.0.1:8477/client/remember \
  -H 'content-type: application/json' \
  -d '{"content": {"text": "decision: use file layer first"}, "scope": "project"}'
```

Body:

| field           | type                                                                   | required |
|-----------------|-------------------------------------------------------------------------|----------|
| `content.text`  | `string`                                                                 | yes |
| `content.metadata` | `object`                                                              | no |
| `scope`         | `"project" \| "enterprise" \| "meta"`                                    | yes |
| `layer`         | `"meta" \| "enterprise" \| "project" \| "code-graph" \| "vector" \| "file"` | no |

Returns the client library's `RememberResult` JSON verbatim. As of this
story `remember()` is a stub in the client (see
[`lib/mnemosyne/README.md`](../lib/mnemosyne/README.md)): it always succeeds
and returns provenance for the resolved layer, but does not persist content
yet.

## Errors

Invalid input (missing/malformed `query`, `scope`, `content.text`, or an
unparseable JSON body) returns `400` with a structured error:

```json
{ "error": { "code": "invalid_scope", "message": "\"scope\" is required and must be one of: project, enterprise, meta" } }
```

Unknown routes return `404`; unexpected failures return `500` — both with the
same `{ "error": { "code", "message" } }` shape.

## Tests

```bash
npm run test:http-api
```

Spawns the service against a throwaway root directory with known content and
exercises every route (including the 400 paths) over real HTTP.

---

## Reindex jobs and the repo-merged event (`src/server.mjs`, `:8477`)

These routes belong to the production service (`src/server.mjs`), not the
client API above. Story: PANT-837. Implementation: `src/reindex-jobs.mjs`.

A bulk reindex runs as a **job**. Starting one returns a `job_id`
straight away, and the caller polls for the outcome. Jobs are kept in memory
only (the last `MNEMOSYNE_REINDEX_JOB_HISTORY` jobs, default 50; running
jobs are never evicted). A restart forgets them.

### Configuration

| env | meaning |
|-----|---------|
| `MNEMOSYNE_REINDEX_ROOTS` | Directories a reindex may scan, separated by `:` (like `PATH`). A requested `directory` must resolve, after symlinks, to one of these roots or somewhere below one. **Unset: only the service's own cwd is allowed.** |
| `MNEMOSYNE_REPO_SCOPES` | JSON object mapping repo to `{scope, directory}`, for example `{"mdostal/mnemosyne": {"scope": "project", "directory": "/srv/repos/mnemosyne"}}`. Keys are matched case-insensitively. `https://github.com/…` and `.git` are stripped. A malformed value fails the service at startup. |
| `MNEMOSYNE_REINDEX_JOB_HISTORY` | How many jobs to keep (default `50`). |
| `MNEMOSYNE_ADMIN_TOKEN` | Bearer token every write route needs (`POST /remember`, `/ingest`, `/lanes`, `/collections`, `/index`, `/reindex`, `/events/repo-merged`): `Authorization: Bearer <token>`, else `401`. Unset: writes from loopback only (`403` for anyone else), and `POST /collections` is off. See `SERVICE.md`, "Write auth". |
| `MNEMOSYNE_HOST` | Interface to bind (default `127.0.0.1`). Set `0.0.0.0` only together with `MNEMOSYNE_API_TOKEN`. |
| `MNEMOSYNE_API_TOKEN` | Bearer token every route except `GET /health`, `GET /healthz` and `/ui` needs (`401`, `code: "api_token_required"` otherwise). The admin token is accepted too. Unset: loopback callers only (`403`, `code: "api_token_not_configured"`, for anyone else). See `SERVICE.md`, "Network and read auth". |
| `MNEMOSYNE_API_TOKEN_FILE` | File holding the API token (from the local vault), read when `MNEMOSYNE_API_TOKEN` is unset. Unreadable or empty: the service refuses to start. |
| `MNEMOSYNE_OPEN_REMEMBER` | `1` keeps plain `POST /remember` open without the token, for agent hooks that write back directly. Off by default; Pantheon runs it off, its runtimes' hooks write through core-api (PANT-2097). |
| `MNEMOSYNE_PYTHON_BIN` | Python used for the read-only collection-existence check and `/health`'s collections listing (default `python3`). |
| `MNEMOSYNE_SCOPE_CHECK_MAX_AGE_MS` | How long `/health` reuses its cached per-scope collection check before refreshing it in the background (default `300000`). |

### Missing collections

A reindex job **never creates a Qdrant collection**. Before it scans
anything, the job runs the same read-only existence check as `mnemosyne
onboard` (`src/collection-exists.mjs`). If the scope's collection doesn't
exist, the job ends as `failed` with an error that names the collection and
how to create it: `POST /collections {"scope": "<scope>"}` (below), or
`mnemosyne onboard <path> --collection <name> --create` from a shell.
Creating infrastructure stays an explicit operator step, never a side effect
of an event. If the check itself can't run (for example, missing
Qdrant credentials), the job also fails with that error.

### `POST /collections`

Creates the Qdrant collection a scope is registered with, so a scope added
by `POST /lanes` can be reindexed without a shell in the container. It runs
the same additive-only `create_collection_and_scope()` as `onboard --create`
and is idempotent: an existing collection answers `200` with
`collection_created: false`.

The route is **off unless `MNEMOSYNE_ADMIN_TOKEN` is set**, and then needs
that token as a bearer token:

```bash
curl -sX POST localhost:8477/collections \
  -H "authorization: Bearer $MNEMOSYNE_ADMIN_TOKEN" \
  -d '{"scope": "firefly-events--flayr"}'
# 201 {"scope":"firefly-events--flayr","collection":"client_firefly_events_flayr","collection_created":true,...}
```

It only creates the collection the scope map already names; an optional
`collection` in the body must match it. `403`: the route is off. `401`: no
token or the wrong one. `400`: no `scope`, or a scope that isn't registered
(`POST /lanes` first). `409`: `collection` doesn't match the scope's. `502`:
creation failed, with the primitive's `detail` saying which half did.

| env | meaning |
|-----|---------|
| `MNEMOSYNE_ADMIN_TOKEN` | Enables `POST /collections` and is the bearer token it requires (as for every other write route). Unset: the route answers `403`. |

### `GET /health` scope coverage

`GET /health` on `:8477` also reports, per configured scope, whether its
Qdrant collection exists: `scopes: {<scope>: {collection, exists, points}}`,
`missing_scopes: [...]` and `status: "ok" | "degraded" | "checking"`. `ok`
and the `200`/`503` code stay engine liveness only; a missing collection
makes `status` `"degraded"` without changing either. `version` is read from
`package.json`. Full field reference: `SERVICE.md`, "`GET /health` fields".

### `POST /reindex`

```bash
curl -sX POST localhost:8477/reindex \
  -H 'content-type: application/json' \
  -d '{"scope": "project", "directory": "/srv/repos/mnemosyne"}'
```

| field | type | required |
|-------|------|----------|
| `scope` | `string` (a configured scope) | yes |
| `directory` | `string` (default: the service's cwd) | no |

`202`:

```json
{ "job_id": "6d0a…", "scope": "project", "status": "running",
  "directory": "/srv/repos/mnemosyne", "deduplicated": false }
```

If a job for the same scope is already running, the call returns **that**
job's `job_id` with `"deduplicated": true` and doesn't start a second run.
One run per scope at a time.

Errors: `400` missing or unknown `scope`, or an in-root `directory` that
doesn't exist. `403` `directory` outside `MNEMOSYNE_REINDEX_ROOTS`
(including `..` and symlink escapes).

### `GET /reindex/:job_id`

```json
{
  "job_id": "6d0a…", "scope": "project", "collection": "project_coll",
  "directory": "/srv/repos/mnemosyne",
  "trigger": { "type": "repo-merged", "repo": "mdostal/mnemosyne", "ref": "dev" },
  "status": "succeeded",
  "files_scanned": 120, "files_indexed": 119,
  "errors": [ { "file": "/srv/repos/mnemosyne/bad.md", "error": "…" } ],
  "error": null,
  "started_at": "2026-09-28T01:00:09.129Z", "finished_at": "2026-09-28T01:00:41.253Z"
}
```

- `status`: `running` → `succeeded` | `failed`.
- `succeeded` means the run completed. Individual files that failed to index
  are listed in `errors`, and the rest were still indexed. A retry is always
  safe because indexing is idempotent.
- `failed` means the run could not complete (for example, a missing
  collection or a thrown engine error). The reason is in `error`.
- `files_scanned` and `files_indexed` are `null` while the job is running.

`404` if the `job_id` is unknown or has aged out of history.

### `GET /reindex`

`200 {"jobs": [...]}`: the retained jobs, newest first, in the same shape as
above.

### `POST /events/repo-merged`

The event-driven entry point. Pantheon calls this when a merge lands (for
example, to `dev`). Mnemosyne never polls or schedules reindexes itself.

```bash
curl -sX POST localhost:8477/events/repo-merged \
  -H 'content-type: application/json' \
  -d '{"repo": "mdostal/mnemosyne", "ref": "dev"}'
```

The route looks the repo up in `MNEMOSYNE_REPO_SCOPES` and starts (or
joins, with the same dedup as `POST /reindex`) a job for the mapped scope
over the mapped directory. The directory is still subject to
`MNEMOSYNE_REINDEX_ROOTS`. It responds `202` with the `POST /reindex` body
plus `repo` and `ref`. `ref` is recorded on the job's `trigger`. Mnemosyne
indexes whatever is on disk at the mapped directory, so keeping that checkout
at the merged `ref` is the caller's job.

Errors: `400` no `repo`. `422` repo not in `MNEMOSYNE_REPO_SCOPES`; the
body names it: `{"error": "repo 'x/y' is not mapped to a scope (MNEMOSYNE_REPO_SCOPES)", "repo": "x/y"}`.
`403` the mapped directory is outside the roots.

## Release and deploy memory (`POST /events/pantheon`, PANT-1633)

Mnemosyne remembers every release and deploy on the test bed, so an agent can
recall what changed in a product ("minerva v1.4.0 released", "flayr deployed
at"). It is a tb-08 consumer of Pantheon's event bus
(`docs/cross-god-event-flow.md` in pantheon-v2, "Products listen and know").

**Subscription.** With `PANTHEON_API_URL` set, Mnemosyne posts at every
startup (idempotent: a re-post replaces the subscription; retried with backoff
until core-api answers):

```json
POST /api/events/subscriptions
{"consumerId": "mnemosyne-releases", "god": "mnemosyne",
 "eventTypes": ["release:published", "deploy:succeeded"],
 "callbackUrl": "http://mnemosyne:8477/events/pantheon"}
```

The write carries Mnemosyne's caller token (`x-pantheon-operator-token`), the
Portunus secret tagged `provider=pantheon,kind=caller-token,caller=mnemosyne`.
It is fetched through `POST /api/secrets/inject` into
`PANTHEON_SECRETS_SHARED_DIR` (default `/pantheon-secrets/mnemosyne`), read,
deleted, and kept in memory only; a `401` refreshes it once. See
`src/pantheon-client.mjs`.

**Deliveries.** The bus POSTs each envelope unsigned, so the route takes no
token and answers only loopback and private-network peers (the compose
network); anyone else gets `403`. Nothing in the envelope is trusted on its
own word. Before a note is stored:

1. the `correlationId` must be in core-api's event log (`GET /api/events`)
   with the same `type` and `timestamp`;
2. the fact must be in core-api's state: for `deploy:succeeded`, a `deployed`
   outcome in `GET /api/deploy/history?repo=` with that branch and `toSha` on
   one of the payload's `services`; for `release:published`, that repo and
   tag in `GET /api/deploy/releases` or in `GET /api/deploy/registry`
   `products[].latestRelease`.

The note is built from core-api's fields, in the product's scope (the
product or repo name when the scope map has it, else
`MNEMOSYNE_RELEASES_SCOPE`, else the default scope), with `status: confirmed`:

```
minerva v1.4.0 released at 2026-12-01T10:00:00Z: mdostal/minerva published release v1.4.0 (https://github.com/mdostal/minerva/releases/tag/v1.4.0)
flayr bbbbbbb deployed at 2026-12-02T08:00:01Z: firefly-events/flayr development aaaaaaa..<toSha> deployed on service flayr
```

| Status | Meaning |
|--------|---------|
| `201`  | confirmed and stored; body has `scope` and `text` |
| `200`  | `duplicate` (a repeated `correlationId`, e.g. the bus retry, or a fact already remembered) or `ignored` (another event type) |
| `202`  | the event is logged but core-api does not list the release yet (a webhook release reaches the bus before the hourly releases check); re-checked every 10 minutes for 2 hours, stored once listed |
| `400`  | malformed envelope or payload |
| `403`  | the peer is not on a private network |
| `422`  | core-api does not confirm it; nothing stored (a forged POST) |
| `503`  | core-api unreachable, or `PANTHEON_API_URL` unset; nothing stored, and the bus retries once |

Dedup and the parked releases are in memory: a restart forgets them, which
costs at most one duplicate note.

| Env | Default | |
|-----|---------|---|
| `PANTHEON_API_URL` | unset | core-api base URL (compose: `http://core-api:3012`). Unset: no subscription, deliveries `503` |
| `MNEMOSYNE_EVENTS_CALLBACK_URL` | `http://mnemosyne:8477/events/pantheon` | the callback URL subscribed |
| `MNEMOSYNE_CALLER_TOKEN_TAGS` | `provider=pantheon,kind=caller-token,caller=mnemosyne` | Portunus selector; an operator-token selector is refused |
| `PANTHEON_SECRETS_SHARED_DIR` | `/pantheon-secrets/mnemosyne` | the dir core-api injects the caller token into |
| `MNEMOSYNE_RELEASES_SCOPE` | unset | scope for products the scope map does not name |

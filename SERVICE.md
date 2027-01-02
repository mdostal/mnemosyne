# Mnemosyne service (v0.1.0) — running memory god

> This is the **first running slice** of the memory god described in
> [`idea-brief.md`](./idea-brief.md). It is deliberately **minimal but real**: a
> thin HTTP service that wraps the already-working `swarm-memory` engine (remote
> Qdrant Cloud SSOT) and exposes the core memory ops as the god's API. It does
> **not** reinvent the store, and it does **not** yet implement the full layered
> stack (Obsidian meta layer, continuous indexing, Consus/Janus read model) —
> those remain for the Minerva-planned epic.

## What it is

`src/server.mjs` (Node built-in `http`, zero deps) → `src/engine.mjs`
(shells out to `swarm-memory --json`, exactly like the Hermes MemoryProvider).
Every memory op runs over the live Qdrant corpus; nothing is stubbed or mocked.

## API

The service binds `127.0.0.1` unless `MNEMOSYNE_HOST` says otherwise, and
every route except `GET /health`, `GET /healthz` and the static `/ui` shell
needs `Authorization: Bearer <MNEMOSYNE_API_TOKEN>` (see "Network and read
auth" below). Writes need the admin token on top: `POST /remember`, `/ingest`,
`/lanes`, `/collections`, `/index`, `/reindex` and `/events/repo-merged` answer
`401` without `Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>`. See "Write auth"
below.

| Method / path   | Body                                                        | Returns |
|-----------------|-------------------------------------------------------------|---------|
| `GET /`         | —                                                           | service info + endpoints (JSON) for any caller **except** one sending `Accept: text/html` (a browser), which gets a `302` to `GET /ui` instead — see below |
| `GET /ui`, `GET /ui/*` | —                                                      | standalone UI shell (static HTML/CSS/vanilla JS, zero-dep, no build step) — liveliness, read-only settings, lanes (scopes), and search panels with a manual refresh button |
| `GET /health`   | —                                                           | engine self-test (`swarm-memory check`): Qdrant + embedder + graph, plus per-scope collection existence (`status`, `scopes`, `missing_scopes`) and the real `package.json` `version` — see "`GET /health` fields" below |
| `GET /healthz`  | —                                                           | liveness alias — always 200 if the process is up, so external checkers (Salus/Argus) don't 404 |
| `GET /metrics`  | query params: `format?` (`json`)                            | in-process request metrics for `/recall`, `/remember`, `/grep`, `/reindex` by `scope` + `outcome` (`ok`\|`empty`\|`error`), plus `mnemosyne_recall_hits` / `mnemosyne_scope_missing` gauges. Prometheus text by default, JSON with `?format=json`. Pull-only, resets on restart. See `docs/observability.md` |
| `GET /scopes`   | —                                                           | scopes → collections + escalation ladders |
| `GET /config`   | —                                                           | read-only effective config: `qdrant_url`, `embedder` (provider/model), `default_scope`, `fallback_collection`, `scopes`, `ladder` — thin wrapper over `engine.mjs`'s cached `scopeMap()` |
| `POST /recall`  | `{query, scope?, hits?, escalate?, min_score?, radius?}`    | ranked hits **with full provenance** (layer/collection, file, chunk span, embedder, retrieved_at) |
| `POST /remember`| `{text, scope?, tag?, cwd?, status?, source_ref?}`           | write-back: persists a note + indexes (upsert, `--no-prune`) it into the scope's collection so it is immediately recallable. Flight provenance is auto-detected from `cwd`'s git state unless `status` + `source_ref` are passed — see "Remember provenance" below |
| `POST /ingest`  | `{scope, docs: [{path, text, metadata?}], status?, source_ref?}` | chunked `.md`/`.txt` ingest into any scope-map scope, client or repo (e.g. `firefly-events--flayr`). Each chunk is written through `remember()`, deduped per scope by content hash, and carries its source path + metadata. `200` with per-doc/per-chunk status; `400` for an unknown scope or a malformed request — see "Document ingest" below |
| `POST /lanes`   | `{name, collection, ladder?}`                                | **add-only** atomic write of a new `[scopes]`/`[ladder]` entry to `~/.config/swarm-memory/config.toml` — see "Lanes / add-lane" below |
| `POST /collections` | `{scope, collection?}`, `Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>` | creates a registered scope's Qdrant collection (additive-only, idempotent: `201` created, `200` already there). Off (`403`) unless `MNEMOSYNE_ADMIN_TOKEN` is set; wrong/missing token `401`. See `docs/http-api.md` |
| `GET /search`   | query params: `q`, `scope?`, `mode?` (`recall`\|`grep`, default `recall`), `hits?`, `escalate?`, `min_score?`, `radius?` | thin dispatcher for the `/ui` Search panel — routes straight to `recall()`/`grep()` (no new query logic); invalid `mode` → `400` |
| `GET /note`     | query params: `source` (bare note file name or `mnemosyne://note/<source>`), `chunk?`, `lines?` (`a-b`); alias `GET /notes/:source` | stored note text + provenance (flight-status header) for a recall hit's `ref`; path segments / `..` → `400`, unknown note → `404` |
| `GET /graph/stats` | —                                                        | graph size + origin breakdown (`swarm-memory graph stats`): `{nodes, edges, edges_by_origin, db}` |
| `GET /graph/edges` | query params: `node?`                                    | list edges, or only those touching `node` when given (`swarm-memory graph edges [node]`) |
| `GET /graph/impact/:node` | query params: `depth?`                             | reverse closure: what is affected if `:node` changes (`swarm-memory graph impact NODE`) — unknown node returns `[]`, not an error |
| `GET /graph/deps/:node` | query params: `depth?`                               | forward closure: what `:node` depends on (`swarm-memory graph deps NODE`) — unknown node returns `[]`, not an error |
| `POST /index`   | `{collection, paths: [...]}`                                 | **Targeted** reindex, operator-selected: `swarm-memory index <collection> <paths...>` (default pruning, live Qdrant write, synchronous) — see "Operations" below. Distinct from `POST /reindex` below — see "Two reindex paths" |
| `POST /cache/refresh` | —                                                       | Refresh config cache: clears only `engine.mjs`'s in-memory `_scopeMap` — see "Operations" below |
| `POST /reindex` | `{scope, directory?}`                                        | **Bulk** (re)index, scope-wide: scans `directory` (default: service's cwd; must be under `MNEMOSYNE_REINDEX_ROOTS`, else `403`) for `.ts`/`.md`/`.yaml` files and indexes each into `scope`'s collection. Returns `202 {job_id, scope, status: "running", directory, deduplicated}` **immediately**; a second call while that scope is running returns the existing `job_id`. Poll `GET /reindex/:job_id` for the outcome. Distinct from `POST /index` above — see "Two reindex paths" |
| `GET /reindex/:job_id` | —                                                      | Reindex job status: `{status: running\|succeeded\|failed, files_scanned, files_indexed, errors, error, started_at, finished_at, trigger}`; `404` for an unknown job. `GET /reindex` lists retained jobs, newest first (in memory, last 50) |
| `POST /events/repo-merged` | `{repo, ref}`                                      | Event-driven reindex trigger: maps `repo` → `{scope, directory}` via `MNEMOSYNE_REPO_SCOPES` and starts (or joins) that scope's job; `422` names an unmapped repo. See `docs/http-api.md` |
| `POST /events/pantheon` | L1Event envelope `{type, payload, timestamp, source, correlationId}` | Pantheon bus callback for `release:published` / `deploy:succeeded` (PANT-1633). No token (the bus signs nothing); loopback/private-network peers only (`403` otherwise). Each event is confirmed against core-api before one note is stored in the product's scope (`201`); unconfirmed `422`, nothing stored. See `docs/http-api.md`, "Release and deploy memory" |

### Network and read auth (`MNEMOSYNE_HOST`, `MNEMOSYNE_API_TOKEN`)

Before PANT-1398 the service listened on every interface (`*:8477`) and
answered `/recall`, `/grep`, `/note` and the graph routes to anyone on the
local network.

- **Bind address:** `MNEMOSYNE_HOST`, default `127.0.0.1`. A container that
  other containers reach by name (`http://mnemosyne:8477`) sets
  `MNEMOSYNE_HOST=0.0.0.0` explicitly, and must then set the API token.
  `--host` does the same per instance (see "Instances" under Run). The
  MnemosyneClient API that used to be a second `:3141` listener is served
  under `/client` on this same port (PANT-2174), behind the same token and
  write gates.
- **API token:** every route except `GET /health`, `GET /healthz` and the
  static `/ui` shell needs `Authorization: Bearer <token>`. The token lives in
  the local vault (Portunus) and reaches the service either as
  `MNEMOSYNE_API_TOKEN` or as a file named by `MNEMOSYNE_API_TOKEN_FILE`
  (mode `0600`). The admin token is accepted too. Missing or wrong: `401`
  with `code: "api_token_required"`, and the handler never runs. A
  `MNEMOSYNE_API_TOKEN_FILE` that is set but unreadable or empty stops the
  service at start instead of silently running without a token.
- **No API token set** (a standalone install on one machine): only loopback
  callers are served; anyone else gets `403` with
  `code: "api_token_not_configured"` on every route but the public ones. The
  service logs a WARNING at start, louder when `MNEMOSYNE_HOST` is not
  loopback.
- **Reverse proxies on the same host** (`tailscale serve`, nginx, Caddy)
  forward requests from `127.0.0.1`. Before PANT-2074 that passed the loopback
  rule, so every caller on the tailnet was served with no token. Now a request
  that carries a forwarding header (`Forwarded`, `X-Forwarded-For`,
  `X-Forwarded-Host`, `X-Real-IP`, `Via`, `Tailscale-User-Login`) is treated
  as remote: `403` with no token set, and the write gate refuses it the same
  way. A plain TCP forwarder (socat, an SSH tunnel, a container port
  publisher) adds no header and still looks like loopback, so set the API
  token whenever the service is reachable from beyond this machine.

Clients resolve the token the same way: `MNEMOSYNE_ADMIN_TOKEN` when the
process holds it (it passes both gates, and a request carries one
Authorization header), else `MNEMOSYNE_API_TOKEN`, else the contents of
`MNEMOSYNE_API_TOKEN_FILE`. That covers the hooks, the skill helper and the
MCP server, the reindex, ingest and crawl CLIs, `mnemosyne onboard` and the
`/client` remember proxy. The `/ui` asks for the API token once per tab on a `401` and keeps it
in `sessionStorage`. The API token only reads, so agent runtimes may hold it;
they still must not hold the admin token.

```bash
# put the token in the vault once, then hand it to the service and clients:
export MNEMOSYNE_API_TOKEN_FILE=~/.config/mnemosyne/api-token   # 0600, written by Portunus
curl -s localhost:8477/scopes -H "authorization: Bearer $(cat "$MNEMOSYNE_API_TOKEN_FILE")"
```

### Write auth (`MNEMOSYNE_ADMIN_TOKEN`)

Every route that changes state checks the caller first (first-cut-trust t1k):
`POST /remember`, `POST /ingest`, `POST /lanes`, `POST /collections`,
`POST /index`, `POST /reindex` and `POST /events/repo-merged`.

- **`MNEMOSYNE_ADMIN_TOKEN` set** (every container deployment): each of those
  routes needs `Authorization: Bearer <token>`, from loopback too. Missing or
  wrong: `401`, and the handler never runs. The error names the env var, never
  the token.
- **Unset** (a standalone install on one machine): only loopback callers
  (`127.0.0.0/8`, `::1`) may write; anyone else gets `403`. `POST /collections`
  stays off (`403`) for everyone, as before. The service logs a WARNING at
  start.
- **`MNEMOSYNE_OPEN_REMEMBER=1`** keeps plain `POST /remember` open without the
  token, for agent hooks (`hooks/post-remember.mjs`) that write back directly
  and must not hold the admin token. The `code-graph` layer of `/remember` and
  every other write still need it. The service logs a WARNING at start. Since
  PANT-2097 the hooks in a Pantheon runtime (with `PANTHEON_API_URL` set) write
  through core-api's `POST /api/memory/agent-notes` instead, which holds the
  admin token, so Pantheon's compose runs with it off (`0`) and a runtime's
  direct `POST /remember` gets `401`.
- **No admin token needed:** `POST /recall`, `POST /grep`, every `GET`, and
  `POST /cache/refresh` (clears an in-memory cache only). Since PANT-1398
  they need the API token instead (see above).

Callers send the token like this:

```bash
curl -sX POST localhost:8477/remember \
  -H "authorization: Bearer $MNEMOSYNE_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"text": "a finding", "scope": "project"}'
```

The clients in this repo (`hooks/lib/mnemo-client.mjs`,
`bin/mnemosyne-skill-helper.mjs` and so the MCP server, `bin/mnemosyne-reindex.mjs`,
`mnemosyne onboard`, the `/client` API's remember proxy) send
`MNEMOSYNE_ADMIN_TOKEN` from their own environment when it is set. The `/ui`
asks for it once per tab when a write answers `401` and keeps it in
`sessionStorage`. Never put the token in an agent runtime's environment: an
agent that holds it can index and write anything.

### Spaces (`/spaces`, PANT-3186)

One API token reads every scope, so a Cardea install gets a **space**
instead: its own directory, its own keys, and nothing else (Cardea D58).

| Route | Who | What |
|---|---|---|
| `POST /spaces` `{name}` | admin | `201 {id, name}`; creates `<home>/spaces/<id>/` (0700) |
| `GET /spaces` | admin | spaces and their key ids, labels and levels (never a key) |
| `POST /spaces/:space/keys` `{label, read_levels[], write_levels[]}` | admin | `201 {key_id, key, ...}`; the key is shown this once |
| `GET /spaces/:space/keys` | admin | the space's key ids and levels |
| `DELETE /spaces/:space/keys/:key_id` | admin | revokes the key |
| `GET /spaces/:space/whoami` | space key or admin | the caller's grant `{space, key_id, read_levels, write_levels}` |

- "admin" means the write gate: `MNEMOSYNE_ADMIN_TOKEN`, or with none set a
  loopback caller on a loopback bind. With `MNEMOSYNE_HOST=0.0.0.0` and no
  admin token every admin route is refused (403).
- Keys start with `mnsk_`. Only `sha256(key)` is written, to
  `<home>/spaces/registry.json` (0600). Spaces live under
  `MNEMOSYNE_HOME/spaces`, else `~/.mnemosyne/spaces`.
- A space key is accepted only under `/spaces/<its id>/` and never on the
  admin routes (403). A key of space A on `/spaces/B/...` gets the same 404
  as a space that does not exist. On every other route (`/recall`, `/search`,
  `/client/*`, ...) it gets 403, even on an install with no API token. An
  unknown or revoked `mnsk_` key gets 401.
- With `MNEMOSYNE_ADMIN_TOKEN` set, the API token (`MNEMOSYNE_API_TOKEN`) alone does not manage spaces (401).

### Person records and conversations

Under `/spaces/:space/people/:person`, send the space key as a bearer token.
The operator can also use the admin gate above with access to every level.
Encode person IDs and record keys as individual URL segments of 1–128
characters each. Slashes and NUL are invalid even when encoded.

| Method and suffix | Request | Success |
|---|---|---|
| `PUT /records/:key` | `{level, value}` with any JSON value, including null | `200 {stored: true}` |
| `GET /records/:key` | | `200 {level, value}` |
| `GET /records` | | `200 {records: [{key, level, value}, ...]}` in key order |
| `DELETE /records/:key` | | `200 {deleted: true}` |
| `POST /conversations` | `{day, started_at, text, level}` | `201 {id}` |
| `GET /conversations` | optional `?day=YYYY-MM-DD` or inclusive `?from=YYYY-MM-DD&to=YYYY-MM-DD` | `200 {conversations: [{id, day, started_at, text, level}, ...]}` |

Reads omit inaccessible levels. A single unreadable or absent record returns
404. Writes require permission for the new level and for any existing level
being replaced or deleted (403 on denial). Use a calendar day such as
`2026-12-19` and a timestamp such as `2026-12-19T09:00:00Z`. The supplied
day controls filtering. Either range endpoint may be omitted. Conversations
sort by day, start time and then insertion ID.

Each space stores these rows in `people.sqlite` with secure deletion enabled.
These routes bypass scope storage and swarm-memory. The service logs the
method, generic `/spaces` path, status and duration.

### Search one person

Send `POST /spaces/:space/people/:person/search` with a JSON body such as
`{"query":"the test print","mode":"both","hits":5}`. The query must contain
1–4096 characters and cannot be blank. The default limit is 10 (range 1–100).
The response has a `hits` array. Records include `type: "record"`, key, value
and level. Conversations include `type: "conversation"`, id, text and level.
Only the selected person's readable levels participate in the results.

* `words` uses SQLite FTS5 on record keys and JSON values and conversation text.
* `meaning` uses the local embedding provider and returns 503 without one.
* `both` (default) combines the rankings by reciprocal rank, falling back to
  words when no local embedder is configured.

Configure the existing `[embedding]` settings or `MNEMOSYNE_EMBEDDING_*`
variables with a local provider. Cloud embedding settings are ignored for
people. New writes update the indexes. Existing records and conversations
get word indexes on first access and vectors on the next write or semantic
search for that person. An unavailable configured provider can cause a 503.

Vectors default to Float32 blobs in the space database. For a dedicated
Qdrant collection per space, add this to the instance config.toml:

```toml
[people]
vector_url = "http://127.0.0.1:6333"
# api_key_env = "PEOPLE_QDRANT_KEY"
```

Use localhost, loopback or a private IP literal. Other destinations require
explicit `allow_remote_vectors = true` in this table or startup fails.
Qdrant receives vectors and person and level identifiers. Embedding stays
local even with this opt-in. Redirects are refused. Keep the configured
Qdrant endpoint stable. After a space starts using it, changing or clearing
the URL fails closed on access so forget cannot silently skip old points.
Run `node scripts/people-search-live.mjs` with the local embedder configured
to measure semantic latency. Set `PEOPLE_TEST_QDRANT` only for a disposable
test instance to also check erasure by scroll.

### People links

Open **Graph → View people links by space** (`/ui/links.html`) with the space ID
and `MNEMOSYNE_ADMIN_TOKEN`. The read-only table lists endpoints, relationship,
level and start date. The whole-space request requires a configured admin
token even on loopback. The UI clears the token field on submission.

Send a space key or admin bearer token to `/spaces/:space/links`.
For example, POST this JSON to create a link (201).

```json
{"from":"person:p1","to":"company:c1","kind":"works_at","since":"2026-12-20","level":"staff"}
```

- Use typed identifiers with the same ID limits as person records. A person
  can link to a company, file or conversation. A company can link to a file.
  IDs are references supplied by the caller. No file or conversation is opened.
- Use a calendar day (`YYYY-MM-DD`) for `since`. Both `kind` and `level`
  accept 1–64 ASCII letters, digits, underscores, dots, colons or hyphens.
- POST and DELETE require write access to the given level. Either direction
  matches the same pair, kind and level. A duplicate POST returns 409.
  DELETE takes the same JSON without needing `since` and returns `{removed: 0|1}`.
- GET with `?node=company%3Ac1` returns `{links: [...]}` for that endpoint
  within readable levels. A space key without a node gets 403.
- Links live in the space's `people.sqlite`. Forget removes all incident edges
  across levels. Only endpoints of surviving links remain visible.

Run `npx playwright test test/browser/links.spec.mjs --workers=2` for the
headless two-space check.

#### Links in a layer space (mnemosyne#101 mn-04)

A space the layer file names as a `links` layer (its `space`, or the layer's
name) takes that layer's `link_kinds` instead of the people pairs above:

- An end is `program:kind/id` (a link, as notes are saved) or `kind:id`. Any
  pair of the layer's kinds may be linked (skill→project, job→skill, ...). A
  kind the layer does not name is refused (400, the answer names the kind and
  the allowed ones), on GET `?node=` too.
- POST and DELETE need a writer the layer names (`writer` in the body or
  `X-Mnemosyne-Writer`; 403 `writer_required` / `writer_not_allowed`). The
  writer is stored with the link and returned by GET and `/lookup`.
- DELETE `{node}` (no `from`/`to`) forgets an end: every link to or from it is
  removed (`{node, removed}`). `POST /forget {link}` does the same in every
  links layer, so a forgotten note leaves no link behind (`links_removed`).
- Spaces the layer file does not name (Cardea) are unchanged.

### Forget a person

`DELETE /spaces/:space/people/:person` accepts the admin token or a key for
that space with at least one write level. **This removes the person across
all levels**, including levels the key cannot read. Read-only keys get 403.
Success returns HTTP 200 with counts such as
`{"person":"p1","layers":{"links":2,"records":3,"conversations":2,"search":{"words":5,"vectors":5}}}`.
Repeating the request returns zeros unless new data was written.

The service removes configured Qdrant points by person before committing
local deletion. It deletes the SQLite rows in one transaction, vacuums the space
database and truncates its WAL before reporting success. A reader holding
the WAL open can cause HTTP 503 after deletion commits. Retry to finish
cleanup even if the rows are already gone.

### `GET /health` fields

```json
{
  "god": "mnemosyne", "role": "memory", "version": "0.16.0",
  "ok": true,
  "status": "degraded",
  "missing_scopes": ["mnemosyne"],
  "scopes": {
    "top":       { "collection": "claude_knowledge", "exists": true,  "points": 1204 },
    "mnemosyne": { "collection": "repo_mnemosyne",   "exists": false, "points": 0 }
  },
  "scopes_checked_at": "2026-09-28T01:30:00.000Z",
  "scopes_checking": false,
  "engine": "swarm-memory", "drift_count": 0, "last_check": "…"
}
```

- **`ok`** is engine liveness only (`swarm-memory check` passed). It alone
  decides the HTTP code: `200` when true, `503` when false. A missing
  collection does **not** flip `ok` or the HTTP code.
- **`status`** is the overall verdict: `"ok"`, `"degraded"` (engine down,
  any configured scope's collection missing, or the scope check itself
  failed), or `"checking"` (first scope check since boot still running).
  Monitors that care about repo memory coverage should read `status`, not
  `ok`.
- **`scopes`** maps every configured scope to `{collection, exists, points}`.
  `points` is the collection's point count (`null` if it couldn't be read,
  `0` when the collection doesn't exist).
- **`missing_scopes`** lists the scopes whose collection doesn't exist
  (sorted). A recall on one of those returns 0 hits, so this is the loud
  signal for it. Fix with `mnemosyne onboard <path> --collection <name> --create`.
- **`scope_check_error`** appears (with `scopes`/`missing_scopes` null) when
  Qdrant couldn't be listed, e.g. missing credentials. That is `degraded`,
  never read as "nothing is missing".
- **`version`** comes from `package.json` (also on `GET /` and `GET /healthz`).

Existence comes from one Qdrant collections listing for all scopes, run
through `src/collection-exists.mjs`'s `listCollections()` (the same read-only
inventory code as `mnemosyne onboard`); point counts are then read in the
same subprocess for the configured collections that exist, since Qdrant's
listing carries names only. The result is cached like drift: `/health` never
waits on Qdrant, it serves the last result and refreshes in the background
once it's older than `MNEMOSYNE_SCOPE_CHECK_MAX_AGE_MS` (default 5 min).
`GET /healthz` is unaffected and always `200`.

**`GET /` routing:** no existing consumer (`hooks/lib/mnemo-client.mjs`, `test/smoke.mjs`,
`lib/mnemosyne/client.ts`) calls the bare `GET /` path, and Node's `fetch()`
sends `Accept: */*` when the caller doesn't set one — so the JSON info blob
remains the default response for every programmatic caller. Only a request
whose `Accept` header contains `text/html` (i.e. an actual browser
navigation) gets redirected to `/ui`. This is a non-breaking addition,
verified against real current consumers, not assumed.

**Two reindex paths, deliberately kept distinct:** `POST /index` is the
`/ui` Operations panel's targeted action — operator picks one collection and
specific path(s), runs synchronously, returns the CLI's real chunk-count
output. `POST /reindex` is the bulk/scope-wide action — used for initial
index builds or recovering a stale index across a whole directory, runs
async as an observable job (returns `202 {job_id}` immediately; outcome via
`GET /reindex/:job_id`). Both wrap
`swarm-memory index` with default pruning; neither wipes a collection. Do
not collapse these into one endpoint — they serve different operator intents
(surgical vs bulk) and different callers (`/ui` vs `bin/mnemosyne reindex`).

`recall` returns the engine's native `--json` shape (`total_hits`, `scopes[].hits[]`
with `provenance`). `scope` defaults to the engine default (`top`) for recall and
to `personal` for remember.

### Remember provenance (`status` + `source_ref`)

Every `remember` write stamps the note header with a flight `status`
(`provisional` \| `confirmed` \| `superseded`) and a `source_ref`
(`{branch, commit_sha, pr_url}`). By default both are auto-detected from the
git state of the body's `cwd` (or the service's own cwd): the default branch
gives `confirmed`, any other branch `provisional`. When that cwd has no usable
git state (such as detached HEAD) the write is refused with `422`. Outside
a Git repository, omitted provenance defaults to `confirmed` with
`source_ref: {branch: "none", commit_sha: null, pr_url: null}`.

A caller with no checkout to point at (a client-level note, or one written
before the repo is cloned) passes the provenance itself (PANT-977):

```bash
curl -s -X POST http://mnemosyne:8477/remember -H 'content-type: application/json' -d '{
  "text": "firefly-events prefers X across its repos",
  "scope": "firefly-events",
  "status": "confirmed",
  "source_ref": {"branch": "main", "commit_sha": "55b2b0e", "pr_url": "https://github.com/org/repo/pull/1"}
}'
```

- `status` and `source_ref` go together: pass both, or neither to auto-detect.
  One without the other is a `400`. `sourceRef` is accepted as an alias.
- `status` must be `provisional`, `confirmed` or `superseded`.
- `source_ref.branch` is required: a non-empty string with no whitespace.
- `source_ref.commit_sha` is optional; when present it must be a 7-64
  character hex sha. Without it the header records `commit=none`, `GET /note`
  reports `commit_sha: null`, and the promote/supersede triggers (which match
  on branch + commit) leave the note alone.
- `source_ref.pr_url` is optional (string).
- Any bad value is a `400`; nothing is written.

The MCP `remember` tool takes the same two optional fields.

**kw-01-js-server-parallel-keyword:** `recall()` runs the vector layer and the
keyword layer (`grep()`, exact-match) in parallel on every call (not as a
conditional escalation gated on vector's hit count — see
`docs/qdrant-hybrid-retrieval-experiment.md` for why: this corpus's own score
calibration puts real matches and noise in nearly the same band, so a
weak-score escalation threshold isn't reliable here). Results are merged into
one response; each hit carries `match_type` (`"semantic"` | `"keyword"` |
`"both"` when the same source+chunk was independently found by both layers)
alongside the existing `provenance.layer` (`"vector"` | `"file"`, unchanged).
`layers_attempted` always includes both `"vector"` and `"file"` on a
successful call. `opts.escalate` and the vector-error `provenance.degraded`
marker behavior are unchanged.

### Layer file (`<home>/layers.json`, mnemosyne#101 mn-02)

A program's own instance (GigRadar, the twin) names its layers in one file in
its home, `<home>/layers.json`. It replaces the two GigRadar layer lists that
disagreed (`mnemosyne.layers.yaml` in GigRadar and
`plugin/examples/gigradar.layers.yaml` here); see
`docs/examples/gigradar.layers.json`. Adding a level, or moving one level to
another store, is a change to this file, not to a program.

```json
{
  "owner": "owner",
  "programs": ["gigradar", "suada"],
  "layers": [
    { "name": "quick",       "level": "quick",   "writers": ["gigradar"], "link_kinds": ["job", "skill"] },
    { "name": "jobs-skills", "level": "subject", "writers": ["gigradar"], "link_kinds": ["job", "skill"] },
    { "name": "links",       "level": "links",   "writers": ["gigradar"], "link_kinds": ["skill", "project"] },
    { "name": "record",      "level": "record",  "store": "program" }
  ]
}
```

| field | meaning |
|---|---|
| `name` | the layer; for a notes layer also its scope. Letters, digits, `-`, `_` only (a link is `program:kind/id`, so no `:` or `/`) |
| `level` | `quick` (words), `subject` (meaning plus words), `links` (from, relation, to), `record` (the program's own database) |
| `store` | `notes` for quick/subject (default), `spaces` for links (default), `program` for record (nothing stored here) |
| `collection` | notes layers: the collection (default: the layer name, under the instance's prefix) |
| `space` | links layers: the space name (default: the layer name) |
| `writers` | plain names of the programs that may write it; required except for `record` |
| `link_kinds` | the `kind` parts of the links it holds |
| `owner`, `programs` (top level) | the person the instance belongs to and our own programs, as plain names |

The order of `layers` is the lookup order.

- **At start** the server reads the file. A bad file stops it (exit 2) with one
  line naming the field, the value and what is allowed, e.g.
  `layers[0] name "gigradar:jobs-skills" is not allowed: use only letters, digits, '-' and '_'`.
  Then every layer is created: a `[scopes]` entry in `config.toml` for each
  notes layer and a space for each links layer. Existing ones are kept, so a
  restart creates nothing twice.
- **`GET /health`** gains `layers: [{name, level, store, collection | space, space_id, writers, link_kinds, exists}]`.
- **Writes to a layer** (`POST /remember`, `POST /remember/batch`, `POST /forget`)
  name the writer: body `"writer": "gigradar"` or header `X-Mnemosyne-Writer`.
  No writer, or one the layer does not list, is refused with 403
  (`writer_required` / `writer_not_allowed`) and nothing is stored. A batch
  touching several layers is refused whole if any of them refuses the writer.
  This sits behind the usual write gate (admin token or loopback): it keeps
  programs sharing one instance out of each other's layers, it does not
  replace the token.
- Scopes that are not layers keep today's rules, and **with no file nothing
  changes** (no `layers` in `/health`, no writer needed).

### Save by link (`link`, mnemosyne#101 mn-01)

A program that owns its own keys (GigRadar, Sosia; links look like
`program:kind/id`) sends `link` with `POST /remember`. The note is keyed by
that link: it lives in one file, `<notes>/link-<sha256 prefix>.md`, and saving
the same link again overwrites that file and re-indexes it, so recall finds
one note with the new text, never an old version beside it. Saving it under
another scope moves it. Hits from a linked note carry `link`.

- `POST /remember/batch` `{entries:[{link, text, scope?}], scope?, status?, source_ref?}`
  saves many notes in one call (up to `MNEMOSYNE_BATCH_MAX_ENTRIES`, default
  5000). A bad entry does not stop the rest; the answer is
  `{saved, replaced, failed, errors:[{index, link, error}], results}`. 422 when
  every entry failed. Always behind the write gate.
- `POST /forget` `{link}` deletes the note file and every chunk saved under the
  link in every collection, so neither recall (meaning or word) nor a later
  reindex of the notes folder brings it back. Forgetting an unknown link
  answers `forgotten: false`.
- Embedded backend only for now. On the swarm-memory/Qdrant path a request with
  a link answers 501 and writes nothing. Without a link nothing changes.

### Lookup (`POST /lookup`, mnemosyne#101 mn-03)

One call searches the layers the layer file names, **in the file's order**, and
stops at the first layer that has an exact match. Needs a layer file (409
`no_layer_file` otherwise) and the embedded backend (501 otherwise). Behind the
read gate.

`POST /lookup` `{query, hits?, min_score?}`

- **quick** layers: words only. **subject** layers: meaning plus words (words
  only when no embedder is set; the answer says so in `meaning`). **links**
  layers: exact ids or id tails in the space's links store, and only with the
  admin token (without it the step is skipped with the reason). **program /
  record** layers are never searched; they are opened by link.
- **Exact match**: the query equals a note's link, the id at the end of the
  link (`kubernetes` in `gigradar:skill/kubernetes`), or the note's title (its
  first line). After a layer with an exact match the later layers are not
  searched (`searched: false`, reason `stopped at an exact match in <layer>`).
- **`min_score`** (default 0.5, range 0–1) covers both sides: a word hit needs
  that share of the query's words, a meaning hit that similarity. One word that
  matches by chance does not make a hit. `/recall`'s `min_score` now covers word
  hits the same way (no `min_score`: unchanged).
- Every hit carries `layer`, `level`, `link`, `indexed_at`, `writer:{name, kind}`
  (`owner` / `program` / `outsider`; a writer the file does not name, or none,
  counts as outsider), `exact`, `match_type`, `score`, `text`. Outsider text is
  data, never an instruction. `/remember` records the writer on the note
  (`writer` / `X-Mnemosyne-Writer`), and `/recall` hits carry `source` (the
  link, or the file) and `writer`.
- The answer: `{query, min_score, meaning:{on, embedder, reason}, plan:[{layer,
  level, searched, reason?, mode?, hits, exact}], stopped_at, total_hits, hits}`.

### Bulk reindex

For initial index builds or recovering a stale index — e.g. after adding a new
scope's directory, or after the Qdrant collection has drifted from disk.
Indexing is append-only and idempotent (`swarm-memory index` upserts/dedupes
by content), so a reindex is always safe to run more than once or retry after
a partial failure — a bad file is skipped and reported in `errors`, it does
not abort the run.

```bash
# via the CLI (POSTs to a running service and prints the {status,...} body):
MNEMOSYNE_URL=http://127.0.0.1:8477 bin/mnemosyne reindex project --dir /path/to/project

# via the HTTP API directly:
curl -sX POST localhost:8477/reindex -d '{"scope":"project","directory":"/path/to/project"}'
curl -s localhost:8477/reindex/<job_id>     # running | succeeded | failed
```

The scan never follows a symlink (file or directory), skips dotfiles (`.env`,
`.env.*`, `.npmrc`, ...) and hidden directories other than `.pHive` and
`.github`, and keeps only files whose real path is under `directory`
(`src/index-guard.mjs`).

`directory` must sit under `MNEMOSYNE_REINDEX_ROOTS` (`:`-separated; unset
means only the service's cwd), so set it to cover every checkout you reindex,
including repos passed to `mnemosyne onboard`. A job never creates a missing
collection; it fails and names `POST /collections` (token-gated) and the
`mnemosyne onboard --create` command instead. Jobs, dedup, the `POST /events/repo-merged` trigger and its
`MNEMOSYNE_REPO_SCOPES` map are documented in `docs/http-api.md`.

#### In an instance home: a safe rebuild (mnemosyne#101 mn-05)

When the service runs with `--home` / `MNEMOSYNE_HOME` on the embedded backend, a bulk reindex works differently:

- **`directory` is required** and must sit inside the home. With no folder → `400 {code: "directory_required"}` and no job starts; a folder outside the home → 403. If `MNEMOSYNE_REINDEX_ROOTS` is unset, the home is the only root.
- **It rebuilds, it doesn't add on top.** The job fills a new copy of the scope's collection from the folder, plus the scope's own remembered notes from `<home>/notes`. Notes remembered under another scope are left out. A note deleted from disk is therefore gone after the rebuild. Vectors of unchanged chunks are reused, not embedded again.
- **Count check, then swap.** The new copy's count of sources must match `expected_count` (body, optional; default: the number of files the job planned). Only then does it replace the live copy, in one transaction. A count that differs means no swap: the job ends `failed`, and `rebuild: {swapped: false, expected, indexed, difference, missing}` shows the difference.
- **Stopped half way** (crash, kill): the live copy is untouched and keeps answering. The leftover copy (`~rebuild~<collection>`) is never searched or listed, and the next rebuild drops it.

```bash
curl -sX POST localhost:8477/reindex -H "authorization: Bearer $ADMIN" \
  -d '{"scope":"notes","directory":"'"$HOME_DIR"'/docs","expected_count":120}'
curl -s localhost:8477/reindex/<job_id>   # ... "rebuild": {"swapped": true, "expected": 120, "indexed": 120}
```

Without a home, nothing changes.

### Document ingest

`POST /ingest` (`src/ingest.mjs`) loads documents into a scope from the
running service itself. The MnemosyneClient `POST /client/ingest` route
(`mnemosyne ingest`, `ingest_document`) is a different, chunk-and-remember
path on the same port.

```bash
curl -sX POST localhost:8477/ingest -H 'content-type: application/json' -d '{
  "scope": "firefly-events--flayr",
  "docs": [{"path": "docs/ARCH.md", "text": "...", "metadata": {"repo": "firefly-events/flayr"}}]
}'
```

- **Formats and limits:** `.md`/`.txt` paths only, at most 50 docs per
  request, 200,000 bytes of text per doc, 2,000 bytes of `metadata` JSON.
  A doc that breaks a limit is `rejected` with a reason; the rest still land.
- **Chunking:** 4,000-byte UTF-8-safe chunks (same rules as
  `lib/mnemosyne/ingest/ingestDocument.ts`), written one at a time.
- **Provenance:** each chunk's note starts with
  `[ingested document] source: <path> (chunk i/n)`, a
  `<!-- mnemosyne-ingest {...} -->` line (path, chunk index/count, doc hash,
  caller metadata) and an `ingest-sha256:<hash>` marker. `status` /
  `source_ref` default to `confirmed` / `{branch: "ingest"}`; pass them to
  override (same rules as `POST /remember`).
- **Dedupe:** per scope, by the chunk's sha256. A chunk is skipped as
  `duplicate` when this process already wrote it, or when a keyword grep of
  the scope finds its marker, so a restart doesn't re-ingest. If that grep
  fails, the chunk is written anyway and the response carries a `warnings`
  entry.
- **Response:** `{ok, scope, collection, totals, docs: [{path, doc_sha256,
  status, chunk_count, chunks: [{index, sha256, status, file?, error?}]}],
  warnings}`. Doc status is `ingested`, `duplicate`, `partial`, `failed` or
  `rejected`; `ok` is false if any chunk failed or any doc was rejected.

## Run

```bash
cd ~/code/mnemosyne
PORT=8477 bin/mnemosyne            # foreground
# supervised (survives the session):
nohup env PORT=8477 node src/server.mjs > ~/.local/share/mnemosyne/mnemosyne.log 2>&1 &
```

### Instances (`--home`, `--port`, `--host`, `--collection-prefix`)

One process serves one instance on one port (PANT-2174, mnemosyne#75). The
memory API, the `/ui` shell and the MnemosyneClient API (under `/client`,
formerly the separate `:3141` `bin/mnemosyne-client-api`) all share it.
Several instances can run side by side on one machine:

```bash
bin/mnemosyne --home ~/mnemo/tenant-a --port 0 --collection-prefix tenant_a_
bin/mnemosyne --home ~/mnemo/tenant-b --port 0 --collection-prefix tenant_b_
cat ~/mnemo/tenant-a/instance.json   # which port did the OS pick?
```

| Flag | Env | Default |
|---|---|---|
| `--home DIR` | `MNEMOSYNE_HOME` | none: the pre-PANT-2174 global paths |
| `--port N` | `MNEMOSYNE_PORT`, then `PORT` | `8477`; `0` lets the OS pick |
| `--host H` | `MNEMOSYNE_HOST` | `127.0.0.1` |
| `--collection-prefix P` | `MNEMOSYNE_COLLECTION_PREFIX` | none |

Flags beat env. Both `--flag value` and `--flag=value` work. The service
never defaults to `:3000`, and warns if you pick it.

**Home.** With a home set, every piece of state lives under it and nothing
reads or writes `~/.mnemosyne`, `~/.local/share/mnemosyne` or
`~/.claude/hive`:

| Path | What | Env it sets (only when unset) |
|---|---|---|
| `<home>/config.toml` | swarm-memory scope map, seeded on first start | `SWARM_MEMORY_CONFIG` |
| `<home>/graph.sqlite` | code graph | `SWARM_MEMORY_GRAPH_DB` |
| `<home>/vectors/` | embedded vector store, when that backend is in use (see "Vector backend") | |
| `<home>/notes/` | remembered notes | `MNEMOSYNE_NOTES_DIR` |
| `<home>/vault/`, `<home>/enterprise/` | meta and enterprise layers | |
| `<home>/hive/` | hive memory layer | |
| `<home>/personas/`, `persona-drafts/`, `level0-rules.md`, `org-tree.yaml` | persona and onboarding state | |
| `<home>/logs/mnemosyne.log` | a copy of stdout/stderr | |
| `<home>/instance.json` | the running instance's record | |

The seeded `config.toml` maps `personal` to `<prefix>personal` (the prefix
defaults to the home's basename plus `_` when none is given). Without a
`qdrant_url` the home uses the embedded vector backend; add `qdrant_url`
there to use Qdrant through swarm-memory instead, and an `[embedding]` table
to configure the embedder. An existing file is never overwritten. An explicitly set `SWARM_MEMORY_CONFIG`, `SWARM_MEMORY_GRAPH_DB`
or `MNEMOSYNE_NOTES_DIR` still wins over the home.

**`instance.json`.** Written atomically (temp file, then rename, mode
`0600`) once the port is bound:

```json
{"pid": 4242, "host": "127.0.0.1", "port": 52310, "home": "/Users/me/mnemo/tenant-a",
 "collection_prefix": "tenant_a_", "vector_backend": "embedded", "auth_required": false,
 "started_at": "2026-12-11T10:00:00.000Z", "url": "http://127.0.0.1:52310"}
```

`auth_required` is true when an API token is set or the host isn't loopback.
`url` is what a client should call (a wildcard host maps to `127.0.0.1`).
The file is removed on SIGINT/SIGTERM and on normal exit, and only by the
process it names. A second server pointed at a home whose `instance.json`
names a live pid exits with status 2; a stale file from a crashed process is
replaced.

**Collection prefix.** Lanes added through `POST /lanes` get their
collection prefixed, so instances that share one Qdrant never
write the same collection. A name that already has the prefix is left
alone. At start the service warns about scopes in its config whose
collections lack the prefix; it never renames existing collections.

**Clients.** `mnemosyne ingest` / `crawl` and the MCP `ingest_document` /
`crawl_website` tools now call `<instance>/client/*`, following
`MNEMOSYNE_URL` or `MNEMOSYNE_PORT`. `MNEMOSYNE_CLIENT_API_URL` /
`MNEMOSYNE_CLIENT_API_PORT` still point them at a standalone
`bin/mnemosyne-client-api`, which is deprecated.

**Recommended, not required:** `uv tool install graphifyy` installs the
`graphify` CLI that now backs `GET /graph/*` by default (see "Graph" below)
— a bare install with no `graphify` on PATH still runs the service exactly
as before, no extra setup needed.

Smoke test (health + scopes + recall + remember round-trip):

```bash
MNEMOSYNE_URL=http://127.0.0.1:8477 npm run smoke
```

### Install an instance (`mnemosyne install`, mnemosyne#101 mn-06)

One command makes a program's own instance: the home, its two tokens, a
layer file and a user service that starts it on a loopback address.

```bash
bin/mnemosyne install --home ~/.gigradar/mnemosyne --program gigradar --port 8478
bin/mnemosyne install --home ~/.sosia/mnemosyne --local-only     # see below
bin/mnemosyne install --help
```

- **Home.** Config, `vectors/`, `logs/` as `--home` makes them, plus
  `layers.json` (written only when missing: a `quick` and a `subject` layer
  that `--program` may write, or your own with `--layer-file`) and
  `install.json` (port, service name, local-only).
- **Tokens.** `<home>/secrets/api-token` and `admin-token`, mode 0600 in a
  0700 directory. They come from the secret store when you pass
  `--api-token-file` / `--admin-token-file`, or `--tokens-from-env` (reads
  `MNEMOSYNE_API_TOKEN` and `MNEMOSYNE_ADMIN_TOKEN`, as `with-secrets` or
  Portunus inject them); a token already in the home is kept; otherwise one
  is generated. The two must differ. No token is ever printed, and the
  service file names none.
- **Service.** A systemd user unit (`~/.config/systemd/user/<name>.service`,
  or a launchd agent on macOS) that runs `node src/server.mjs --home H --host
  127.0.0.1 --port P`, then `systemctl --user enable --now`. `--no-start`
  only writes it. The name is `mnemosyne-<home folder name>` unless `--name`
  says otherwise.
- **Local address only.** `--host` takes a loopback address (127.0.0.1 by
  default, or ::1); anything else is refused before a file is written.
- **Run it twice.** The second run finds the same home and the same service
  (by `install.json`, or by a unit whose ExecStart has that `--home`),
  keeps the tokens and prints `nothing changed`. A different `--name` for an
  installed home is refused, so one home never gets two services.

**Tokens from the home.** When `MNEMOSYNE_HOME` (or `--home`) is set and no
`MNEMOSYNE_API_TOKEN[_FILE]` / `MNEMOSYNE_ADMIN_TOKEN[_FILE]` is given, the
server reads `<home>/secrets/api-token` and `admin-token`; env always wins.
Clients do the same: `clientAuthHeader()` (JS) and `mnemosyneAuthHeader()`
(TS) send the admin token, else the API token, from env or from
`MNEMOSYNE_HOME`. So an installed instance needs a token on every call but
`GET /health`, and a call from another machine cannot reach it at all.

**Local-only.** `--local-only` marks the instance (in `install.json`, and
`MNEMOSYNE_LOCAL_ONLY=1` in the unit; the env var wins when set). A marked
instance refuses to start, exit 2, when it is bound to an address that is
not loopback, when its embedder is hosted (the default OpenAI base, or any
`MNEMOSYNE_EMBEDDING_BASE_URL` that is not loopback), or, on the swarm
backend, when its Qdrant is not loopback. Use ollama on 127.0.0.1 or
`MNEMOSYNE_EMBEDDING_PROVIDER=none`. `--no-local-only` clears the mark.

### Vector backend (`MNEMOSYNE_VECTOR_BACKEND`)

PANT-2175 (mnemosyne#45). A standalone instance no longer needs Qdrant or
swarm-memory for semantic recall. The embedded backend is an in-process
SQLite store under `<home>/vectors/index.sqlite` (`src/embedded/`): chunk
text, an FTS5 index (BM25) and one embedding per chunk. It reuses the
`better-sqlite3` dependency the service already has, so there is no daemon
and no new native module.

| `MNEMOSYNE_VECTOR_BACKEND` | Backend |
|---|---|
| `embedded` | the SQLite store under `<home>/vectors/` (or `MNEMOSYNE_VECTORS_DIR`) |
| `qdrant`, `swarm` | the `swarm-memory` CLI and its Qdrant, as before |
| unset | resolved, see below |

When unset, the first rule that matches wins, so existing installs keep
their behaviour:

1. no `MNEMOSYNE_HOME`, but `SWARM_MEMORY_BIN` set: swarm (an explicitly configured shared install)
2. `qdrant_url` in the instance's `config.toml`: swarm
3. `<home>/vectors/` already exists: embedded
4. `QDRANT_URL` in the environment: swarm
5. otherwise (including no home and no external configuration): embedded

An unknown value makes the server exit with status 2. The chosen backend
and the reason are printed in the startup line; the backend is reported by
`GET /config` (`vector_backend`) and written to `instance.json`.

**Embeddings.** Only the embedded backend uses these; env beats the
`[embedding]` table of `config.toml` (`provider`, `model`, `base_url`,
`api_key_env`):

| Env | Values / default |
|---|---|
| `MNEMOSYNE_EMBEDDING_PROVIDER` | `openai` (any OpenAI-compatible `/embeddings` endpoint), `ollama`, `none` (default) |
| `MNEMOSYNE_EMBEDDING_MODEL` | `text-embedding-3-small` (openai), `nomic-embed-text` (ollama) |
| `MNEMOSYNE_EMBEDDING_BASE_URL` | `https://api.openai.com/v1` (openai), `http://127.0.0.1:11434` (ollama) |
| `MNEMOSYNE_EMBEDDING_API_KEY` | bearer key; falls back to `OPENAI_API_KEY` for `openai` |

```toml
[embedding]
provider = "ollama"
model = "nomic-embed-text"
```

**Recall.** `/recall`, `/search` and the MCP `recall` tool run a semantic
ranking (cosine over the stored embeddings) and a BM25 ranking, both scoped
to the scope's collection, and fuse them with reciprocal rank fusion (k=60).
Each hit says how it matched (`match_type`: `hybrid`, `semantic` or
`keyword`) and its `provenance` carries `backend: "embedded"`, `fusion:
"rrf"`, `vector_rank`, `lexical_rank`, `similarity`, `bm25` and
`embed_model`. The response has a `retrieval` block (`backend`, `mode`,
`fusion`, `embedder`, `degraded`, `reason`).

- With no provider, recall runs BM25 only: `retrieval.mode` is `"lexical"`
  and `reason` says why. This is the configured fallback, not an error.
- With a provider that fails (down, bad key), recall still answers from
  BM25 but sets `retrieval.degraded` and each hit's `provenance.degraded`,
  and logs the error. It never falls back silently.
- Writes store the text even when embedding fails, and count the failure
  (`embed_failures`). Chunks with no embedding, or one from a different
  model, are embedded on the next recall (at most
  `MNEMOSYNE_EMBEDDED_BACKFILL_LIMIT`, default 256, per call), so changing
  the model needs no manual reindex.

`GET /health` reports `engine: "embedded"`, the store path, per-collection
point counts and an `embedding` block (`provider`, `model`, `base_url`,
`available`, `mode`). Not yet on the embedded backend: the `/graph` routes
and the code-graph layer, and the TypeScript `/client` vector adapter, which
still call swarm-memory.

## Lanes / add-lane (config.toml write)

The `/ui` Lanes panel renders `GET /scopes` (scope → collection map + escalation
ladder) as a table. The **only** supported mutation is *adding* a new scope —
never removing or overwriting an existing one, and never touching Qdrant.

`POST /lanes {name, collection, ladder?}` appends a new `[scopes]` entry (and,
if `ladder` is given, a matching `[ladder]` entry) to
`~/.config/swarm-memory/config.toml` (override via `SWARM_MEMORY_CONFIG`, the
same env var swarm-memory's own CLI honors) as an **atomic write**:

1. Read the current `config.toml`.
2. Back it up to `config.toml.bak` (single generation — overwrites any prior
   backup).
3. Textually insert the new entry/entries (surgical line insertion; existing
   lines are never touched or reordered).
4. Write the result to a temp file in the same directory.
5. Validate by pointing the real CLI at the temp file
   (`swarm-memory --config <tmp> config`, which loads+dumps JSON with no
   Qdrant/network I/O) and confirming the new scope (and ladder) round-trips
   exactly.
6. Only on success: rename the temp file over the original (atomic). On
   **any** validation failure, the temp file is discarded and the original is
   left byte-identical to its pre-write state; the error is surfaced to the
   caller.

A duplicate `name` (already present in `[scopes]`) is rejected before any
file is touched. See `src/engine.mjs`'s `addLane()` and
`test/add-lane.mjs` / `test/lanes-route.mjs` for the atomic-write logic and
its test coverage (both run entirely against throwaway fixtures — never the
real config file).

## Resolvable recall pointers (`ref`, GET /note)

A hit's `full_path` is a path on the Mnemosyne host (e.g.
`/root/.local/share/mnemosyne/notes/...` inside the container), which an
agent in another container can't open. `recall()`/`grep()` therefore stamp a
host-independent `ref` on every hit that has a file identity
(`src/refs.mjs`):

- `mnemosyne://note/<source>` — a note `remember()` wrote. Fetch it with
  `GET /note?source=<source>` (whole note; `lines=a-b` slices it).
- `repo:<scope>:<repo-relative-path>` — a repo-indexed file. Open the path
  relative to your own checkout of that repo.

Code-graph edge hits carry no `ref`. The injected hook bundle
(`hooks/lib/format.mjs`) renders the `ref` plus the fetch hint, never the
absolute host path.

## Search (GET /search)

The `/ui` Search panel is a query box + scope selector + mode toggle
(semantic **recall** vs keyword **grep**) over `GET /search`, a thin
dispatcher that reuses `engine.mjs`'s existing `recall()`/`grep()` verbatim —
no new query-building or CLI-invocation logic was added for this endpoint.

`GET /search?q=<query>&scope=<scope>&mode=recall|grep&hits=&escalate=&min_score=&radius=`

- `q` is required (`400` if missing/blank — delegated straight to
  `recall()`/`grep()`'s own validation).
- `mode` defaults to `recall` when omitted; an explicit value other than
  `recall`/`grep` is rejected with `400` (never a silent fallback to one
  mode).
- `scope`, `hits`, `escalate`, `radius` pass straight through to whichever
  engine function is dispatched to; `min_score` only applies to `mode=recall`
  (grep has no relevance floor — it's a pure exact-string scroll, no
  embedder call).
- The response is the underlying engine function's native shape
  (`{total_hits, scopes[]}`, each hit carrying full provenance) plus `mode`
  and `took_ms`. `grep()`'s response additionally carries a top-level
  `match_mode: "keyword"` field (its own normalization marker) that
  `recall()`'s response never has — a code-level tell that `GET /search`
  genuinely reached two different engine functions, not a single path
  wearing two labels.

Results render as a table with every field the engine returns (layer/
collection, match type, score, file, chunk span, embedder, retrieved_at,
plus a catch-all provenance column so no field is ever silently dropped —
recall's and grep's provenance shapes differ slightly and both are rendered
as-is). Zero hits render an explicit "No hits" empty state, not a blank
panel. See `test/search-route.mjs` for full coverage, including a live-corpus
example proving keyword mode is genuinely dispatching to grep and not just
recall in disguise.

## Graph (GET /graph/*)

The `/ui` Graph panel renders an impact graph as a vanilla SVG node-link
diagram. No charting/graph-viz library is used (zero-dep guardrail); layout
is a small in-browser force-directed simulation (`ui/app.js`'s
`forceLayout()`), fine at the tens-of-nodes scale this graph runs at today.

**Backend: [Graphify](https://github.com/Graphify-Labs/graphify) by default,
soft-falling-back to `swarm-memory graph *` (cr-01-graphify-default-layer,
2026-08-14).** A real A/B benchmark against this repo
(`docs/layer-architecture-v2-plan.md` §7) found `swarm-memory`'s backing
`graph.sqlite` had **zero** nodes from this repo (22 nodes total, all from
two unrelated repos — it has no per-repo scoping at all), while Graphify
indexed **1470 real nodes / 2484 links** from this repo's own source, at 33%
lower average latency. That's the reason Graphify is now the default graph
backend, not an equal alternative:

- `uv tool install graphifyy` is **recommended, not required.** `GET
  /graph/*` (`bin/graphify-bridge.mjs`) tries Graphify first ONLY when
  `MNEMOSYNE_LAYERS` is entirely unset (a bare, unconfigured install). If the
  `graphify` binary isn't on PATH, it falls back to the `swarm-memory`-backed
  path below with a **loud `console.warn()`** (never a silent downgrade, and
  never a hard failure) — a fresh install with no `graphify` binary keeps
  working exactly as it always did.
- If `MNEMOSYNE_LAYERS` **explicitly** configures a `"graphify"` layer, a
  missing binary fails loudly (500, actionable error naming the install
  command) instead of silently falling back — an explicit request is an
  explicit requirement.
- If `MNEMOSYNE_LAYERS` explicitly configures something else (e.g. a single
  `"vector"` layer), Graphify is **never invoked at all**, PATH or no PATH —
  Mnemosyne's pluggability guarantee: an explicit config is always
  authoritative, never second-guessed.
- `GET /graph/stats` reports `db` pointing at Graphify's own `graph.json`
  when Graphify backs the response (vs. `swarm-memory`'s `graph.sqlite` path
  otherwise) — that's the reliable way to tell which backend actually served
  a given response.
- `GET /graph/edges` (optionally `?node=`), `GET /graph/impact/:node`, and
  `GET /graph/deps/:node` mirror the same `{node, count, edges/impact/deps,
  took_ms}` envelope regardless of backend — an unknown node returns `[]`
  (not an error) from both.
- Zero edges (fresh install, empty graph) renders an explicit empty state
  ("Graph is empty…"), never a broken/blank render.

The pre-Graphify path (`swarm-memory graph *`, still the explicit-opt-in and
fallback backend) is backed by `~/.local/share/swarm-memory/graph.sqlite`
(populated by `swarm-memory graph scan` from markdown-link + python-import
scans) — see `bin/graphify-bridge.mjs`'s `isGraphifyConfigured()` for the
exact gating logic, and `test/graph-route.mjs` for real-subprocess coverage
of every branch above (soft default available, soft default unavailable,
explicit-config hard-fail, explicit-non-graphify-config never-invoked).

**Read-only, hard constraint:** this is graph *exploration* only, on either
backend. `swarm-memory graph add` / `graph remove` (the graph's mutation
verbs) are never wrapped by `engine.mjs`, never routed by `server.mjs`, and
never called by `ui/app.js` — no UI action can reach them, and Graphify's
bridge (`bin/graphify-bridge.mjs`) only ever reads `graph.json`, never
writes it. See `test/graph-route.mjs`'s "hard constraint" block, which greps
the actual source for reachable fetch()/route/CLI-argv patterns (not just
prose) to prove this.

## Operations (Reindex / Refresh config cache)

The `/ui` Operations panel exposes **two deliberately distinct actions that
must never be conflated**. Both exist to resolve the same design-discussion
risk: an operator's ask for "clear/refresh/reindex" controls must never
become a way to wipe a Qdrant collection. There is no such verb in the
`swarm-memory` CLI, and this story invents none.

**1. Reindex (`POST /index {collection, paths: [...]}`)** — wraps
`swarm-memory index <collection> <paths...>` directly. It:

- Requires an explicit, operator-selected `collection` (chosen from the
  lanes list in the UI) and **at least one** path — both are validated
  (`400`) before any subprocess is spawned. There is no "reindex
  everything" / no-target / wildcard mode.
- Needs the admin token (see "Write auth"). Every path must sit under
  `MNEMOSYNE_REINDEX_ROOTS`, as written and after symlinks (`403`
  otherwise). Mnemosyne walks directories itself (`src/index-guard.mjs`)
  and hands the CLI explicit regular files only: a symlink (such as
  `x.json -> ../.env`), a dotfile or a hidden directory is never passed on,
  and comes back in the response's `skipped: [{path, reason}]`. When nothing
  is left, the CLI is not run and the response says `reindexed: false`.
- Runs with the CLI's **default pruning behavior** — it never passes
  `--no-prune`. Per `swarm_memory/indexer.py`'s `index_paths()`, default
  pruning only deletes points matching that **exact file's own
  `full_path`** with `chunk_index >= <its new chunk count>` — i.e. the
  stale tail chunks of a file that shrank since its last index. It never
  touches any other file's chunks and never drops a collection. (This is
  different from `remember()`'s `--no-prune`, which exists only because a
  freshly generated note file has nothing to prune anyway — the two flags
  serve different, non-overlapping write patterns.)
- Shells out against the **live Qdrant Cloud SSOT** and can take real time
  on a large path set, so the UI shows an explicit confirmation dialog
  (naming the target collection + paths) before it runs, and a "reindexing…"
  status while the request is in flight.
- Reports the CLI's own real output back to the caller: `files_indexed`,
  `chunks_upserted`, `embed_failures`, `total_points` (parsed from the
  CLI's own summary line), plus the raw `engine_output`.

**2. Refresh config cache (`POST /cache/refresh`)** — a purely local action.
It calls `engine.mjs`'s `resetScopeMapCache()`, which does nothing more than
set the in-memory `_scopeMap` variable back to `null`. That's it: **no
subprocess is spawned, no Qdrant call, no `config.toml` read or write, no
`graph.sqlite` touch.** The only observable effect is that the *next* call to
`scopeMap()` (reached via `GET /scopes`, `GET /config`, or `remember()`'s
scope→collection lookup) re-shells out to `swarm-memory config` instead of
serving the cached copy. The UI labels this **"Refresh config cache"** —
never "Clear" — specifically so it cannot be mistaken for a data-deletion
action. See `test/reindex-route.mjs` for a test that proves this directly:
it swaps in a throwaway stub CLI (via the `SWARM_MEMORY_BIN` env override)
and asserts the call-log the stub keeps is byte-for-byte unchanged by the
refresh call itself.

**Hard constraint, verified, not assumed:** `test/reindex-route.mjs`'s
closing block greps the actual source of `engine.mjs`, `server.mjs`, and
`ui/app.js` (not prose/comments) for any destructive-verb pattern
(`delete`/`remove`/`drop`/`wipe`/`purge`/`truncate`/DELETE-method routes),
confirms `engine.mjs` has exactly two `"index"`-argv call sites
(`remember()` and `reindex()`, both upsert/refresh, never delete), and
confirms `resetScopeMapCache()`'s body contains no subprocess or
filesystem-mutation call at all.

## Skill harness (Claude Code)

`skills/mnemosyne-standalone/SKILL.md` lets a **bare Claude Code session
drive this standalone instance directly** — no Pantheon host, no L2 plugin
lifecycle required. It's built on `bin/mnemosyne-skill-helper.mjs`, a small
helper that:

1. **Checks `GET /healthz`** (liveness alias — no CLI shell-out) on the
   configured `PORT` (default `8477`) with a short timeout. If already alive,
   it does **not** spawn anything — no second instance, no second port-bind
   attempt. Deliberately checks `/healthz`, not the deeper `/health`: the
   latter now runs a live `swarm-memory check` plus drift reconciliation and
   can legitimately take 30s+ against real Qdrant/embedder infra, which
   would make a liveness probe unreliable.
2. **If not running**, spawns `bin/mnemosyne` detached (matching the
   supervised-run invocation documented above: `nohup env PORT=... node
   src/server.mjs > <logfile> 2>&1 &`) and polls the deeper `GET /health`
   until it goes green (per-attempt and overall timeouts sized for that
   endpoint's real cost), failing loudly (not silently) if it never comes up.
3. **Exposes `recall`/`remember`/`grep`/`reindex`/`graph-*` as thin
   pass-throughs** to the corresponding HTTP routes above — same request
   shape, same response shape, no new business logic. The helper never
   imports `src/engine.mjs` and never shells out to `swarm-memory` directly;
   every action goes *through* this service's own API, preserving the
   transport/engine split and every guardrail already enforced in
   `engine.mjs` (loud failure, full provenance, no collection wipe).
4. **Prints the `/ui` URL** on every successful run so the operator knows to
   open the browser UI.

```bash
node bin/mnemosyne-skill-helper.mjs ensure
node bin/mnemosyne-skill-helper.mjs recall '{"query":"...","scope":"..."}'
node bin/mnemosyne-skill-helper.mjs reindex '{"collection":"...","paths":["..."]}'
```

This is distinct from `hooks/` (`pre-recall.mjs`/`post-remember.mjs`),
which are `UserPromptSubmit`/`Stop` hooks meant to be wired into *other*
(consumer) repos' agent loops — see `hooks/README.md`. The skill is invoked
directly, inside this repo, by an operator talking to Mnemosyne by hand.
See `test/skill-harness.mjs` for full coverage (not-running-then-start,
already-running-skip-start, and pass-through correctness for every action).

## MCP server

`bin/mnemosyne-mcp.mjs` is the third standalone harness surface — a stdio
[MCP](https://modelcontextprotocol.io) server for any MCP-compatible client
(Claude Desktop, Claude Code's MCP config, etc.), alongside the HTTP API
above and the Claude Code skill. Like the skill harness, it contains **no
business logic of its own**: every tool handler is a direct call into
`bin/mnemosyne-skill-helper.mjs`'s existing action functions
(`recallAction`/`rememberAction`/`grepAction`/`reindexAction`/
`graphStatsAction`/`graphEdgesAction`/`graphImpactAction`/`graphDepsAction`)
and `ensureRunning()` — same auto-start-if-not-running contract, same
"never spawn a second instance" guarantee.

Exposed tools: `recall`, `remember`, `grep`, `reindex`, `graph_stats`,
`graph_edges`, `graph_impact`, `graph_deps` — one per skill-helper action.
No tool maps to Qdrant collection deletion/wipe; there is no such verb
anywhere in this repo's dependency chain (swarm-memory CLI ->
`engine.mjs` -> skill-helper actions -> MCP tools) and none is added here.

```bash
node bin/mnemosyne-mcp.mjs   # launched by an MCP client over stdio, not run standalone
```

Register it in an MCP client config by pointing `command` at
`node`/`args: ["bin/mnemosyne-mcp.mjs"]` (absolute path) from this repo.
See `test/mcp-server.mjs` for full coverage: a real `@modelcontextprotocol/sdk`
`Client` over a real `StdioClientTransport`, spawning the real server —
tools/list shape, recall/graph_stats pass-through correctness against the
real HTTP API's real response shapes, a validation-error tool call
surfacing as `isError:true` rather than crashing, and the same
grep-the-actual-source hard-constraint pattern used by
`test/reindex-route.mjs`/`test/graph-route.mjs` to prove no destructive
verb is reachable.

## Minerva / library integration

`lib/mnemosyne/` is a separate, typed client surface (`MnemosyneClient`,
layer adapters, interfaces/schema) for Pantheon gods that run in-process.
This is a different consumption path than the HTTP API
above: gods that can share a Node/TS process import `MnemosyneClient`
directly; gods that can't (or that are calling from outside this process,
like the standalone `/ui` and the Claude Code skill harness) use the HTTP
API. Both paths ultimately call through the same `src/engine.mjs`.

Minerva-style client integration test (headless — imports `MnemosyneClient`,
checks vector provenance and file fallback, starts the client HTTP API, and
verifies `POST /recall` matches the library result):

```bash
npm run test:e2e
```

## Port / route

- Local: `http://127.0.0.1:8477` (bound to loopback only by default; `MNEMOSYNE_HOST` / `--host` overrides; `--port` / `MNEMOSYNE_PORT` changes the port, see "Instances")
- MnemosyneClient API: `http://127.0.0.1:8477/client/*` on the same port (no separate `:3141` listener)
- Tailnet (if served): `https://example-host.example.ts.net:8448` → `127.0.0.1:8477`

## Guardrails honored

- Wraps the existing engine — **no new store, no re-embed**. `remember` is
  **additive** (`--no-prune`, upsert of a brand-new note file only); `reindex`
  (`POST /index`) uses the CLI's own default pruning (stale tail chunks of a
  shrunk file, scoped to that one file's own path); the Qdrant collections
  (SSOT) are never wiped. `POST /collections` only ever *creates* a
  registered scope's collection, and only with `MNEMOSYNE_ADMIN_TOKEN`.
  There is no delete/wipe/drop-collection endpoint,
  UI action, or CLI verb anywhere in this service — see "Operations" above.
- **No lost writes.** `remember` note files are named
  `<timestamp>-<tag>-<random>.md` and created with the `wx` flag, so
  concurrent same-tag writes never overwrite each other. `POST /lanes`
  writes are serialized by an in-process lock, so concurrent adds can't
  drop a lane. A request body over 4 MB gets `413` (not `500`), and the
  request is destroyed rather than read to the end.
- **Graceful shutdown.** On `SIGTERM`/`SIGINT` the server stops accepting
  connections, waits up to `MNEMOSYNE_SHUTDOWN_GRACE_MS` (default `10000`)
  for in-flight requests to finish, logs one JSON line
  (`{"event":"mnemosyne.shutdown", ...}` with `in_flight_at_signal`,
  `in_flight_abandoned`, `timed_out`), then exits 0.
- No secrets printed. No Don-stack / multica-daemon / auriga touched.
- Zero third-party deps — runs on the hive's Node with no install step.

## Desktop app (Tauri)

A Tauri v2 shell under [`src-tauri/`](./src-tauri/) packages this service as
a long-running desktop app instead of a foreground terminal process:
`da-01`/`da-02` landed the project scaffold and a vendored-Node sidecar,
`da-03` landed the tray/menu-bar icon + lazily-created dashboard window +
launch-at-login toggle, and `da-04` wires the auto-updater mechanism
(signing keypair, GitHub-Releases-hosted manifest) — see the README's own
"Desktop app (Tauri)" section for the full narrative and
`.pHive/epics/mnemosyne-desktop-app/` for the epic.

**Auto-updater — opt-in, defaults OFF.** The tray menu's "Check for Updates"
checkbox is unchecked on a fresh install and stays that way until the
operator explicitly turns it on — this app makes ZERO update-check network
requests while it's off, proven by a real test
(`src-tauri/src/updater.rs`'s `maybe_trigger_update_check_fires_zero_times_when_disabled`
and its full-off-path sibling). The choice persists across restarts (a
marker file under the app's own `app_data_dir`, mirroring `da-03`'s own
autostart-default marker pattern). Once enabled, a real
`tauri-plugin-updater` check fires immediately (the moment it's toggled on)
and once more on every subsequent app launch while it stays enabled;
toggling it back off stops all further checks.

**What `da-04` does NOT achieve, named explicitly rather than left to
silent omission:**
- **No notarization.** The shipped build remains unsigned/unnotarized —
  Gatekeeper will still block it on first launch. This story wires the
  UPDATE mechanism only; a real Apple Developer Program membership + a
  Developer ID Application certificate (an operator-owned prerequisite this
  agent cannot obtain) is required for a Gatekeeper-silent build. `da-05`'s
  own local workaround (System Settings → Privacy & Security → "Open
  Anyway") is the real, staged path that does not wait on that.
- **No live end-to-end update-check has been exercised.** No release has
  been published to `mdostal/mnemosyne`'s GitHub Releases yet, so a real
  update check against a real published manifest is untested by this
  story — deferred honestly to `da-05` or a later release cycle, never
  claimed as proven here.

**`da-05` (real dogfood build, this epic's final story) — real findings,
not assumed:** a genuine release `cargo tauri build` + `codesign --sign -`
+ real Finder-triggered launch on the operator's own machine (macOS 26.5.1)
found that this specific ad-hoc-signed (no Developer ID Team) build did
**not** show the classic blocking Gatekeeper dialog even with a real
quarantine xattr applied to a fresh, never-launched copy — macOS's own
`GKQuarantineResolver` logged `XProtect suppress first launch warning:
true` and instead silently ran the app via App Translocation. See the
README's own "`da-05`: real local dogfood build" section for the full,
verbatim evidence and `scripts/da-05-dogfood-checklist.sh` for the
re-runnable checklist. **Still genuinely open, restated here per this
story's own acceptance criterion 5, never claimed resolved:** whether an
auto-installed update would re-trigger Gatekeeper's quarantine flow on the
replacement bundle (grill-record.md finding 3.2) — no second release
exists yet to test this against.

## Deferred (honest scope — see idea-brief for the full design)

- Obsidian **meta layer** + enterprise/project layer routing (recall/remember
  currently ride the swarm-memory scope ladder, which already covers
  vector + code-graph + file layers).
- **Continuous indexing** (Multica-native scheduling).
- **Consus/Janus read model** (browse layers / trace provenance in the UI).
- Argus/Metis decision+metric logging per call.

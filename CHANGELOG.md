# Changelog

All notable changes to Mnemosyne are documented here.

## [Unreleased]

### Added

- **Install an instance** (mnemosyne#101 mn-06, covers mnemosyne#100,
  PANT-3853) — `mnemosyne install --home <dir>` makes the home, API and admin
  tokens (`<home>/secrets/`, 0600; from the secret store with
  `--api-token-file` / `--admin-token-file` / `--tokens-from-env`, else kept
  or generated), a layer file and a systemd user service (launchd on macOS)
  bound to a loopback address. Running it again changes nothing, and one home
  gets one service. The server and clients read the tokens from
  `MNEMOSYNE_HOME` when no token env is set. `--local-only` marks the
  instance: it then refuses to start bound off loopback or with a hosted
  embedder or vector store.
- **Safe rebuild** (mnemosyne#101 mn-05, PANT-3853) — in an instance home,
  `POST /reindex` needs a folder inside the home (no folder used to index the
  service's cwd). The run fills a new copy of the collection, checks its count
  against `expected_count` (default: the files it planned), and swaps it in, in
  one transaction. A rebuild stopped half way leaves the old copy answering; a
  count that differs means no swap, and the job shows the difference. A note
  deleted from disk is no longer found after a reindex.
- **Links for all kinds** (mnemosyne#101 mn-04, PANT-3853) — a space the
  layer file names as a links layer stores links between any of the layer's
  `link_kinds` (`program:kind/id` or `kind:id`), refuses other kinds, records
  the writer, and forgets an end (`DELETE {node}`; `POST /forget {link}` also
  drops the note's links). Cardea spaces are unchanged.
- **Lookup** (mnemosyne#101 mn-03, PANT-3853) — `POST /lookup` searches the
  layer file's layers in order (quick: words; subject: meaning plus words;
  links: ids, admin token) and stops at the first exact match. Every hit
  carries layer, link, indexed date and writer (owner / program / outsider).
  `min_score` (default 0.5) now covers word hits too, also in `/recall`; with
  no embedder word hits still return and the answer says meaning search was
  off. `/recall` hits carry `source` (no longer null) and `writer`.
- **Layer file** (mnemosyne#101 mn-02, PANT-3853) — `<home>/layers.json` names
  each layer of an instance (level, store, writers, link kinds). Start checks
  it (names: letters, digits, `-`, `_`; a bad file stops start with the name
  and the rule), creates every layer, and `/health` lists them. Writes to a
  layer need a writer the file names (`writer` / `X-Mnemosyne-Writer`). No
  file: nothing changes.
- **Save by link** (mnemosyne#101 mn-01, PANT-3853) — `POST /remember` takes an
  optional `link`; saving the same link again replaces the note instead of
  adding a second one. `POST /remember/batch` saves many linked notes in one
  call and names each bad entry; `POST /forget {link}` removes the note file
  and its chunks so a reindex cannot bring it back. Embedded backend only; the
  Qdrant path answers 501.

- **Person records and conversations** (PANT-3187) — store exact JSON and
  dated conversations locally in each space, with separate read and write
  levels. Space request logs omit identifiers.

- **Spaces with their own keys** (PANT-3186, epic PANT-2576) — a walled-off
  space per Cardea install (Cardea D58). Admin-token routes `POST /spaces`,
  `GET /spaces`, `POST|GET /spaces/:space/keys` and
  `DELETE /spaces/:space/keys/:key_id`. A key carries `read_levels` and
  `write_levels`, is shown once, and only its sha256 is stored
  (`<MNEMOSYNE_HOME>/spaces/registry.json`, 0600; each space owns
  `<MNEMOSYNE_HOME>/spaces/<id>/`, 0700). A space key works only under
  `/spaces/<its id>/` (`GET /spaces/:space/whoami` returns its grant): 404 on
  another space without naming it, 403 on every other route, and 401 once
  revoked.
- **Onboarding collision guard** (PANT-2993, mnemosyne#46) — `mnemosyne
  onboard` refuses a `--collection` or scope id already registered in
  `org-tree.yaml` to a different repo path, before creating a collection or
  writing anything. `--allow-shared-collection` / `--allow-shared-scope-id`
  opt in to deliberate sharing. Org-tree entries now record `scope_id`;
  entries written before this have none and are only checked on collection.
- **Embedded vector backend for standalone instances** (PANT-2175,
  mnemosyne#45) — a fresh `--home` stores vectors in-process in
  `<home>/vectors/index.sqlite` (SQLite + FTS5 via the existing
  `better-sqlite3`), so semantic recall needs no Qdrant or swarm-memory.
  Embeddings come from a pluggable provider (`MNEMOSYNE_EMBEDDING_PROVIDER=
  openai|ollama`, `MNEMOSYNE_EMBEDDING_MODEL`, `MNEMOSYNE_EMBEDDING_BASE_URL`,
  or an `[embedding]` table in `config.toml`); with none, recall runs BM25
  and reports `retrieval.mode: "lexical"`. `/recall`, `/search` and MCP
  recall fuse semantic and BM25 rankings with RRF, scoped per collection; a
  failing embedder degrades loudly. `MNEMOSYNE_VECTOR_BACKEND=embedded|qdrant|swarm`
  forces the backend; homes with `qdrant_url` and installs with no home keep
  the swarm-memory path unchanged.
- **Isolated instances on one port** (PANT-2174, mnemosyne#75, resolves #61) —
  `--home` / `MNEMOSYNE_HOME` keeps all of an instance's state (swarm-memory
  config, graph DB, notes, vault, personas, hive layer, logs) under one
  directory with no reads or writes of `~/.mnemosyne`. `--port` /
  `MNEMOSYNE_PORT` (`0` = OS-assigned), `--host` / `MNEMOSYNE_HOST` and
  `--collection-prefix` / `MNEMOSYNE_COLLECTION_PREFIX` complete it. A
  running instance writes `<home>/instance.json` atomically
  (`{pid, host, port, home, collection_prefix, auth_required, started_at,
  url}`) and removes it on SIGINT/SIGTERM; a second server on the same home
  refuses to start. The MnemosyneClient API (`lib/mnemosyne/server.ts`) is
  now mounted under `/client` on the same port instead of its own `:3141`
  listener; the ingest/crawl CLIs, MCP tools and `/ui` follow.
  `bin/mnemosyne-client-api` still works but is deprecated. See SERVICE.md
  "Instances" and `test/multi-instance.mjs`.
- **The post-remember hook writes through Pantheon's core-api** (PANT-2097) —
  with `PANTHEON_API_URL` set, `hooks/lib/mnemo-client.mjs` `remember()` fetches
  the `runtime-agent` caller token (`POST /api/secrets/inject` into
  `PANTHEON_SECRETS_SHARED_DIR`) and posts the note to core-api:
  `/api/memory/remember` for a client scope, `/api/memory/agent-notes` for any
  other. core-api forwards with the admin token, so the service can run with
  `MNEMOSYNE_OPEN_REMEMBER=0`. There is no direct or CLI fallback on that path.
  Without `PANTHEON_API_URL` nothing changes. See
  `test/remember-via-core-api.mjs`.
- **Deploy smoke checks for Pantheon** (PANT-1624, tb-04) —
  `.pantheon/smoke.yaml` declares two checks that pantheon-v2's
  `bin/pantheon-redeploy` runs inside the container after liveness, on every
  new deploy: `engine-health` (`GET /health` passes and the embedder answers;
  `/health`'s `ok` alone stays true with the embedder down, PANT-1852) and
  `recall` (one real `GET /search?mode=recall` with no scope error and no
  degraded hits). Either failing rolls the deploy back. Both are read-only and
  print only sanitized status lines (no Qdrant URL, no token). See
  `bin/mnemosyne-smoke.mjs`, `test/smoke-checks.mjs`.
- **Mnemosyne remembers releases and deploys** (PANT-1633, tb-08 consumer) —
  with `PANTHEON_API_URL` set, Mnemosyne subscribes at startup to
  `release:published` and `deploy:succeeded` on Pantheon's bus and stores one
  note per event in the product's scope
  (`"<product> <tag|sha> released|deployed at <time>: ..."`), so `POST /recall`
  answers "what changed in minerva". Deliveries arrive unsigned at
  `POST /events/pantheon`, which serves private-network peers only and stores
  nothing core-api does not confirm (event log + deploy history / releases).
  Repeated `correlationId`s are skipped. Mnemosyne's first core-api write uses
  its own caller token (`caller=mnemosyne`). See `docs/http-api.md`.

### Fixed

- **`mnemosyne-reconcile` no longer times out `/health`** (PANT-2983,
  mnemosyne#49) — it ran one Qdrant lookup per note file, sequentially, on
  every run, so with ~190 notes it outran the daemon's timeout and `/health`
  showed `reconcile_error` on every check. Lookups now run concurrently
  (`MNEMOSYNE_RECONCILE_CONCURRENCY`, default 8), each with its own timeout
  (`MNEMOSYNE_RECONCILE_GREP_TIMEOUT_MS`, default 20s), and files already
  confirmed synced are cached in `<notes dir>/.reconcile-manifest.json`
  (keyed on size + mtime, re-verified after `MNEMOSYNE_RECONCILE_RECHECK_MS`,
  default 7 days, at most `MNEMOSYNE_RECONCILE_RECHECK_MAX` per run, oldest
  first, default 20; `--full` ignores it). The manifest is saved as lookups
  complete and on SIGTERM, so a run the daemon's timeout kills keeps its
  progress, and the kill also stops its in-flight lookups. A lookup that
  fails is listed under `unchecked_files` instead of counting as drift.

### Removed

- **Test-only Minerva runner code** (PANT-2071) — `lib/minerva/`,
  `src/planning/RunnerChain.ts`, `src/runners/` (`GeminiRunner`,
  `RunnerStrategy`), `src/config/RunnerConfig.ts`, `config/minerva.config.yaml`,
  the `PlanResponse` / `RunnerUnavailableError` types and the runner-metrics
  helpers in `src/observability/metrics.ts`. Nothing in the service used them,
  only their own tests. Minerva routes runtimes through Heimdall now. The
  vitest globs in `scripts/run-tests.mjs` and `test:contracts` shrink to
  `lib/mnemosyne benchmarks`.

### Security

- **Bind to `127.0.0.1` and require an API token** (PANT-1398) —
  `src/server.mjs` called `server.listen(PORT)` with no host, so `:8477`
  answered on every interface and anyone on the local network could call
  `/recall`, `/grep`, `/note` and the graph routes. The service now binds
  `MNEMOSYNE_HOST` (default `127.0.0.1`), and every route except
  `GET /health`, `GET /healthz` and the `/ui` shell needs
  `Authorization: Bearer <MNEMOSYNE_API_TOKEN>` (or the admin token), from the
  local vault as `MNEMOSYNE_API_TOKEN` or `MNEMOSYNE_API_TOKEN_FILE`. With no
  token set, only loopback callers are served. The hooks, skill helper and MCP
  server, reindex CLI, onboard and the `:3141` remember proxy send it; the UI
  asks for it once per tab. The `:3141` client API binds
  `MNEMOSYNE_CLIENT_API_HOST` (default `127.0.0.1`). **Deployments that other
  hosts or containers reach must set `MNEMOSYNE_HOST` and `MNEMOSYNE_API_TOKEN`
  on the service and the token on every client.**
- **Write routes need `MNEMOSYNE_ADMIN_TOKEN`** (first-cut-trust t1k) —
  `POST /remember`, `/ingest`, `/lanes`, `/index`, `/reindex` and
  `/events/repo-merged` now answer `401` without
  `Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>`, like `POST /collections`.
  With no token set, only loopback callers may write. `MNEMOSYNE_OPEN_REMEMBER=1`
  keeps plain `/remember` open for agent hooks. Reads stay open.
- **The indexer never follows symlinks** — `POST /index` and `POST /reindex`
  walk directories in `src/index-guard.mjs` and pass `swarm-memory` explicit
  regular files only, under `MNEMOSYNE_REINDEX_ROOTS`, skipping symlinks,
  dotfiles (`.env*`) and hidden directories. A `x.json -> .env` link can no
  longer be indexed and served back through `POST /grep`.

## [0.16.0] — 2026-09-07

`mnemosyne-desktop-app` epic (`da-01`..`da-05`) — Mnemosyne now ships as a
real, dogfoodable macOS desktop app instead of a terminal-only service.
Tauri v2 wraps the existing Node service as a vendored sidecar (a real
PATH-inheritance gap between GUI launch and the shell wrapper is fixed
explicitly, proven with an adversarial negative-control test), runs it from
a tray icon with a lazily-created dashboard window and a toggleable
launch-at-login, and offers an opt-in (default OFF) auto-updater wired to
GitHub Releases, with the update-signing private key kept outside the repo.

### Added

- **Tauri v2 project scaffold** (`src-tauri/`, `da-01`) — `Mnemosyne
  Desktop` app shell, `com.mdostal.mnemosyne.desktop` identifier.
- **Node-runtime sidecar packaging** (`src-tauri/src/sidecar.rs`, `da-02`) —
  a real, stripped, ad-hoc-signed Node binary bundled as a Tauri
  `externalBin`, with an explicit PATH/`SWARM_MEMORY_BIN` fix so the
  service launches correctly from Finder/Dock/launchd, not just a login
  shell.
- **Tray/menu-bar shell and dashboard window** (`src-tauri/src/tray.rs`,
  `da-03`) — the app launches tray-only; the dashboard window
  (`http://127.0.0.1:8477/ui`) is created lazily on first click, with a
  bounded health-check backoff and a real toggleable "Launch at Login"
  menu item (`tauri-plugin-autostart`).
- **Auto-update wiring, opt-in and default OFF** (`src-tauri/src/updater.rs`,
  `da-04`) — `tauri-plugin-updater` against a GitHub Releases manifest;
  every update-check call site routes through a single enable/disable gate
  that defaults to disabled until the operator opts in.
- **Local dogfood build** (`da-05`) — a real `cargo tauri build --release`,
  ad-hoc signed and verified, with a literal re-runnable checklist script
  (`scripts/da-05-dogfood-checklist.sh`) covering build → sign → launch →
  Gatekeeper observation → dashboard load.

## [0.15.0] — 2026-08-19

`mnemosyne-repo-onboarding` epic (`ro-01`..`ro-13`) — Mnemosyne can now
onboard a repo into memory two real ways: **Mode A** (tree-integrated —
joins the operator's shared org tree against a real Qdrant collection) and
**Mode B** (standalone/embedded — a product ships its own self-contained
memory agent). Both compose the same shared orchestrator and the same
five-level base-level report; document/website ingestion and PDF support
round out what a freshly onboarded repo (or an already-running install) can
feed into memory.

### Added — Mode A (tree-integrated onboarding)

- **`GET /memory-levels`'s base-level computation, extracted and
  repo-scoped** (`lib/mnemosyne/memory-levels/`, `ro-01`) — the same
  canonical 5-level (0 operator rules / 1 repo overlay / 2 graph / 3 vector
  / 4 file) computation `ml-04` already shipped is now a standalone,
  reusable function, called by both `mnemosyne onboard` and `agent init
  --build` for their own base-level reports instead of being duplicated.
- **`~/.mnemosyne/org-tree.yaml` operator-global registry**
  (`lib/mnemosyne/onboarding/orgTree.ts`, `ro-04`) — `appendOrgTreeEntry()`
  (dedupes on `repo_path`, last-write-wins on re-onboard) and
  `listOrgTreeEntries()`, lock-safe against concurrent writes (reuses
  `layer1/lock.ts`'s `withLock`), read fresh off disk on every call.
- **`mnemosyne onboard <path> --collection <name> [--scope-id <id>]
  [--override project|enterprise]`** (`bin/mnemosyne-onboard.mjs`, `ro-05`)
  — onboards a repo against an **already-existing** Qdrant collection: a
  real read-only inventory check confirms the collection exists,
  `mnemosyne.placement_engine.classify_collection` classifies it project-
  vs. enterprise-scoped (or records `needs_override: true` for an ambiguous
  name, unless `--override` is given), the shared `onboardRepo()` pipeline
  runs against `<path>`, and the result is recorded in the org-tree
  registry.
- **`mnemosyne.onboarding.create_collection_and_scope()`**
  (`mnemosyne/onboarding.py`, `ro-06`) — additive-only Qdrant collection
  creation plus `scope -> collection` mapping written into
  `swarm-memory`'s own `config.toml` `[scopes]` table; no delete/drop path
  exists anywhere upstream of it.
- **`mnemosyne onboard --create`** (`ro-07`) — wires `ro-06`'s creation
  primitive ahead of the same Mode A sequence for a genuinely new
  collection: fails loudly (never a silent no-op) if the name already
  exists, and once created, `onboardRepo()`'s real vector-index sub-step
  runs a real `POST /reindex` against it, landing level 3 (vector) as
  `configured: true` in the base-level report.

### Added — Mode B (standalone/embedded onboarding)

- **`mnemosyne agent init --build [--storage-dir <dir>] [--scope-id
  <id>]`** (`bin/mnemosyne-agent.mjs`, `ro-03`) — opt-in (off by default,
  like `agent init` itself) first-time build of a repo's own memory: Layer
  1 sync (`CLAUDE.md`/`AGENTS.md`/`GEMINI.md`), a repo-local persona seed,
  the Level 4 file-store index, and a printed base-level report. Idempotent
  on re-run. `--storage-dir <dir>` (`mkdir -p`'d first) redirects the whole
  build under an install-tooling-controlled directory instead of
  `process.cwd()`; `docs/embedded-layers.json` ships a recommended
  `mnemosyne.layers.json` (`graphify` + `file`, no `vector`) for a bare
  embedded install with no `swarm-memory` credential configured.

### Added — shared orchestrator

- **`onboardRepo({ mode: 'tree' | 'standalone', repoRoot, scopeId,
  collection? })`** (`lib/mnemosyne/onboarding/onboardRepo.ts`, `ro-02`) —
  the one real sequence both modes run: Layer 1 sync, persona seed, Level 4
  (and, for Mode A, Level 3 vector) indexing, and the shared base-level
  report. Composes five already-shipped mechanisms rather than
  reimplementing any of them.

### Added — shared ingestion primitives

- **`ingestDocument()`** (`lib/mnemosyne/ingest/ingestDocument.ts`,
  `ro-10`) — bounded, chunked ingestion of plain text/Markdown content (or
  a free-text description/CV with no file at all) through the same
  `remember()` cascade the rest of Mnemosyne uses. Exposed via `bin/mnemosyne
  ingest --file <path>|--text "..."`, the `ingest_document` MCP tool, and
  `POST /ingest` on the MnemosyneClient HTTP API (`:3141`).
- **Bounded website crawl** (`lib/mnemosyne/ingest/crawlAndIngest.ts`,
  `ro-11`) — `bin/mnemosyne crawl <url>`, the `crawl_website` MCP tool, and
  `POST /crawl`, feeding the same `ingestDocument()` primitive. Fetches
  exactly the one given URL by default; same-domain multi-page crawling is
  a separate, hard-capped `--max-pages`/`maxPages` opt-in. `robots.txt` is
  always checked before every fetch, plain unauthenticated GET only. A
  **firm, default-on SSRF guard** resolves the target hostname and rejects
  loopback/private-network/link-local/cloud-metadata addresses (including
  `169.254.169.254`) before every individual fetch — no flag, option, or
  environment variable anywhere in the module can bypass it.
- **`.pdf` support in `ingestDocument()`** (`ro-13`) — PDF text is
  extracted page-by-page via the new `unpdf@^1.8.1` dependency (chosen over
  `pdf-parse` for its dependency-free, no-native-binary footprint), with
  each chunk's provenance carrying its source page and chunk-within-page
  index; a separate `MAX_PDF_SOURCE_BYTES` cap bounds the raw PDF's
  compressed byte size before any parsing is attempted, and
  corrupt/encrypted PDFs fail loudly rather than silently. **Package-wide
  effect:** `engines.node` is raised from `>=20` to `>=22`, driven by
  `unpdf`'s own floor — this affects every consumer of this package, not
  just the PDF path.
  - **Known limitation, explicitly out of scope for `ro-13`:**
    `ingestDocument()` itself supports `.pdf`, but neither of the two
    external surfaces that would let an operator actually POST a real PDF
    file has been wired for binary content yet — `bin/mnemosyne-ingest.mjs`'s
    `--file` reads its target as UTF-8 text, and `POST /ingest` (and
    therefore the `ingest_document` MCP tool, a thin wrapper over that same
    route) accepts only a JSON string `content` field. Neither can carry a
    PDF's raw binary bytes end to end today. This is real, disclosed
    follow-on work, not a silent gap — `ro-13`'s own `files_to_modify` never
    touched either surface.

### Added — verification + discoverability

- **Role/metadata reachability verification** (`test/onboard-reachability.mjs`,
  `ro-08`) — confirms, for a repo `onboardRepo()` has run against (either
  mode), that the seeded persona is independently readable via
  `bin/mnemosyne-persona.mjs show`, the synced `CLAUDE.md`/`AGENTS.md`/
  `GEMINI.md` managed block genuinely contains both the tier content and
  the Layer-1 memory-lifecycle mandate section, and (Mode A) the org-tree
  entry is listable with a correctly-computed `org_tree_path` — each check
  fails with a distinguishable message when onboarding hasn't run, rather
  than a generic error.
- **Two explicit install paths, documented end to end** (`ro-12`) —
  README.md's Quickstart, `docs/install.sh`'s printed guidance, and
  `mnemosyne agent status`'s own output all now name both paths together,
  using the same Mode A/Mode B <-> full-system/sidecar vocabulary:
  **sidecar/embedded (Mode B)** = `mnemosyne agent init --build`,
  **full/system (Mode A)** = `mnemosyne agent init` (no `--build`) +
  `mnemosyne onboard <path> --collection <name> [--create]`.

### Fixed

- README's document-ingestion paragraph previously read as though `.pdf`
  were already usable through every ingestion surface; it now names the
  `.pdf`-binary limitation above explicitly instead of implying full
  end-to-end PDF upload support (`ro-09`).

### Verification

Full regression pass at epic close: `npx tsc --noEmit` clean; `npm test` —
59/59 `.mjs`/`.ts` test files (including `vitest`'s own 804/804 tests)
passing, zero failures; `python3 -m pytest mnemosyne/tests/` — 37 passed (3
subtests), zero failures. Confirmed against a pre-epic-regression baseline
run on a freshly-`npm install`ed worktree — the same fully-green state, no
new failures anywhere. Two end-to-end smoke tests added
(`test/onboard-smoke-mode-a.mjs`, `test/onboard-smoke-mode-b.mjs`,
mirroring `test/agent-cli.mjs`'s isolated-temp-directory convention):
Mode B's smoke test runs a real `agent init --build` against a disposable
temp repo and confirms levels 0/4 report `configured: true` (no external
infra required for either), level 1 correctly reports `false` (a fresh
repo has no separately-authored `mnemosyne.md`), and level 3 (vector)
reports `true` regardless of real Qdrant credentials (the default layer
stack includes `vector` structurally) — level 2 conditionally, depending
on `graphify` availability in the running environment; Mode A's smoke test
requires a disposable/test-scoped Qdrant
target, which this environment does not provide (only the operator's real
production `swarm-memory` Qdrant Cloud cluster is configured here) — it
exits with a clear, visible `SKIPPED` reason rather than running
destructively against production infra or failing silently.

### Versioning

`engines.node` raised `>=20` -> `>=22` (see `ro-13` above) — additive-only
CLI verbs/flags and one dependency-floor bump, no breaking change to any
existing contract, per this epic's own `version_bump: minor`.

## [0.14.0] — 2026-08-19

Backlog cleanup pass: closes all 4 flagged design-fidelity gaps from pu-14's
review of the Personas panel, extends the memory-consistency e2e suite with
real drift detection, and adds the Qdrant org-tree placement engine.

### Added

- **Personas panel now defaults its status filter to "Needs review"**
  instead of "All" (`puf-01`), matching the original design brief — an
  operator opening the panel sees only actionable rows by default.
- **Batch-approve strip for reviewed persona drafts** (`puf-02`) — the
  design's "central bet" for clearing N reviewed drafts in one action
  (checkboxes + "Approve all") instead of N independent reloads. Only
  drafts that have already individually passed the read-before-edit gate
  this session are ever selectable — never a way to approve a draft that
  hasn't been opened. Fully keyboard-operable.
- **Post-approval provenance note** (`puf-03`) — an agent-proposed persona
  now carries a schema-validated `origin` field (`proposedBy`, `proposedAt`,
  `approvedAt`), persisted to the real on-disk file at approve time and
  rendered as a persistent "Originally proposed by \<agent\>, approved
  \<date\>" note in the panel. A human-typed persona never gets a
  fabricated one. A direct (non-draft) re-save explicitly clears `origin`
  — documented as a deliberate choice, not an accident.
- **Repo-scoped (code-architect) personas are now reachable** (`puf-04`) —
  a real repo-path selector in the Personas panel toolbar; selecting a repo
  passes `?repo=` through to `loadPersonas()`/`loadDrafts()`, finally
  exercising the repo-grouping/sub-group rendering that existed but was
  structurally unreachable. Fully additive — default (no repo selected)
  behavior is unchanged.
- **`mnemosyne/placement_engine.py`** — heuristic Qdrant collection → org-tree
  placement (`project-`/`enterprise-` prefix detection, default-to-enterprise
  with an operator-override flag for ambiguous/unmarked collections), plus
  `.pHive/epics/ingest-a10ab2c1/docs/placement-rules.md` documenting the
  heuristics and override process.

### Fixed

- **`test/e2e.mjs` now covers real layer-consistency drift detection**
  (`mc-06`) — after `POST /remember`, `GET /health`'s `drift_count` is
  asserted `0`; a simulated Qdrant upsert failure is asserted to report
  `drift_count > 0` via the real, unmocked reconcile path. The story's own
  prior state notes turned out to be stale on two counts, both verified
  directly rather than assumed: AC1/AC2 (file-exists, provenance match)
  were not actually present yet either, and a previously-noted
  better-sqlite3 native-binding crash no longer reproduces in this
  environment.

## [0.13.1] — 2026-08-19

OSS release-readiness pass, triggered by making the repo public and a real
external dogfood run against the published install script.

### Fixed

- **`bin/mnemosyne --version` / `--help` no longer starts the live server.**
  Any unrecognized first argument fell through to `exec node src/server.mjs`,
  so a first-time user's most likely first command silently bound the memory
  service and hung instead of printing version/usage. Caught running the
  published `install.sh` end to end for the first time.
- **`remember()` now has a real floor when `vector` (swarm-memory) is
  unavailable**, instead of hard-failing. `FileLayerAdapter` gained a real
  `remember()` write path — notes land in `<root>/mnemosyne-notes/`, a
  directory `recall()`'s existing file walk already picks up with zero
  special-casing — and `MnemosyneClient.remember()` now cascades through
  configured writable layers by default (`vector` then `file`), falling back
  and reporting `degraded` instead of failing outright. An explicit `layer`
  argument still targets exactly that layer with no fallback, unchanged. This
  closes the gap a live dogfood session hit directly: `swarm-memory` is a
  private dependency, so every external OSS user previously got a hard
  `POST /remember` failure by default. `GET /layers` now reports
  `file: writable:true`.

## [0.13.0] — 2026-08-18

`mnemosyne-agent-harness-install` epic (`aha-01`..`aha-05`) — every agent or
harness that wants to use Mnemosyne now has a real, documented way to install
and connect to it, mirroring Portunus's own shipped `agent init`/`agent
status` pattern: harness detection, MCP server registration, skill install,
a real curl-able install script, and a top-and-forefront UI banner surfacing
all of it. Adapted to Mnemosyne's real current shape — an MCP server that
already existed (`bin/mnemosyne-mcp.mjs`), 2 real skills (not Portunus's 4),
and a private/unpublished npm package, so the install path is git-clone-based
rather than registry-based.

### Added

- **`mnemosyne agent init` / `mnemosyne agent status`** (`bin/mnemosyne-agent.mjs`,
  `aha-01`/`aha-02`) — detects Claude Code and/or Codex CLI on the machine,
  registers Mnemosyne's MCP server for each via a real, single-server
  targeted lookup (`claude mcp get` / `codex mcp get` — never the broad
  `list` equivalent, which health-checks every configured server), and
  (Claude Code only) installs the `mnemosyne-standalone` and
  `mnemosyne-persona-interview` skills into `~/.claude/skills/`. Both
  commands are genuinely idempotent; `status` is fully read-only.
  `--harness claude|codex` narrows either command to one harness. Real
  bugs found and fixed while building this: Claude Code resolves MCP scope
  from CWD, so this repo's own project-scoped `.mcp.json` could masquerade
  as a real registration unless every harness-CLI invocation is pinned to
  `homedir()`; `codex mcp add` silently overwrites an existing registration
  rather than erroring, making the check-before-write guard load-bearing
  for idempotency, not just error-avoidance, on the Codex side.
- **`docs/install.sh`** (`aha-03`, also `scripts/install.sh`, a real
  symlink to the same file) — a real, git-clone-based install script
  (Mnemosyne is `"private": true`, so there's no package-registry install
  to wrap): shallow-clones the repo, `npm install`s it, links `bin/mnemosyne`
  onto `PATH` at `~/.local/bin/mnemosyne` (matching this operator's own
  established convention for CLI tools), and prints — but never runs —
  `mnemosyne agent init` as an explicit, separate next step. Idempotent
  re-run (updates an existing clone rather than re-cloning). Published
  verbatim at `https://mdostal.github.io/mnemosyne/install.sh`, now the
  README Quickstart's first line. Real bug found and fixed while building
  this: `bin/mnemosyne`'s own path resolution broke when invoked through
  the very symlink this script creates (`dirname "$0"` resolves relative
  to the symlink's directory, not the real script's) — fixed with a
  portable manual symlink-resolution loop.
- **A top-and-forefront, collapsible "connect an agent/harness" banner**
  (`ui/index.html`/`ui/app.js`/`ui/style.css`, `aha-04`) — placed between
  the header and the jump-chip nav (the real first slot below the title
  bar), showing the real install curl command and the real
  `mnemosyne agent init` command in copy-pasteable blocks, both
  byte-verified against their real source (README.md/docs/install.sh/
  bin/mnemosyne-agent.mjs) rather than hand-typed placeholders. Collapse
  state persists across reloads via `localStorage`; the reopen control is
  always reachable, never fully removed. Fails open by design — the
  banner's core content renders even if the collapse script never runs,
  errors, or `localStorage` throws (verified with a real browser via two
  separate fault-injection tests).

### Verification

Full suite (`.mjs` subprocess suite + `vitest`) plus `tsc --noEmit` run
clean on this epic's final merged state: 54/54 vitest files, 727/727 tests
passing; the only failures anywhere are the 3 already-documented
pre-existing `POST /remember` default-layer assertions and
`test/ui-shell.mjs`'s 22 pre-existing failures (not part of `npm test`'s
own script chain, confirmed pre-existing via stash-and-reproduce earlier
this session). Every ticket was independently re-verified before merging —
real diffs read, real tests re-run, and for every ticket touching this
operator's actual machine state (MCP registrations, `~/.claude/skills/`,
`~/.local/bin/`), a real, explicit before/after check confirming zero
leakage into real Claude Code, Codex CLI, or filesystem state outside each
ticket's own isolated test target.

## [0.12.0] — 2026-08-18

`mnemosyne-ui-redesign` epic (`ui-01`..`ui-06`) — a full look-and-feel/UX
redesign of the standalone UI shell, driven by a real, two-round multi-agent
design review rather than picked ad hoc. Every panel keeps its shipped shape;
this epic is entirely a shell-level pass (navigation, visual identity,
accessibility) on top of the already-shipped Personas work.

### The review process

Round 1 built 3 genuinely distinct structural directions as real, rendered,
interactive HTML mockups (not markdown option docs) — grouped collapsible
`<details>` clusters, a persistent sidebar with live status badges, and a
flat document with a sticky jump-chip nav — and critiqued all 3 across 7
lenses (navigation-wayfinding, glanceable-monitoring, accessibility,
visual-identity-cohesion, consistency-with-existing-conventions,
scale-realism, build-feasibility). The operator flagged that fixable
implementation bugs (a missing collapse-time status signal, missing ARIA)
were unfairly penalizing two directions rather than reflecting real design
merit — round 2 hardened those bugs, added an operator-requested hybrid
(status rings + a scoped Personas collapse + the operator's preferred
original graph-node coloring), and adversarially re-judged all 4 real
candidates. Round 2 caught a regression this session's own hardening pass
introduced, a half-applied color fix, and a mislabeled "clean" baseline that
wasn't — exactly the scrutiny the process exists to provide. Full record:
`.pHive/design/mnemosyne-ui-redesign/{options,critiques,synthesized,round2}/`.

### Added

- **Reconciled amber-gold accent** (`ui/style.css`, `ui-01`) — `--accent`
  migrated from the running UI's stale blue (`#7aa2f7`) to the shipped
  favicon's real amber-gold (`#D8A84E`), fixing a visual-identity mismatch
  that had gone unnoticed since the icon shipped. Fixed two real
  color-semantics bugs alongside it: a distinct `.status-pill.degraded`
  (red) separate from `.status-pill.needs-review` (amber, previously
  double-booked for a genuine store failure and a routine pending draft),
  and honestly-documented `--node-selected`/`--node-focus` graph tokens
  (a deliberate operator choice to keep the original red/green node
  coloring, not a silently-renamed non-fix).
- **Real favicon inline in the header** (`ui/index.html`, `ui-02`) — the
  shipped Ancient Urn mark now appears beside the `<h1>`, not only as a
  browser-tab icon.
- **Sticky jump-chip navigation with live per-panel status** (`ui/index.html`,
  `ui/app.js`, `ui/style.css`, `ui-03`) — the real answer to "the ungodly
  long list": one anchor per panel, each carrying a status ring sourced
  only from that panel's own real, already-rendered status — never
  fabricated for panels (Search, Operations) with no real status line.
  Zero panel visibility depends on JavaScript; every chip degrades to a
  plain working anchor if the (optional, progressively-enhancing)
  scroll-spy script is absent or fails.
- **Personas' write-tooling tail collapsed** (`ui/index.html`, `ui-04`) — a
  single native `<details id="persona-tools">` now wraps only the
  draft-propose form and the Retrieval Layer Stack sub-section; the
  identity table stays a direct, always-visible sibling, untouched. The
  highest-risk ticket in the epic (touching already-shipped, already-tested
  Personas markup) shipped with zero regressions across all 7 of Personas'
  own existing test files.
- **Accessibility hardening** (`ui/index.html`, `ui/app.js`, `ui-05`) — the
  jump-chip status rings now carry a real, visually-hidden text alternative
  (e.g. "Liveliness: pass"), closing round-2's finding that a bare `title`
  attribute isn't read by screen readers in normal browse mode. A full
  label-association audit across every region `ui-01`–`ui-04` touched found
  zero broken labels (the 8 broken labels round 2 found were unique to a
  rejected mockup candidate, never present in this repo's real app).

### Verification

Full suite (`.mjs` subprocess suite + `vitest`) plus `tsc --noEmit` run clean
on this epic's final state: 54/54 vitest files, 727/727 tests; the only
failures anywhere are the 3 already-documented pre-existing `POST /remember`
default-layer assertions (unrelated, predates this epic) and `test/ui-shell.mjs`'s
22 failures (not part of `npm test`'s own script chain; confirmed pre-existing
via stash-and-reproduce against the epic's own pre-`ui-01` base commit during
this epic's first ticket). Every ticket in this epic was independently
re-verified before merge — real diffs read, real tests re-run, real browser
checks via Playwright — not merged on a builder's self-report alone.

## [0.11.1] — 2026-08-17

`mnemosyne-icon-selection` epic (`is-01`..`is-03`) — the standalone UI has a
real favicon for the first time, chosen through an actual multi-agent design
review rather than picked ad hoc.

### Added

- **Favicon: an ancient Greek amphora / urn** (`ui/favicon.png`,
  `ui/favicon.ico`, wired via a new `<link rel="icon">` in `ui/index.html`,
  is-02) — a genuine transparent-alpha PNG (1024×1024, PIL-verified RGBA
  with real transparent/opaque pixel populations, not a drawn checkerboard)
  and a multi-resolution `.ico` (real embedded frames at 16/32/48/64/128/256px,
  verified by inspecting the file directly). `src/server.mjs` gained
  `.ico`/`.png` static content-type mappings, which previously didn't exist
  at all.
- **7-lens swarm design review over 10 generated icon concepts**
  (`is-01`) — mirroring the `mnemosyne-persona-ux` epic's own proven
  multi-agent review structure: 7 independently-dispatched critique agents
  (legibility at 16px, mythological/brand fit, dark-UI context fit, tab-bar
  distinctiveness, accessibility/contrast, multi-resolution scalability,
  visual-language cohesion), each evaluating all 10 options, followed by 3
  independent synthesis agents. All 3 synthesis agents, working
  independently from the same 7 critiques, converged unanimously on the
  same refinement of the Ancient Urn concept. Full critique/synthesis
  artifacts committed under `.pHive/design/mnemosyne-icon-set/`.

### Process note

The icon's final selection was a real, blocking operator decision (not an
autonomous pick) — the swarm review narrowed 10 options to 3 refined
finalists and presented them for a genuine human choice, honoring the
operator's explicit freedom to override the recommendation entirely. The
initial regeneration attempt (an explicit real-alpha request to the same
image model used for the original 10 options) still could not produce a
true alpha channel; the shipped PNG's transparency was produced via
background removal on the regenerated (operator-approved) image rather
than the original unrefined concept, so the shipped mark matches what was
actually picked.

### Verification

Full test suite (`.mjs` subprocess suite + `vitest`) plus `tsc --noEmit`
run clean at epic completion: 53/53 vitest files, 713/713 tests passing;
the only failures anywhere are the 3 already-documented pre-existing
`POST /remember` default-layer assertions (first flagged in `ml-04`'s
completion note, unrelated to this epic) — confirmed unchanged from the
pre-epic baseline.

## [0.11.0] — 2026-08-17

Full `mnemosyne-persona-files` epic (`pf-01`..`pf-08`) — operator ask
(verbatim): "we need a way to create the personas with files and things as
well at some point, so that may just be the agent installing, but we may
also want some of that in the UI." Follow-up: "Both, same priority." Adds
two new ways to get real file content into a proposed persona draft's
`sourceSummary`, both reusing `mnemosyne-persona-ux`'s already-shipped
draft store, draft HTTP routes, and draft-review-approve UI completely
unchanged as the write/review surface. Every ticket independently verified
with real tests (real subprocesses, real HTTP calls, real disk read-backs,
two full propose → review → approve → real-commit end-to-end regressions)
before merging — zero regressions found across the epic (see Verification
below).

### Added

- **`crawlExplicitFiles()`** (`skills/mnemosyne-persona-interview/crawl-context.mjs`,
  pf-01) — a sibling to the existing `crawlBoundedContext()`, for a fixed,
  operator/agent-chosen file list rather than a directory walk. Reuses the
  same per-file cap/excerpt and `assembleSourceSummary()` machinery
  unchanged, so a file-driven `sourceSummary` is produced by the identical
  capping logic the bounded-crawl path already uses.
- **`mnemosyne persona draft propose-from-files` CLI verb** (pf-02) — an
  agent-side path that takes an explicit list of files, crawls them via
  pf-01's `crawlExplicitFiles()`, and proposes a draft through the
  existing, unmodified `persona draft propose` write path — no new draft
  store, route, or review surface.
- **Slice 1 end-to-end regression** (pf-03) — a real subprocess proof of
  the full agent-side loop: CLI propose-from-files → the real on-disk
  draft → review → approve → a real committed persona file, plus the real
  `remember()` landing on approval.
- **Client-side cap-twin** (`ui/app.js`, pf-04) — `capExcerpt()` and
  `assembleSourceSummary()` ported to the browser, byte-for-byte verified
  against the server-side originals via a parity test, so a
  UI-attached file produces the identical excerpt/summary shape a
  server-side crawl would.
- **Real file-attachment input on `#persona-form`** (`ui/index.html`,
  `ui/app.js`, pf-05) — a human filling out the existing persona-draft form
  can now attach one or more files; their content is capped client-side
  (pf-04's twin) and folded into the same `sourceSummary` field the
  existing draft-propose `POST` already accepts, unchanged.
- **A third, honest provenance label** (`isAgentProposedDraft()`, pf-06) —
  drafts now resolve to one of three states instead of two:
  agent-proposed (with `sourceSummary`), plain human-typed (no
  `sourceSummary`), or human-typed-with-attachments (human-authored, but
  carrying a real `sourceSummary` from pf-05's attachments) — never
  mislabeling a human-attached draft as agent-proposed, and never
  dropping its real source material from view.
- **Slice 2 end-to-end regression** (pf-07) — a real subprocess proof of
  the full UI-side loop: file-attachment → propose → review (confirming
  the "human-attached" label from pf-06) → approve → a real committed
  persona file.

### Verification

- Full suite (`npm test`'s vitest + `.mjs` subprocess composition, run
  file-by-file since `test/http-api.mjs` intentionally exits non-zero on
  its 3 known pre-existing failures and would otherwise halt the `&&`
  chain) and `npx tsc --noEmit` run clean on this epic's final state, in
  the long-lived, already-verified worktree that carried the epic's entire
  build-out: `.mjs` subprocess suites all green except the 3 pre-existing,
  already-documented `test/http-api.mjs` `POST /remember` default-layer
  assertions (`ok:true` / `layer:file (default)` / `has provenance`,
  159/162 checks passing — first flagged in `ml-04`'s completion note,
  route's real default is `'vector'`, predates this epic entirely);
  `vitest lib/mnemosyne lib/minerva benchmarks src/planning src/config
  src/runners` — 727/727 passing (54/54 files); `tsc --noEmit` clean.
- Stash-and-reproduce proof: checked out this branch's merge-base with
  `main` (commit `d203115`, which already carries `main`'s own
  stale-test-assertion fix) into a **fresh** `git worktree add` + fresh
  `npm install`. That fresh worktree surfaced 15 additional `.mjs`
  failures (`write-through.mjs`, `test/http-api.mjs`'s further
  `remember()`-chain assertions, `single-layer-config.mjs`,
  `persona-cli.mjs`) plus 13 vitest failures (`VectorLayerAdapter.test.ts`'s
  `remember` suite, `persona-interview-crawl-and-feed.test.ts`'s `pw-13`
  proofs, `persona-interview-draft-output.test.ts`'s `pu-08` proof,
  `persona-interview-global-full-answers-e2e.test.ts`'s `pw-14` proof) —
  none present in the long-lived worktree. Investigated rather than
  dismissed, following `pu-15`'s own precedent: every one of these
  failures traces to a single root cause, `flight-status auto-detection
  failed: cwd is in a detached-HEAD (or otherwise branch-less) git state`
  (a `git worktree add <commit>` checks out detached HEAD by default),
  which rejects `remember()`'s write-through and cascades into every test
  that exercises a real `remember()` call. A second fresh worktree at this
  epic's own tip (commit `987164e`), same detached-HEAD setup, same fresh
  `npm install`, reproduced the byte-for-byte **identical** 15 `.mjs` +
  13 vitest failures — proving this is a fresh-worktree/detached-HEAD
  artifact affecting the pre-epic baseline and this epic's own tip
  identically, not a regression this epic introduced. Confirmed via a
  scripted diff of both fresh worktrees' full check-by-check output: zero
  differences. Both throwaway comparison worktrees were removed after the
  proof; the long-lived, branch-attached worktree (clean except the same 3
  pre-existing `POST /remember` failures already known from `ml-04`) is
  the real, ship-relevant state.

## [0.9.0] — 2026-08-16

Full `mnemosyne-memory-levels` epic (`ml-01`..`ml-10`) — corrects the
operator-facing memory-STORE-TYPE model from a stale, conflated 3-tier
picture to the real 5-level taxonomy (0-4), and builds the three concrete
gaps that taxonomy exposed: the missing `mnemosyne.md` canonical Level 1
source, a `GET /memory-levels` route + UI section giving the taxonomy a
real surface, and a persisted Level 4 file-store sub-index with
area-scoped query-time narrowing. Every story independently verified
against real fixtures (real on-disk manifests, real HTTP round-trips, real
adversarial staleness/false-negative probes) before merging — zero
regressions found across the epic; the only failures on either side of the
`git diff` are pre-existing and unrelated (see Verification below).

### Added

- **Canonical memory-level taxonomy module** (`lib/mnemosyne/memory-levels/levels.ts`,
  ml-01) — the single source of truth for the 5 real memory-STORE-TYPE
  levels (0: operator-global rules, 1: role-scoped meta file, 2: enterprise/
  KG+vector, 3: project graph/doc-index, 4: file-store sub-index), each
  disambiguated in its own doc comments against the two other, unrelated
  "layer"/"tier" vocabularies already in this codebase (the retrieval-cascade
  layer stack in `lib/mnemosyne/layers/`, and the orchestration-tier
  hierarchy in `layer1/tiers.ts`) so the three never get conflated again.
- **`mnemosyne.md` canonical Level 1 source + `level1Source.ts` reader**
  (ml-02) — `mnemosyne.md` is now the single authored source for Level 1's
  mandate content; `MANDATE_SECTIONS` is generated from it at module load
  (anchored to the module's own file location, never `process.cwd()`
  dependent), replacing what had been implicit/undocumented sourcing.
- **`sync.ts` 3-part composition** (ml-03) — the existing harness-sync
  pipeline (`block.ts`/`lock.ts`/`harness.ts`, all unchanged) now composes
  Level 0 → Level 1 (`mnemosyne.md`) → tier content when Level 1 content is
  present, and falls back to the original 2-part (Level 0 → tier) output,
  byte-identical to the pre-epic behavior, when it is absent.
- **`GET /memory-levels` route** (`lib/mnemosyne/server.ts`, ml-04) — a new,
  parallel route (never a repurposing of the existing `GET /layers`) that
  surfaces all 5 levels with their live configured/available status: levels
  0/1 via a direct file-existence check, levels 2-4 via the already-resolved
  layer-stack output (no second resolution). `GET /layers`'s own response
  shape is unchanged (purely additive diff, byte-for-byte regression-proofed
  against a pre-capture baseline).
- **"Memory Levels (0-4)" UI section** (`ui/index.html`, `ui/app.js`, ml-05)
  — the standalone UI's former "Memory Layer Stack" panel is renamed
  "Retrieval Layer Stack" (to stop implying it's the whole taxonomy), and a
  new, separate "Memory Levels (0-4)" section renders `GET /memory-levels`'s
  output. Both panels carry explicit disambiguation text; `ui/app.js`'s diff
  is purely additive.
- **Level 4 file-store sub-index build** (`lib/mnemosyne/layers/FileStoreIndex.ts`,
  a shared `fileWalk.ts` extracted from `FileLayerAdapter.ts`, ml-06) — a
  persisted, directory+markdown-heading-granularity manifest of the file
  store, with graceful empty-manifest degradation when the target directory
  is missing or empty.
- **Query-time area-scoped narrowing** (`FileLayerAdapter.ts`, ml-07) — file
  recall can now narrow a query to a specific indexed area (falling back to
  a full walk when no area applies), always reading live content rather
  than the persisted manifest's text — proven via two independent
  adversarial checks (a file added to an area after indexing is still
  found; a file's content modified after indexing is never served stale).
- **`mnemosyne-file-index` CLI verb** (`bin/mnemosyne-file-index.mjs`, ml-08)
  — an operator-triggered rebuild of the Level 4 sub-index, calling ml-06's
  `writeFileStoreIndex` directly (always a full from-scratch walk +
  overwrite, no merge path). Fixed a real bug found during this story: the
  index's own `.mnemosyne` manifest directory was missing from
  `DEFAULT_IGNORED_DIRECTORIES`, which caused a second build to self-index
  its own prior manifest.

### Fixed

- **`docs/layer-architecture-v2-plan.md`'s conflated Layer 1/2/3 table**
  (ml-09) — added a note correcting the document's old table, which had
  mislabeled the harness-sync module as "Layer 1", merged hive-memory's
  KG+vector retrieval into "Layer 2", and merged Graphify's doc-index and
  code-graph into "Layer 3" — none of which match this epic's real 5-level
  taxonomy. The old table is preserved byte-for-byte (purely additive diff);
  the new note disambiguates all three "layer" vocabularies in one place and
  cross-links to `lib/mnemosyne/memory-levels/levels.ts` and this epic's own
  `.pHive/epics/mnemosyne-memory-levels/` ticket set.

### Verification

- Full suite (`npm test`'s vitest + `.mjs` subprocess composition) and
  `npx tsc --noEmit` run clean on this epic's final state, with the sole
  exception of 3 pre-existing, already-independently-documented-as-unrelated
  `test/http-api.mjs` assertion failures on `POST /remember`'s default-layer
  behavior (`ok:true` / `layer:file (default)` / `has provenance` — the
  route's real default is `'vector'`, a `pluggable-layers-implementation`
  epic decision that predates `mnemosyne-memory-levels` entirely; first
  flagged in ml-04's own completion note). Confirmed via a real
  stash-and-reproduce proof: checked out this branch's merge-base with
  `main` (commit `e079b17`, pre-epic), reran the identical full suite +
  `tsc --noEmit` there, and got the exact same 3 failures — nothing else —
  proving they predate this epic and are not caused by it.

## [0.10.0] — 2026-08-16

Full `mnemosyne-persona-ux` epic (`pu-01`..`pu-15`) — a heavy UI/UX
redesign of the Personas panel plus a real agent-assisted "crawl, propose,
human-approve" authoring flow, both driven by a genuine multi-swarm design
pass (3 options → 7 named-lens review → 3 synthesized options → a
cross-checked selection). Every ticket independently verified with real
tests (real subprocesses, real HTTP calls, real disk read-backs, a real
end-to-end loop from a live CLI interview through UI-simulated review to a
committed persona) before merging; a closing design-fidelity review found
4 real, honestly-logged deviations from the chosen design (tracked as a
follow-up, not silently absorbed — see below).

### Added

- **Draft-persona staging/approval infrastructure** — a structurally
  separate, home-rooted draft store (`~/.mnemosyne/persona-drafts`, never
  inside a consuming repo's git tree), addressed by the same `{tier,
  scopeId}` identity as the real persona store, disposed by archive-by-move
  (never a hard delete). New `/persona/draft/*` HTTP routes
  (list/read/propose/approve/discard), a `mnemosyne persona draft
  propose|show|approve|discard` CLI, and matching skill-harness/MCP tool
  wraps — verified leak-proof and consistent across all 4 transports
  (CLI/skill-harness/MCP/HTTP): a discarded draft is unreachable through
  every real-store read path, an approved one becomes visible through all
  of them, and concurrent proposals against the same identity never
  corrupt state.
- **`remember()` fires only on draft approval, never on draft creation** —
  verified end-to-end: a `recall()` query during the pending-review window
  returns nothing; after approval, the same query finds the real, indexed
  content.
- **Bounded crawl-context tool for agent-assisted persona authoring**
  (`crawl-context.mjs`) — an agent proposing a persona now crawls a small,
  capped set of real project signals (never an unbounded drill-down) to
  produce a `sourceSummary` a human reviewer can see and judge before
  approving.
- **Interview skill now defaults to proposing a draft**, not committing
  directly — `skills/mnemosyne-persona-interview` writes via `persona
  draft propose` by default; a `--commit-directly` flag reproduces the old
  (pre-epic) immediate-commit behavior exactly, byte-for-byte, for
  backward compatibility.
- **Personas panel rebuilt** against a genuine multi-swarm design pass's
  chosen option ("Trust-Gated Unified Queue"): a single grouped/filterable
  list (group by Tier/Repo/Status, a status filter, sticky group headers),
  a jargon glossary, status always rendered as real text (never a glyph),
  and `parentRefs` upgraded from inert pointer-only text into an
  interactive-but-still-pointer-only in-page focus jump — never fetching a
  parent's actual content.
- **Draft review/approve UI** — the old single free-text create/edit form
  is retargeted to propose a draft instead of writing directly; a unified
  list shows both agent-proposed drafts (with their `sourceSummary`,
  visibly labeled) and human-typed drafts (without one, never a fabricated
  label); a read-before-edit trust gate (never a `disabled` attribute —
  gating is structural, controls simply don't exist in the DOM until the
  raw proposal has been read) precedes Approve/Discard, each requiring
  explicit confirmation.

### Known gaps (found by this epic's own closing design-fidelity review,
### tracked as follow-up work, not fixed here)

- The status filter defaults to "All" instead of the design's specified
  "Needs review".
- The design's own "central bet" batch-approve mechanism (review N drafts,
  one reload) was never built — each approve/discard today triggers its
  own full reload.
- No persistent post-approval provenance note survives approval, and the
  `Persona` data model has no field to hold one — once approved, an
  agent-proposed persona is indistinguishable from a hand-typed one.
- The repo-hierarchy fix that was the literal deciding factor for choosing
  this design over its alternative is correctly coded but structurally
  unreachable today — no code path in the shipped panel ever fetches
  repo-scoped (`code-architect`) personas or drafts.

## [0.8.0] — 2026-08-16

Full `mnemosyne-persona-wizard` epic (`pw-01`..`pw-17`) — Epic 2 of 2 in the
persona work. Turns Layer 1 from a code-and-CLI-only surface into a real,
browser-usable authoring tool: an operator can now list, view, and create
personas from the standalone UI, and an LLM-driven interview can author a
persona and index its own source material as real memory — the "initial
crawl and feeding" the operator asked for. Every story independently
verified with real tests (real subprocesses, real HTTP calls, real disk
read-backs) before merging; one real, live-breaking CORS preflight gap was
found and fixed during final verification (see below).

### Added

- **Personas panel (view + write) in the standalone UI** — a new panel
  lists every persona (global tiers plus, when a repo is given, that repo's
  `code-architect` personas), rendering a persona's `parentRefs` as
  pointer-only text (never fetching/inlining the parent's actual content —
  the same "query up, never copy down" guarantee Epic 1 enforces
  server-side). A create/edit form, following the existing `add-lane-form`
  convention exactly, writes a new persona via the HTTP route below and
  refreshes the list in place, no manual reload.
- **Memory layer stack panel** — a second, distinct panel shows the
  currently configured memory layer stack (via the already-shipped
  `GET /layers` route) and a view-only Level 0 pointer, kept structurally
  separate from the persona list.
- **`GET`/`POST /persona/:tier/:scopeId` + `GET /persona`** on
  `lib/mnemosyne/server.ts` — Layer 1 persona read/write is now reachable
  over plain HTTP, not just the CLI/MCP/skill-harness. Scoped
  `Access-Control-Allow-Origin` CORS (an allow-list of the UI's own known
  origins, never a wildcard) plus a real preflight `OPTIONS` handler, so
  the UI's write form actually works from a real browser (a gap found
  during this epic's own final verification — every server-side `fetch()`
  test had passed without ever exercising real preflight; see Fixed below).
- **`mnemosyne persona create` (CLI) / `persona_create` (MCP) /
  `persona-create` (skill-harness)** — the fourth write surface joining
  HTTP, all four now proven to funnel through the exact same
  `writeGlobalPersona`/`writeRepoLocalPersona` + `withLock` path via a real
  cross-transport round-trip test, including a genuine cross-transport
  concurrency race (a CLI subprocess and an MCP tool call racing a write to
  the same file) proving no lost updates or corruption.
- **`mnemosyne-persona-interview` skill** — a multi-turn, adaptive
  interview that authors a Layer 1 `Persona` record by conversing with an
  operator, grounded line-by-line in plugin-hive's own
  `kickoff-protocol.md` "Phase 3b: Discovery Questions" pattern (adaptive
  skip, explicit-marker-never-silent-omission persistence, non-blocking
  hard-fail rule). Works at both repo-spinup-lifecycle moments — authoring
  a global-tier persona before any repo exists, and a `code-architect`
  persona once one does — with zero new storage-level work, reusing Epic
  1's two-store split as-is.
- **`resolveRememberScope()`** (`lib/mnemosyne/layer1/persona.ts`) — the
  first real, deterministic mapping from a persona's `{tier, scopeId}` to a
  `remember()` call's scope/tag arguments (tier selects one of four fixed
  `persona-*` lanes; `scopeId` returns as a sanitized tag rather than being
  folded into the scope string, to avoid unbounded per-persona lane
  provisioning). Documented in both a code comment and a design-discussion
  addendum.
- **Crawl-and-feed wiring** — a completed interview now fires a real
  `remember()` call indexing its own source material, scoped via
  `resolveRememberScope()`, proven to fire even for a maximally-skipped
  interview (crawl-and-feed never silently no-ops just because most
  questions were skipped).

### Fixed

- **CORS preflight on `/persona/*`** — `POST /persona/:tier/:scopeId`'s
  JSON body makes it a non-"simple" cross-origin request, so a real browser
  sends an `OPTIONS` preflight before the actual write. `lib/mnemosyne/server.ts`
  had no `OPTIONS` handler at all, so that preflight fell through to the
  404 catch-all with no CORS header — silently blocking the new Personas
  panel's write form in every real browser, despite every unit test (which
  calls `fetch()` server-side and never enforces preflight) passing green.
  Found during this epic's own final verification pass, fixed alongside the
  UI form that surfaced it.

## [0.7.0] — 2026-08-15

Full MCP/skill-harness coverage for the persona CLI shipped in `v0.6.0` —
`persona_sync`/`persona_seed`/`persona_show` are now real tools/actions
whenever Mnemosyne is installed locally (MCP server or the Claude Code
skill harness), not just a standalone CLI. Closes the gap where the new
persona work was only reachable via `bin/mnemosyne persona ...` directly.

### Added

- **`persona_sync` / `persona_seed` / `persona_show` MCP tools**
  (`bin/mnemosyne-mcp.mjs`) — the full Layer 1 persona surface is now
  callable the same way `recall`/`remember`/`grep`/`graph_*` already are:
  as real MCP tools over stdio, verified end-to-end with a real MCP client
  against a real spawned server process (no mocks), including a real
  `$HOME`-sandboxed round trip (seed a global persona, read it back via
  `persona_show`, prove `persona_sync --dry-run` writes nothing).
- **`persona-sync` / `persona-seed` / `persona-show` skill-harness
  actions** (`bin/mnemosyne-skill-helper.mjs`, `skills/mnemosyne-standalone`)
  — same three operations, reachable from a bare Claude Code session via
  the existing skill harness. Unlike every other action in this file
  (which `fetch()` the HTTP API), these are a deliberate, documented
  exception: Layer 1 persona sync/seed/show has no HTTP route at all, so
  they shell out to the already-tested `bin/mnemosyne-persona.mjs` CLI as a
  subprocess instead — no swarm-memory/engine.mjs logic duplicated either
  way.

## [0.6.0] — 2026-08-15

Full `mnemosyne-persona-foundation` epic (`pf-01`..`pf-14`) — Epic 1 of 2 in the
persona work (`mnemosyne-persona-wizard`, Epic 2, is unbuilt and separate: no
LLM-interview wizard or UI ships in this release). Data-driven, two-tier persona
storage replaces the old hardcoded `TIER_CONTENT` map as the source of Layer 1's
tier content, with the old hardcoded path kept fully working as a non-regressive
fallback. Shipped the same way as prior epics: every story independently
verified with real tests (including real subprocess CLI invocations and real
cross-process locking) before merging.

### Added

- **Data-driven, two-tier persona storage** — `top-orchestrator`,
  `company-director`, and `project-orchestrator` personas now live in a new
  GLOBAL store (`~/.mnemosyne/personas/<tier>/<scopeId>.yaml`, not repo-scoped,
  not git-committed); `code-architect` personas live in a new REPO-LOCAL store
  (`<repoRoot>/.mnemosyne/personas/<scopeId>.yaml`, git-committed alongside the
  code it describes). `getPersonaContent` is the single content-resolution
  entry point `sync.ts` now calls, dispatching on the tier/store split; when no
  persona is seeded yet for a given tier/scopeId it falls back to the original
  hardcoded `TIER_CONTENT`, with a loud (non-silent) warning, so a bare install
  needs no seeding step to keep working.
- **Query-up pointer rendering, never copy-down** — a `code-architect` persona
  can name parent-tier context via `parentRefs` (`{tier, scopeId}` pairs). The
  rendered output for such a persona includes a "Parent context (query up)"
  section naming each parent's tier and scopeId plus a fetch instruction — it
  never inlines the parent's actual content. Verified by real tests against
  real parent personas written to a real (temp) global store: the parent's
  distinctive body text is proven absent from the rendered/synced output, for
  every tier combination and, since this release, across the full real-world
  fixture corpus (not just one example).
- **`mnemosyne persona sync` / `seed` / `show` CLI verbs**
  (`bin/mnemosyne-persona.mjs`, `bin/mnemosyne-persona-seed.mjs`) — `sync`
  writes the resolved persona content into a repo's harness file(s)
  (`CLAUDE.md`/`AGENTS.md`/`GEMINI.md`), with `--dry-run` support (zero
  filesystem writes, byte-identical preview to a real run); `seed` populates
  the global store from the old hardcoded `TIER_CONTENT`, proven
  byte-for-byte equivalent (modulo wrapping) to the pre-migration rendered
  output — a non-regressive cutover, not a rewrite; `show <tier> <scope-id>`
  is the on-demand fetch surface a `parentRefs` pointer instructs an agent to
  use.
- **Advisory file locking** (`lib/mnemosyne/layer1/lock.ts`) — a
  zero-third-party-dependency exclusive lock (`fs.writeFileSync(..., { flag:
  'wx' })`, with stale-lock takeover) now guards every persona-store write and
  every `syncHarnessFile` read-splice-write sequence. Closes a real,
  design-discussion-documented TOCTOU race: two overlapping sync invocations
  against the same file, previously uncoordinated between their read and their
  final write, could corrupt or duplicate the managed block. Verified with a
  real two-OS-process race test against a real-world fixture, not a synthetic
  counter file: the two invocations' critical sections provably never overlap
  in wall-clock time, and no lock file is left behind afterward.

### Fixed

- `block.ts`'s managed-block splice (`spliceManagedBlock`/
  `extractManagedBlockBody`) paired the FIRST `BLOCK_START` with the FIRST
  `BLOCK_END` (`indexOf`) instead of the LAST well-formed pair
  (`lastIndexOf`). A file that had accumulated a stray, never-closed
  `BLOCK_START` ahead of the real block (e.g. an interrupted manual paste)
  would have that stray marker wrongly treated as the real block's start on
  the next sync, silently deleting every human-authored line trapped between
  it and the real end marker. Found via a real-world fixture built specifically
  to exercise this shape (`gemini-md-partial-marker.md`); fixed by switching
  both functions to `lastIndexOf`. This fix benefits every consumer of
  `block.ts`, not just persona sync — it is the general-purpose managed-block
  splicing module every harness-file sync in this project shares.

## [0.5.0] — 2026-08-15

Full `mnemosyne-keyword-recall` epic (`kw-01`..`kw-03`) — closes a real, confirmed gap
found by `docs/qdrant-hybrid-retrieval-experiment.md`'s hands-on testing: dense-vector
semantic search cannot reliably distinguish near-identical exact identifiers (e.g. a
real ticket ID like `PAN-8968` vs. `PAN-7909` in this project's own memory corpus).
`swarm-memory grep` already found these correctly — the actual defect was that
`recall()`'s escalation logic only tried keyword search on zero vector hits, so a
query returning confidently-wrong semantic matches never got a chance to find the
real answer. Shipped the same way as `v0.3.0`/`v0.4.0`: every story independently
verified with real tests and real live-server checks against production data before
merging.

### Fixed

- **`recall()` now runs keyword search alongside vector search for every call**, in
  both implementations — the JS zero-dep server (`src/engine.mjs`) and the TS client
  (`lib/mnemosyne/client.ts`, via a new opt-in `KeywordLayerAdapter`/`"keyword"`
  layer). Not a sequential zero-hit escalation and not hybrid score-fusion — both are
  queried in parallel and merged, with a hit found by both paths deduped and tagged
  (`match_type: "both"` / `also_matched`) rather than either being silently dropped.
  Verified live: a real query for a real ticket ID now correctly returns the exact
  match via the keyword layer, alongside (not instead of) the wrong-but-plausible
  semantic neighbors that used to be the only result.
- Real regression coverage added for the exact failure shape (near-identical IDs
  sharing one template, mirroring the real corpus's `PAN-XXXX` pattern) as a
  synthetic, hermetic fixture shared by both implementations' test suites — so this
  can't silently regress again.

## [0.4.0] — 2026-08-14

Full `mnemosyne-crossrepo-defaults` epic (`cr-01`..`cr-04`) — Graphify promoted to
the default code-graph layer, and a new pluggable layer for the one real
cross-repo signal Graphify's own merge can't see. Shipped via the same
overnight autonomous execute/verify loop as `v0.3.0`; every story independently
verified (real tests, real subprocess proof, real diffs read) before merging.

### Added

- **Graphify is now the default code-graph layer** (both the TS client and the
  zero-dep JS server) — `la-10`'s real A/B benchmark found the old in-house
  `code-graph` layer's backing store held zero nodes from a real target repo at
  all (22 nodes total, from an unrelated repo), while Graphify indexed the real
  codebase. The promotion is a **soft default**: when nothing is explicitly
  configured and the `graphify` binary isn't installed, it falls back to the old
  `code-graph` layer with a loud warning rather than hard-failing — a bare
  install still needs no external binary. An *explicit* `MNEMOSYNE_LAYERS`
  request for `graphify` still fails loudly if the binary is missing, exactly as
  before — no silent downgrade for a deliberate choice. `code-graph` stays fully
  registered and selectable.
- **Cross-repo shared-identifier linker** (`"crossref-linker"`, a new optional
  layer) — real research this release, not speculation: Graphify's own
  cross-repo graph merge (`graphify global`/`merge-graphs`) was tested against
  three separate real repo pairings and found **zero** cross-repo edges every
  time whenever the real relationship was a network API or shared external SaaS
  backend rather than a shared imported package. This layer closes that gap for
  one real, validated case — cross-referencing schema/type *definition* sites
  against *query/usage* sites by shared string identifier. Ships with one
  built-in scheme (`"sanity"`), proven against a real link a hand-written
  prototype found and this layer now detects automatically: a Sanity document
  type defined in one repo, queried via GROQ in another. Multi-repo by design
  (every other layer scopes to one `repoRoot`; this one takes a list) — never
  invoked unless a consumer explicitly configures it.
- **Single-layer configs, proven not assumed** — real subprocess tests confirm
  pure-vector-only, pure-file-only, graphify-only, and crossref-linker-only
  `MNEMOSYNE_LAYERS` configs each work standalone with zero cross-layer
  leakage (verified via process/output inspection, not just response shape).
  Mnemosyne's customizable-layer promise is now backed by real tests, not just
  registry code that was assumed to behave correctly.

### Fixed

- `POST /remember`'s layer-name validation was stale against the real `Layer`
  union — explicitly targeting an already-shipped optional layer by name (e.g.
  `graphify` or `crossref-linker`) was wrongly rejected as `invalid_layer`
  instead of the correct `layer_not_writable` for a real, live, recall-only
  layer. Found via the single-layer-config proof work above.

## [0.3.0] — 2026-08-14

Full `mnemosyne-layer-architecture-v2` epic (`la-00`..`la-11`) — flight-aware memory,
Graphify as a real multi-language code+doc graph layer, and a harness-agnostic
enforcement mandate. Shipped via an overnight autonomous execute/verify loop; every
story independently verified (real tests re-run, real git operations exercised, real
diffs read) before merging forward — see `docs/layer-architecture-v2-plan.md` for the
full design.

### Added

- **Flight-aware memory** — every write now carries a `status`
  (`provisional` | `confirmed` | `superseded`) and `source_ref` (`branch`, `commit_sha`,
  `pr_url`), auto-detected from real git context. Work on a non-default branch is
  `provisional` (true for that branch only) until merged; recall defaults to
  confirmed-only across branches/agents, but a caller always sees its own in-flight
  `provisional` writes on its own branch. Nothing is ever deleted on supersede — a
  rejected approach stays queryable.
- **Pluggable lifecycle-trigger system**, local git hooks first — `bin/mnemosyne-install-git-hooks`
  installs a real `post-merge` hook (promotes matching `provisional` entries to
  `confirmed` on a real merge) and a `reference-transaction` hook (supersedes entries
  on branch deletion/abandonment). Deliberately not GitHub-Actions-based; the adapter
  interface stays open for future trigger sources (ticket-queue transitions, etc.).
  Each promote/supersede transition also writes an outcome/lesson entry (merge shape,
  real commit messages) back into memory.
- **Memory-lifecycle compliance audit** (`bin/mnemosyne-audit-lifecycle`) — the backstop
  for the git-hook system's own documented gap (hooks only fire on the machine where a
  merge happens). Independently re-derives, from real git state
  (`git merge-base --is-ancestor`), whether a still-`provisional` entry should already
  be `confirmed`; auto-remediates only on structurally-proven cases, flags anything
  merely plausible for manual review, and logs every remediation with the exact
  evidence that justified it.
- **Graphify adapter** (`lib/mnemosyne/layers/GraphifyLayerAdapter.ts`) — a new
  `"graphify"` layer (alongside, not replacing, `"code-graph"`) giving real
  multi-language (Python/TS/JS/Go/Rust/Java/C/C++/Ruby/C#/Kotlin/Scala) AST-based code
  structure and line-addressable markdown doc indexing, no LLM required. A real A/B
  benchmark (`benchmarks/layer-ab-test.ts`) found the existing in-house `code-graph`
  layer's backing store held zero nodes from this repo at all (22 nodes total, all from
  an unrelated repo) — Graphify is the recommended replacement, retirement tracked as a
  separate future story.
- **Level 0 — operator-global rules** (`~/.mnemosyne/level0-rules.md`) and **Layer 1 —
  role-scoped meta-file sync** (`lib/mnemosyne/layer1/`) — an idempotent generator that
  syncs a single source of truth into every harness's own native auto-load file
  (`CLAUDE.md`/`AGENTS.md`/`GEMINI.md`), always prepended with the operator's global
  rules (git workflow discipline, etc.), then tier-specific content
  (top-orchestrator/company-director/project-orchestrator/code-architect). Includes a
  real enforcement mandate — recall-on-entry and remember-on-exit are now wired into a
  real Claude Code hook, not just documented as a should-do.

### Fixed

- `graph_impact`/`graph_deps` MCP tools (`bin/mnemosyne-mcp.mjs`) silently always
  queried `node=undefined` regardless of caller input — a parameter-destructuring bug
  in how they were wired into `wrapAction`. Found and fixed while building the Graphify
  MCP bridge.

## [0.2.0] — 2026-08-13

### Added

- **Standalone UI** (`GET /ui`) — zero-dep browser shell over the existing HTTP
  service: liveliness + read-only settings, lanes (scopes) browser with
  add-lane, collections search (recall/grep with full provenance), a
  vanilla-SVG impact-graph view, and Operations panel (targeted reindex +
  local-cache refresh — deliberately never a Qdrant wipe).
- **Claude Code skill harness** (`skills/mnemosyne-standalone/`,
  `bin/mnemosyne-skill-helper.mjs`) — lets a bare Claude Code session drive a
  standalone Mnemosyne instance (auto-starts the service if not already
  running) without Pantheon present.
- **MCP server** (`bin/mnemosyne-mcp.mjs`) — the third standalone harness
  surface. Exposes `recall`, `remember`, `grep`, `reindex`, `graph_stats`,
  `graph_edges`, `graph_impact`, `graph_deps` as MCP tools over stdio, for
  any MCP-compatible client (Claude Code, Claude Desktop, T3 Chat, etc.).
  Registered as this repo's own project-scoped MCP server (`.mcp.json`).
- New HTTP endpoints: `GET /config`, `GET /search`, `GET /graph/*`,
  `POST /lanes`, `POST /index`, `POST /cache/refresh`.
- Real, live-verified benchmark (`npm run benchmark:recall-vs-find`) proving
  recall beats a full-file-read "find" baseline on token cost.

### Fixed

- `lib/mnemosyne/client.ts`'s `MnemosyneClient.remember()` was a stub
  returning fake success with no real write. Now delegates to a real
  vector-layer write path (mirrors `src/engine.mjs`'s proven pattern:
  additive note write + `swarm-memory index --no-prune`, loud failure on
  any error).
- `benchmarks/recall-vs-find.ts` never awaited its `recall()` call and used
  a hardcoded fake "find" baseline; now measures both sides for real.
- Reconciled a significant `main`/`dev` divergence (77 commits) — `dev`'s
  TypeScript layer-adapter implementation (file/vector/code-graph layers,
  continuous indexing, Minerva-integration library) is now unified with the
  zero-dep JS HTTP service on one history.

### Changed

- `north_star` success criteria reframed: standalone-first via any harness
  (hooks/MCP/skillsets) is the actual target, not bespoke per-god wiring.

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>

# PANT-2576 plan: Mnemosyne holds people

Checked against `dev` at b887485 (2026-12-20). The ticket was written against 8ae2f0d; two things it says have moved since:

- **Auth.** The ticket says `/recall`, `/search`, `/grep`, `/remember`, `/ingest` need no login. Since PANT-1398 / PANT-2074 (`src/api-auth.mjs`) every route except `/health`, `/healthz` and `/ui` needs `MNEMOSYNE_API_TOKEN`, and writes need `MNEMOSYNE_ADMIN_TOKEN`. With no token set, loopback callers still get in. What is still missing is the point of the ticket: there is **one** token for everything, so a token given to a receptionist reads every scope. pp-01 adds keys that reach one space and nothing else.
- **A local store exists.** `src/embedded/store.mjs` (PANT-2175) is a one-file SQLite store with FTS5 and vectors, per `MNEMOSYNE_HOME`. The default vector path is still `swarm-memory` over Qdrant Cloud (README).

## Operator answers (both settled; see `epic.yaml`)

- D58 (locked 2026-12-15): the wall is the **install**, not each receptionist; inside it, **levels**, and each receptionist key gets only its levels. So "a space per client" = a space per Cardea install, and keys carry level grants.
- D59 (locked 2026-12-15): callers' words stay on this machine unless the operator picks a remote store later.

## Shape

- A **space** has an id, a name, and keys. A key is stored hashed (sha256 + timingSafeEqual, like `api-auth.mjs`), shown once at creation, and grants a set of level ids for read and for write. The admin token creates/revokes spaces and keys and can run forget; it is the operator's view.
- Routes live under `/spaces/:space/...`. A space key is accepted **only** there; on every other route it is treated as no token at all (403). A key of space A on `/spaces/B/...` gets 404 (do not confirm B exists).
- Each space owns its own directory under `MNEMOSYNE_HOME/spaces/<id>/` with one SQLite file for records, conversations, keyword index, vectors and links. Deleting is then a matter of rows in one file plus `VACUUM`, and the byte-level test reads that directory.
- Vectors: local only. Default is the embedded store (`src/embedded`) per space; a local Qdrant is allowed when its URL is loopback / private and the operator opts in; any other URL (Qdrant Cloud) is refused unless `people.allow_remote_vectors = true` is set by the operator. Nothing goes through `engine.mjs` / `swarm-memory`.

## Order and stages

| Stage | Story | Can merge alone because |
|---|---|---|
| 1 | pp-01 spaces with keys | admin routes + gate, tested on its own |
| 2 | pp-02 exact records | put/get under a space |
| 3 | pp-03 forget | deletes what pp-02 stores, with the report |
| 4 | pp-04 search | adds the search layer and extends forget to it |
| 5 | pp-05 links | adds the links layer and extends forget to it; after pp-04 so the two do not collide on the space schema |

## Grill (risks found while planning)

1. **Writes through the old path.** `/remember` and `/ingest` reroute client data by markers (`client-guard.mjs`). A space key must not reach them at all, and the people code must not call them, or a caller's words land in a Qdrant Cloud collection that forget cannot reach. Covered by a test per story.
2. **SQLite leaves bytes behind.** Deleted rows stay in free pages and in the WAL until `VACUUM` and a checkpoint; FTS5 keeps its own shadow tables. Forget must checkpoint (TRUNCATE) and `VACUUM`, and the byte test must scan `*.sqlite`, `-wal`, `-shm` and any other file in the space dir. Secure-delete pragma on.
3. **Logs and metrics.** `src/observability` counts requests by scope; request bodies, person ids and query text must not be logged for space routes, or forget leaves copies. The byte test also scans the service log written during the test.
4. **Person id.** Cardea sends its own contact id (one per install, D58). Mnemosyne treats it as opaque, bounded (<=128 chars, no `/`), never a file name.
5. **Levels.** A record carries one level id; a key reads only records in its granted levels. Forget ignores levels (it removes the person everywhere in the space).
6. **Instance isolation.** Several Mnemosyne instances on one machine already use separate `MNEMOSYNE_HOME`s (`src/instance.mjs`); spaces live under that home, so instances never share spaces.

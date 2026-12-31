// server.mjs — Mnemosyne HTTP surface (the memory god's API).
//
// Transport-only: parses requests, delegates every memory op to engine.mjs
// (which wraps the swarm-memory CLI over the live Qdrant SSOT), and shapes the
// JSON response. Zero third-party deps — Node's built-in http, so it just runs.
//
//   GET  /                 -> service info JSON (programmatic callers) OR a
//                              302 to /ui (browser navigations — see below)
//   GET  /ui, /ui/*        -> static standalone UI shell (zero-dep, no build step)
//   GET  /health           -> engine self-test (Qdrant/embedder/graph) + per-scope
//                             collection existence (status: "degraded" on a missing one)
//   GET  /healthz          -> liveness alias (always 200 if the process is up)
//   GET  /scopes           -> configured scopes + escalation ladders
//   GET  /config           -> read-only effective config (qdrant_url, embedder, scopes)
//   POST /recall  {query, scope?, hits?, escalate?, min_score?, radius?, cwd?,
//                   cross_branch_provisional?} -> cwd/cross_branch_provisional
//                   are la-05-recall-status-filtering's flight-status filter
//                   options: cwd resolves the CALLER's own current git branch
//                   (default recall excludes cross-branch `provisional`/
//                   `superseded` entries, but always includes the caller's
//                   own-branch provisional writes); cross_branch_provisional
//                   is the explicit opt-in to see cross-branch entries too.
//   POST /remember {text, scope?, tag?, cwd?, status?, source_ref?} -> cwd
//                   (la-04) resolves the git context (branch/commit) a write's
//                   flight status is auto-detected from; defaults to this
//                   process's own cwd. status + source_ref (PANT-977) skip
//                   auto-detection for callers with no git checkout.
//                   PANT-2069: a write to `top` carrying a client marker
//                   (FFE ref, firefly-events repo/cwd/branch, `client`) is
//                   rerouted to the client's scope and the response says so
//                   in `rerouted`; 422 when that scope isn't registered. A
//                   client-marked doc in an /ingest to `top` is a 422.
//                   See src/client-guard.mjs.
//   POST /ingest  {scope, docs:[{path, text, metadata?}], status?, source_ref?}
//                   -> PANT-1046: chunked .md/.txt ingest into any scope-map
//                   scope (client or repo), deduped by content hash, each
//                   chunk written through remember(). See src/ingest.mjs.
//   POST /lanes   {name, collection, ladder?} -> add-only config.toml write
//
//   Write auth (first-cut-trust t1k): POST /remember, /ingest, /lanes,
//   /index, /reindex and /events/repo-merged need MNEMOSYNE_ADMIN_TOKEN as
//   `Authorization: Bearer <token>` (401 otherwise). With no token set, only
//   loopback callers may write (403 otherwise). MNEMOSYNE_OPEN_REMEMBER=1
//   keeps plain POST /remember open for agent hooks. Reads stay open. See
//   writeGate() below.
//   POST /collections {scope} -> PANT-983: creates a registered scope's Qdrant
//                     collection (additive-only, idempotent). Off unless
//                     MNEMOSYNE_ADMIN_TOKEN is set (403); then it needs
//                     `Authorization: Bearer <token>` (401). See
//                     createCollectionRoute() below.
//   GET  /note    ?source=<note>&chunk=&lines=a-b  (alias: GET /notes/:source)
//                    -> PANT-838: the stored note text + provenance for a
//                       `mnemosyne://note/<source>` recall ref. source is a
//                       bare file name in the notes dir; any path segment /
//                       traversal is a 400, an unknown note a 404.
//   GET  /search  ?q=&scope=&mode=recall|grep&hits=&escalate=&min_score=&radius=
//                    -> thin dispatcher to recall()/grep() for the UI's Search panel
//   GET  /graph/stats            -> graph size + origin breakdown (swarm-memory graph stats)
//   GET  /graph/edges  ?node=    -> list edges, optionally touching `node` (graph edges)
//   GET  /graph/impact/:node ?depth= -> reverse closure: what's affected if :node changes
//   GET  /graph/deps/:node   ?depth= -> forward closure: what :node depends on
//                    -> READ-ONLY graph exploration. `graph add`/`graph remove` (the
//                       graph's mutation verbs) are never wrapped or reachable here.
//   POST /index   {collection, paths[]} -> TARGETED reindex: `swarm-memory index
//                     <collection> <paths...>`, CLI's DEFAULT pruning (never
//                     --no-prune). Requires an explicit operator-selected collection
//                     + >=1 path; no reindex-everything mode. Synchronous.
//   POST /cache/refresh -> LOCAL-ONLY: clears engine.mjs's in-memory scopeMap cache.
//                     Touches zero external state (not Qdrant, not config.toml, not
//                     graph.sqlite) and spawns zero subprocesses. See "Refresh config
//                     cache" in SERVICE.md — never confuse this with data deletion.
//   POST /reindex {scope, directory?} -> BULK reindex: scans `directory` for
//                     .ts/.md/.yaml files and indexes each into `scope`'s
//                     collection. Async — returns 202 {job_id, scope, status}
//                     immediately; a second call for a scope that's already
//                     running returns the existing job_id. `directory` must be
//                     under MNEMOSYNE_REINDEX_ROOTS (else 403). Distinct from
//                     POST /index above — see SERVICE.md's "Two reindex paths".
//   GET  /reindex          -> recent reindex jobs, newest first (in memory)
//   GET  /reindex/:job_id  -> one job: {status: running|succeeded|failed,
//                     files_scanned, files_indexed, errors, started_at, finished_at}
//   POST /events/repo-merged {repo, ref} -> maps repo -> {scope, directory}
//                     via MNEMOSYNE_REPO_SCOPES and starts a reindex job (the
//                     event-driven entry point Pantheon calls on merge; 422
//                     for an unmapped repo). See src/reindex-jobs.mjs.
//   POST /events/pantheon {type, payload, timestamp, source, correlationId}
//                     -> Pantheon bus callback (PANT-1633). Mnemosyne subscribes
//                     at startup to release:published + deploy:succeeded when
//                     PANTHEON_API_URL is set. No token (the bus signs nothing):
//                     loopback/private-network peers only (else 403). Each event
//                     is confirmed against core-api's event log and deploy
//                     history/releases before one note is stored in the
//                     product's scope (201); unconfirmed -> 422, nothing stored;
//                     a release core-api has not listed yet -> 202, re-checked.
//                     See src/release-memory.mjs.
//   GET  /metrics  ?format=json -> in-process request metrics for /recall,
//                     /remember, /grep, /reindex by scope + outcome, in the
//                     Prometheus text format (JSON with ?format=json). See
//                     src/observability/http-metrics.mjs and docs/observability.md.
//
// GET / content negotiation: no consumer in this repo (hooks/lib/mnemo-client.mjs,
// test/smoke.mjs, lib/mnemosyne/client.ts) depends on GET /'s bare path today, and
// Node's fetch() sends `Accept: */*` when the caller doesn't set one — so the
// existing JSON info blob stays the default response for any caller that doesn't
// explicitly say it wants HTML. Only an Accept header containing "text/html" (real
// browsers always send this) redirects to /ui. This preserves the JSON contract for
// every existing and future programmatic caller with no route change required on
// their end.
//
// Request bodies are capped at 4 MB (413 above that). SIGTERM/SIGINT drain
// in-flight requests for up to MNEMOSYNE_SHUTDOWN_GRACE_MS (default 10s)
// before exiting 0 — see "Graceful shutdown" at the bottom of this file.
//
// PORT env (default 8477). MNEMOSYNE_HOST env (default 127.0.0.1): the
// interface to bind. Every route except GET /health, GET /healthz and the
// static /ui shell needs MNEMOSYNE_API_TOKEN (or MNEMOSYNE_ADMIN_TOKEN) as
// `Authorization: Bearer <token>`; with no API token set, only loopback
// callers are served, and only when bound to loopback: on a non-loopback bind
// with no token every non-public route answers 403 (PANT-2074). See
// src/api-auth.mjs (PANT-1398).

import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  health,
  scopes,
  recall,
  remember,
  rememberBatch,
  forgetLink,
  ensureLayerScope,
  linkNoteFile,
  validateLink,
  grep,
  scopeMap,
  addLane,
  graphStats,
  graphEdges,
  graphImpact,
  graphDeps,
  reindexPaths,
  reindex,
  resetScopeMapCache,
} from "./engine.mjs";
import {
  isGraphifyConfigured,
  graphifyStatsAction,
  graphifyEdgesAction,
  graphifyImpactAction,
  graphifyDepsAction,
} from "../bin/graphify-bridge.mjs";
import { readNote } from "./refs.mjs";
import { peopleVectors } from "./people-vectors.mjs";
import { forgetLinkEnd } from "./people.mjs";
import { createSpaces, createSpacesHandler, isSpaceKeyBearer, parseSpacesPath } from "./spaces.mjs";
import {
  collectionExists as qdrantCollectionExists,
  createCollectionAndScope as qdrantCreateCollectionAndScope,
  listCollections as qdrantListCollections,
} from "./collection-exists.mjs";
import { isEmbeddedBackend, readConfig, resolveEmbeddingConfig, resolveMinScore, resolveVectorBackend } from "./embedded/config.mjs";
import { listCollections as embeddedListCollections } from "./embedded/engine.mjs";
import { lookup as lookupLayers } from "./lookup.mjs";
import { createScopeHealthCheck, healthStatus } from "./scope-health.mjs";
import {
  checkLayerWriter,
  describeLayers,
  ensureLayers,
  loadLayerFile,
  requestWriter,
} from "./layer-file.mjs";
import {
  createReindexJobs,
  normalizeRepo,
  parseReindexRoots,
  parseRepoScopes,
  resolveAllowedDirectory,
} from "./reindex-jobs.mjs";
import { createHttpMetrics } from "./observability/http-metrics.mjs";
import { createIngest } from "./ingest.mjs";
import { guardSharedScopeWrite } from "./client-guard.mjs";
import { resolveIndexTargets } from "./index-guard.mjs";
import {
  bearerMatches,
  createApiGate,
  localPeerCheck,
  isProxiedRequest,
  noTokenWarning,
  readAdminToken,
  readApiToken,
  resolveHost,
} from "./api-auth.mjs";
import {
  applyInstanceEnv,
  assertHomeFree,
  assertLocalOnly,
  localOnlyMark,
  authRequired,
  instanceRecord,
  prepareHome,
  removeInstanceFile,
  resolveInstance,
  teeConsoleToFile,
  warnReservedPort,
  writeInstanceFile,
} from "./instance.mjs";
import { exitWithParent } from "./parent.mjs";
import { createCallerTokenSource, createPantheonClient, resolvePantheonApiUrl } from "./pantheon-client.mjs";
import {
  DEFAULT_CALLBACK_URL,
  DEFAULT_EVENTS_PATH,
  createReleaseMemory,
  isPrivateNetworkPeer,
  startReleaseSubscription,
} from "./release-memory.mjs";

// The port actually bound: updated after listen() (--port 0 picks a free one).
let PORT = Number(process.env.PORT || 8477);

// PANT-2174: the MnemosyneClient API (lib/mnemosyne/server.ts) is mounted here.
export const CLIENT_API_PREFIX = "/client";

// Loaded on first use through tsx: the TypeScript sources need it, and the
// Tauri bundle ships neither lib/ nor tsx, so there /client/* answers 503
// while every other route works.
let clientApiPromise = null;
function loadDefaultClientApi() {
  if (!clientApiPromise) {
    clientApiPromise = (async () => {
      const { tsImport } = await import("tsx/esm/api");
      const mod = await tsImport("../lib/mnemosyne/server.ts", import.meta.url);
      return mod.handleClientApiRequest;
    })();
    clientApiPromise.catch(() => {
      clientApiPromise = null;
    });
  }
  return clientApiPromise;
}

// Files per `swarm-memory index` call when POST /index expands a directory.
const INDEX_BATCH_FILES = 200;

// Routes metered by GET /metrics. Keyed by route so the finish hook below can
// meter every outcome, including errors thrown before a handler reads its body.
const METERED_ROUTES = {
  "POST /recall": "recall",
  "POST /remember": "remember",
  "POST /remember/batch": "remember",
  "POST /forget": "forget",
  "POST /grep": "grep",
  "POST /reindex": "reindex",
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The deployed build's real version, so /health and / say which build is live.
// The desktop bundle ships package.json as a resource (src-tauri/tauri.conf.json);
// if it's ever missing, report "unknown" rather than refuse to start.
function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}
const PACKAGE_VERSION = readPackageVersion();
const SERVICE = { god: "mnemosyne", role: "memory", version: PACKAGE_VERSION };
const UI_DIR = path.resolve(__dirname, "..", "ui");

const STATIC_CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
};

// Serves a file from ui/ by request pathname (which is prefixed with /ui).
// "/ui" and "/ui/" both resolve to index.html. Path-traversal safe: the
// resolved path must stay inside UI_DIR.
const UI_VIEW_ROUTE = /^[a-z][a-z-]*\/?$/;

async function serveUiAsset(res, pathname) {
  const rel = pathname === "/ui" || pathname === "/ui/" ? "index.html" : pathname.slice("/ui/".length);
  const filePath = path.resolve(UI_DIR, rel);
  if (filePath !== UI_DIR && !filePath.startsWith(UI_DIR + path.sep)) {
    return send(res, 403, { error: "forbidden", route: `GET ${pathname}` });
  }
  try {
    const body = await readFile(filePath);
    const ext = path.extname(filePath);
    const contentType = STATIC_CONTENT_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "content-type": contentType, "content-length": body.length });
    return res.end(body);
  } catch (e) {
    if (e.code === "ENOENT") {
      // A view route (/ui/search, /ui/graph, ...) is the same shell: ui/app.js
      // reads the path and shows that view. Only extension-less, single-segment
      // names fall back, so a missing asset (/ui/missing.css) still 404s.
      if (UI_VIEW_ROUTE.test(rel)) return serveUiAsset(res, "/ui");
      return send(res, 404, { error: "not found", route: `GET ${pathname}` });
    }
    throw e;
  }
}

function send(res, status, body) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const OVERSIZE_LINGER_MS = 1000;

function payloadTooLarge() {
  return Object.assign(new Error(`payload too large (limit ${MAX_BODY_BYTES} bytes)`), {
    status: 413,
    tooLarge: true,
  });
}

// Oversized bodies reject with a 413 and stop being buffered. A declared
// Content-Length over the limit is refused before a single byte is read;
// a chunked body is cut off as soon as it crosses the limit. The request
// itself is destroyed once the 413 has been sent (see the catch below).
function readJson(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return reject(payloadTooLarge());
    }
    const chunks = [];
    let size = 0;
    const onData = (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.off("data", onData);
        req.pause();
        chunks.length = 0;
        return reject(payloadTooLarge());
      }
      chunks.push(c);
    };
    req.on("data", onData);
    req.on("end", () => {
      const buf = Buffer.concat(chunks).toString("utf8");
      if (!buf.trim()) return resolve({});
      try {
        resolve(JSON.parse(buf));
      } catch {
        reject(Object.assign(new Error("invalid JSON body"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw Object.assign(new Error("invalid percent-encoding in path"), { status: 400 });
  }
}

// POST /collections' gate. Reindex never creates collections, and creating
// Qdrant infra from an unauthenticated route stays out of scope, so this
// route is off by default and only answers a caller holding the operator's
// MNEMOSYNE_ADMIN_TOKEN.
function adminTokenMatches(req, token) {
  return bearerMatches(req, token);
}

function isTruthyEnv(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

/**
 * Builds the HTTP server without listening. `overrides` replaces the reindex
 * wiring (tests inject a stubbed reindex() and their own roots/repo map);
 * everything else always goes through engine.mjs.
 */
// PANT-2175: per-call dispatch between the Qdrant collection helpers and the
// embedded store. In an embedded home a collection exists implicitly (it is a
// column in <home>/vectors/index.sqlite, created on first write), so "create"
// only has to confirm the scope is mapped.
function listCollections(wanted) {
  return isEmbeddedBackend() ? embeddedListCollections(wanted) : qdrantListCollections(wanted);
}
function collectionExists(name) {
  return isEmbeddedBackend() ? Promise.resolve(true) : qdrantCollectionExists(name);
}
function createCollectionAndScope(name, scope) {
  if (!isEmbeddedBackend()) return qdrantCreateCollectionAndScope(name, scope);
  return Promise.resolve({
    scope,
    collection: name,
    collection_created: false,
    scope_mapped: false,
    ok: true,
    detail: `embedded store: collection '${name}' needs no creation`,
  });
}

// mn-02: the scope a note saved by link lives in (its header's scope=), or
// null when there is no such note or the link is not valid.
async function linkNoteScope(link) {
  try {
    validateLink(link);
    const head = (await readFile(linkNoteFile(link), "utf8")).split("\n", 1)[0];
    const m = /\sscope=(\S+)/.exec(head);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function createMnemosyneServer(overrides = {}) {
  // mn-05 (mnemosyne#101): an instance home only reindexes folders inside
  // itself, and a reindex there is a safe rebuild (new copy, count check,
  // swap). With no MNEMOSYNE_REINDEX_ROOTS the home is the only root.
  const instanceHome = overrides.home !== undefined ? overrides.home : process.env.MNEMOSYNE_HOME || null;
  const reindexRoots =
    overrides.reindexRoots ||
    (instanceHome && !String(process.env.MNEMOSYNE_REINDEX_ROOTS || "").trim()
      ? [path.resolve(instanceHome)]
      : parseReindexRoots(process.env.MNEMOSYNE_REINDEX_ROOTS));
  const repoScopes = overrides.repoScopes || parseRepoScopes(process.env.MNEMOSYNE_REPO_SCOPES);
  const resolveScopes = overrides.scopeMap || scopeMap;
  // mn-02 (mnemosyne#101): the instance's layer file (<home>/layers.json),
  // or null. The entry point validates it and creates the layers before
  // listening, then hands both in; with no file nothing changes.
  const layerFile = overrides.layerFile !== undefined ? overrides.layerFile : loadLayerFile(process.env.MNEMOSYNE_HOME || null);
  const layerState = overrides.layerState || {};
  const adminToken = overrides.adminToken !== undefined ? overrides.adminToken : readAdminToken();
  const openRemember =
    overrides.openRemember !== undefined ? overrides.openRemember : isTruthyEnv(process.env.MNEMOSYNE_OPEN_REMEMBER);
  // PANT-1398: every route but /health, /healthz and the /ui shell needs the
  // API token (or the admin token). See src/api-auth.mjs.
  const apiToken = overrides.apiToken !== undefined ? overrides.apiToken : readApiToken();
  // PANT-2074: a loopback socket behind a reverse proxy is not a local caller,
  // and when the server is bound to a non-loopback interface the source
  // address is not trusted at all (container NAT, rootlessport and port
  // forwarders can make every caller look like 127.0.0.1).
  const bindHost = overrides.host !== undefined ? overrides.host : resolveHost();
  const instanceId = overrides.instanceId || null;
  const isLocalPeer = overrides.isLocalPeer || localPeerCheck(bindHost);
  const apiGate = createApiGate({ apiToken, adminToken, isLocalPeer });
  const scopesFn = overrides.scopes || scopes;
  const recallFn = overrides.recall || recall;
  const grepFn = overrides.grep || grep;
  const rememberFn = overrides.remember || remember;
  const rememberBatchFn = overrides.rememberBatch || rememberBatch;
  const forgetLinkFn = overrides.forgetLink || forgetLink;
  const addLaneFn = overrides.addLane || addLane;
  const loadClientApi = overrides.loadClientApi || loadDefaultClientApi;
  const reindexPathsFn = overrides.reindexPaths || reindexPaths;
  const createCollection = overrides.createCollectionAndScope || createCollectionAndScope;
  const resetScopes = overrides.resetScopeMapCache || resetScopeMapCache;
  const engineHealth = overrides.health || health;
  // PANT-2175: the Qdrant collection helpers are Python + qdrant-client;
  // an embedded instance has no Qdrant, so they are swapped per call.
  const checkScopes = createScopeHealthCheck({
    scopeMap: resolveScopes,
    listCollections: overrides.listCollections || listCollections,
    maxAgeMs: Number(process.env.MNEMOSYNE_SCOPE_CHECK_MAX_AGE_MS || 5 * 60_000),
  });
  const reindexJobs = createReindexJobs({
    reindex: overrides.reindex || reindex,
    collectionExists: overrides.collectionExists === undefined ? collectionExists : overrides.collectionExists,
    maxJobs: overrides.maxJobs || Number(process.env.MNEMOSYNE_REINDEX_JOB_HISTORY) || undefined,
  });
  // Pull-based, in-process only: counters reset on restart and nothing is
  // pushed anywhere.
  const httpMetrics = overrides.httpMetrics || createHttpMetrics();
  const ingest = createIngest({
    scopeMap: resolveScopes,
    remember: rememberFn,
    grep: grepFn,
  });
  // PANT-1633: release/deploy events from Pantheon's bus. Deliveries are
  // unsigned, so the route takes no token; it serves private-network peers only
  // and stores nothing core-api does not confirm (src/release-memory.mjs).
  const pantheonClient =
    overrides.pantheonClient !== undefined ? overrides.pantheonClient : createDefaultPantheonClient();
  const releaseMemory =
    overrides.releaseMemory ||
    createReleaseMemory({ client: pantheonClient, remember: rememberFn, scopeMap: resolveScopes });
  const isEventsPeer =
    overrides.isEventsPeer || ((req) => isPrivateNetworkPeer(req.socket.remoteAddress) && !isProxiedRequest(req));

  // Every state-changing route goes through this (first-cut-trust t1k).
  // Returns null when the caller may write, else [status, body]. With
  // MNEMOSYNE_ADMIN_TOKEN set, every caller (loopback too) must send it as a
  // Bearer token. Without it, only loopback callers may write: a standalone
  // install keeps working, and a container deployment that forgot the token
  // fails closed for every other container. On a non-loopback bind no caller
  // counts as loopback (PANT-2074, localPeerCheck in src/api-auth.mjs).
  function writeGate(req, route) {
    if (adminToken) {
      if (adminTokenMatches(req, adminToken)) return null;
      return [401, { error: "missing or wrong admin token (Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>)", route }];
    }
    if (isLocalPeer(req)) return null;
    return [
      403,
      { error: "writes from non-loopback callers are off until MNEMOSYNE_ADMIN_TOKEN is set; then send it as a Bearer token", route },
    ];
  }

  // mn-02: what /health lists for each layer of the layer file, with whether
  // its scope or space is there right now.
  async function layersHealth() {
    let mapped = {};
    try {
      mapped = (await resolveScopes()).scopes || {};
    } catch {
      mapped = null;
    }
    let spaceNames = null;
    return describeLayers(layerFile, layerState).map((l) => {
      let exists = true;
      if (l.store === "notes") exists = mapped ? Object.prototype.hasOwnProperty.call(mapped, l.name) : null;
      if (l.store === "spaces") {
        if (!spaceNames) spaceNames = new Set(listSpaceNames());
        exists = spaceNames.has(l.space);
      }
      return { ...l, ...(l.store === "notes" && mapped && mapped[l.name] ? { collection: mapped[l.name] } : {}), exists };
    });
  }

  // mn-02: a write to a layer's scope must name a writer the layer file lists.
  function layerWriteDenied(req, body, scopes) {
    if (!layerFile) return null;
    return checkLayerWriter(layerFile, scopes, requestWriter(req, body));
  }

  // PANT-3186: spaces with their own keys (src/spaces.mjs). Built lazily so
  // a server that never sees /spaces never touches the spaces directory.
  const vectors = peopleVectors(overrides.people, overrides.peopleEmbedder);
  let spacesHandler = null;
  let spacesStore = null;
  function getSpaces() {
    if (!spacesStore) spacesStore = overrides.spaces || createSpaces(overrides.spacesRoot ? { root: overrides.spacesRoot } : {});
    return spacesStore;
  }
  function getSpacesHandler() {
    if (!spacesHandler) {
      spacesHandler = createSpacesHandler({ adminToken, vectors, spaces: getSpaces(), apiGate, writeGate, send, readJson, layerFile });
    }
    return spacesHandler;
  }
  function listSpaceNames() {
    return getSpaces().list().map((sp) => sp.name);
  }

  // true/false when the configured scope map could be read, undefined when it
  // couldn't (the metric is then left untouched rather than guessed). Never
  // throws: metering must not change a request's outcome.
  async function isScopeMissing(scope) {
    if (scope == null || String(scope).trim() === "") return false;
    try {
      const m = await resolveScopes();
      return !Object.prototype.hasOwnProperty.call(m.scopes, String(scope));
    } catch {
      return undefined;
    }
  }

  // Shared by POST /reindex and POST /events/repo-merged: resolve the scope's
  // collection (400 if unknown), gate the directory on the allowed roots
  // (403), then start — or join — the scope's job.
  async function startReindexJob(scope, requestedDirectory, trigger, { expectedCount = null } = {}) {
    // mn-05: in a home, no folder means no reindex (it used to index the
    // service's cwd), and the folder must sit inside the home.
    if (instanceHome && !requestedDirectory) {
      throw Object.assign(
        new Error(`directory is required: this instance (home ${instanceHome}) only reindexes a folder inside its home`),
        { status: 400, code: "directory_required" }
      );
    }
    const m = await resolveScopes();
    const collection = m.scopes[scope];
    if (!collection) {
      const err = new Error(`unknown scope '${scope}'. known: ${Object.keys(m.scopes).join(", ")}`);
      err.status = 400;
      throw err;
    }
    let directory = await resolveAllowedDirectory(requestedDirectory, reindexRoots);
    if (instanceHome) {
      directory = await resolveAllowedDirectory(directory, [path.resolve(instanceHome)]).catch((e) => {
        if (e.status === 403) e.message = `directory '${directory}' is outside this instance's home (${instanceHome})`;
        throw e;
      });
    }
    const options = instanceHome ? { rebuild: true, ...(expectedCount != null ? { expectedCount } : {}) } : null;
    const { job, deduplicated, done } = reindexJobs.start({ scope, collection, directory, trigger, options });
    // Count each run once, when it finishes (a deduplicated call joined a run
    // that's already counted). `done` never rejects.
    if (!deduplicated) {
      done.then(() => {
        const finished = reindexJobs.get(job.job_id);
        httpMetrics.observeReindexRun({
          scope,
          ok: finished?.status === "succeeded" && finished.errors.length === 0,
        });
      });
    }
    return {
      job_id: job.job_id,
      scope: job.scope,
      status: job.status,
      directory: job.directory,
      deduplicated,
    };
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    const t0 = Date.now();
    // Filled in by the metered handlers below as they learn scope/hits.
    const meter = {};
    // Lightweight request log — proves what actually reaches the memory god
    // (which consumers route recall/remember THROUGH Mnemosyne vs shelling direct).
    res.on("finish", () => {
      const loggedRoute = parseSpacesPath(url.pathname) ? `${req.method} /spaces` : route;
      console.log(`[mnemosyne] ${loggedRoute} -> ${res.statusCode} ${Date.now() - t0}ms`);
      const op = METERED_ROUTES[route];
      if (op) {
        httpMetrics.observe({ op, status: res.statusCode, durationMs: Date.now() - t0, ...meter });
      }
    });
    trackInFlight(res);
    try {
      if (route === `POST ${DEFAULT_EVENTS_PATH}`) {
        // Pantheon's bus sends no token or signature: answered before the API
        // gate, for compose-network peers only. Every event is confirmed
        // against core-api before anything is stored.
        if (!isEventsPeer(req)) {
          return send(res, 403, { error: "event deliveries are accepted from the compose network only", route });
        }
        const envelope = await readJson(req);
        const outcome = await releaseMemory.handle(envelope);
        return send(res, outcome.status, outcome.body);
      }

      // PANT-3186: /spaces/... has its own gate (space keys, then the API and
      // write gates for the operator). A space key reaches nothing else: on
      // every other route it gets 403, the same as no token, whether or not
      // an API token is configured (a loopback install with no token would
      // otherwise let it through).
      if (parseSpacesPath(url.pathname)) return await getSpacesHandler()(req, res, url);
      if (isSpaceKeyBearer(req)) {
        return send(res, 403, {
          error: "a space key is accepted only under /spaces/<its space>/",
          code: "space_key_out_of_scope",
          route,
        });
      }

      const denied = apiGate(req, url.pathname);
      if (denied) return send(res, denied[0], denied[1]);

      // PANT-2174 (resolves #61): the MnemosyneClient API (persona, layers,
      // memory levels, client recall/remember/ingest/crawl) on this same
      // port under /client/*, behind the same API-token gate. Its writes
      // also pass the write gate, like every other write route here.
      if (url.pathname === CLIENT_API_PREFIX || url.pathname.startsWith(`${CLIENT_API_PREFIX}/`)) {
        if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
          const deniedWrite = writeGate(req, route);
          if (deniedWrite) return send(res, deniedWrite[0], deniedWrite[1]);
        }
        let handler;
        try {
          handler = await loadClientApi();
        } catch (err) {
          return send(res, 503, {
            error: "the client API is not available in this build",
            detail: err?.message || String(err),
            route,
          });
        }
        req.url = req.url.slice(CLIENT_API_PREFIX.length) || "/";
        if (req.url.startsWith("?")) req.url = `/${req.url}`;
        return await handler(req, res);
      }

      if (route === "GET /") {
        // Browser navigation (Accept includes text/html) -> land on the UI shell.
        // Everyone else (curl, fetch() with no/JSON Accept, existing consumers)
        // keeps getting the JSON info blob unchanged.
        const accept = String(req.headers.accept || "");
        if (accept.includes("text/html")) {
          res.writeHead(302, { location: "/ui" });
          return res.end();
        }
        return send(res, 200, {
          ...SERVICE,
          description:
            "Pantheon memory god — thin service wrapping the swarm-memory engine over the Qdrant SSOT.",
          endpoints: {
            "GET /ui": "standalone UI shell (browser)",
            "GET /client/*": "MnemosyneClient API reads: /client/health, /client/layers, /client/memory-levels, /client/persona[/draft]/...",
            "POST /client/*": "MnemosyneClient API writes: /client/recall, /client/remember, /client/ingest, /client/crawl, /client/persona[/draft]/...; needs MNEMOSYNE_ADMIN_TOKEN like every write route",
            "GET /health": "engine self-test (Qdrant + embedder + graph) + per-scope collection existence; status ok|degraded|checking; with a layer file (<home>/layers.json) also layers:[{name, level, store, writers, link_kinds, exists}]",
            "GET /healthz": "liveness alias (always 200) for external checkers",
            "GET /scopes": "configured scopes + escalation ladders",
            "GET /config": "read-only effective config (qdrant_url, embedder, default_scope, fallback_collection)",
            "POST /recall": "{query, scope?, hits?, escalate?, min_score?, radius?} -> ranked hits w/ provenance",
            "POST /remember": "{text, scope?, tag?, cwd?, status?, source_ref?, link?, writer?} -> write-back (index into scope collection); with link (embedded backend) the note is keyed by it and saving the link again replaces it; needs MNEMOSYNE_ADMIN_TOKEN unless MNEMOSYNE_OPEN_REMEMBER is on",
            "POST /remember/batch": "{entries:[{link, text, scope?}], scope?, status?, source_ref?, writer?} -> save many notes by link in one call; {saved, replaced, failed, errors:[{index, link, error}]}; needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /forget": "{link, writer?} -> remove a note saved by link (file + every chunk), so neither recall nor reindex finds it; needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /grep": "{query, scope?, hits?, escalate?, radius?} -> KEYWORD hits (exact-string, no embedder)",
            "POST /lookup": "{query, hits?, min_score?} -> one lookup over the layer file's layers in its order (quick: words; subject: meaning+words; links: ids, admin token), stopping at the first exact match; hits carry layer, level, link, indexed_at, writer {name, kind: owner|program|outsider}; meaning {on, reason} says when meaning search was off; needs a layer file (409 otherwise) and the embedded backend",
            "POST /ingest": "{scope, docs:[{path, text, metadata?}], status?, source_ref?} -> chunked .md/.txt ingest into a client or repo scope, deduped by content hash; needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /lanes": "{name, collection, ladder?} -> add-only atomic write of a new scope to config.toml; needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /collections": "{scope} -> create a registered scope's Qdrant collection (additive, idempotent); needs MNEMOSYNE_ADMIN_TOKEN as a Bearer token",
            "GET /note": "?source=<note>&chunk=&lines=a-b -> stored note text + provenance for a mnemosyne://note/<source> ref (alias GET /notes/:source)",
            "GET /search": "?q=&scope=&mode=recall|grep&hits=&escalate=&min_score=&radius= -> dispatches to recall()/grep()",
            "GET /graph/stats": "graph size + origin breakdown (swarm-memory graph stats)",
            "GET /graph/edges": "?node= -> list edges, optionally touching `node` (READ-ONLY)",
            "GET /graph/impact/:node": "?depth= -> reverse closure: what's affected if :node changes",
            "GET /graph/deps/:node": "?depth= -> forward closure: what :node depends on",
            "POST /index": "{collection, paths[]} -> TARGETED: swarm-memory index <collection> <paths...> (default pruning, never --no-prune), synchronous; paths under MNEMOSYNE_REINDEX_ROOTS, symlinks and dotfiles skipped; needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /cache/refresh": "clears ONLY the in-memory config cache (local, zero subprocesses, zero external state)",
            "POST /reindex": "{scope, directory?, expected_count?} -> BULK (re)index a directory under MNEMOSYNE_REINDEX_ROOTS; in an instance home the directory is required, must be inside the home, and the run is a safe rebuild (new copy, count check against expected_count, swap); 202 {job_id, scope, status}, deduped per scope; needs MNEMOSYNE_ADMIN_TOKEN",
            "GET /reindex": "recent reindex jobs, newest first (in memory)",
            "GET /reindex/:job_id": "job status: running|succeeded|failed, files_scanned, files_indexed, errors, started_at, finished_at",
            [`POST ${DEFAULT_EVENTS_PATH}`]:
              "Pantheon bus callback for release:published / deploy:succeeded; compose-network peers only, no token; stores a note only after core-api confirms the event",
            "POST /events/repo-merged": "{repo, ref} -> maps repo -> scope (MNEMOSYNE_REPO_SCOPES) and starts a reindex job; needs MNEMOSYNE_ADMIN_TOKEN",
            "GET /metrics": "?format=json -> request counters/histograms by scope + outcome (Prometheus text by default)",
            "POST /spaces": "{name} -> {id, name}: a walled-off space (one per Cardea install) with its own dir under MNEMOSYNE_HOME/spaces; needs MNEMOSYNE_ADMIN_TOKEN",
            "GET /spaces": "every space and its keys (key ids, labels, levels; never a key); needs MNEMOSYNE_ADMIN_TOKEN",
            "POST /spaces/:space/keys": "{label, read_levels[], write_levels[]} -> {key_id, key}: the key is shown once and stored as sha256; needs MNEMOSYNE_ADMIN_TOKEN",
            "GET /spaces/:space/keys": "the space's keys (no secrets); needs MNEMOSYNE_ADMIN_TOKEN",
            "DELETE /spaces/:space/keys/:key_id": "revoke a space key; needs MNEMOSYNE_ADMIN_TOKEN",
            "GET /spaces/:space/whoami": "the caller's grant {space, key_id, read_levels, write_levels}; a space key works only on its own space (404 elsewhere, 403 on every non-/spaces route)",
            "GET /spaces/:space/links": "incident links by ?node=type:id within readable levels, or all links with admin token",
            "POST /spaces/:space/links": "store {from, to, kind, since, level} in this space",
            "DELETE /spaces/:space/links": "remove {from, to, kind, level} in either direction",
            "DELETE /spaces/:space/people/:person": "forget across all levels and report counts per layer",
            "PUT /spaces/:space/people/:person/records/:key": "store {level, value}",
            "DELETE /spaces/:space/people/:person/records/:key": "remove a writable record",
            "GET /spaces/:space/people/:person/records/:key": "exact JSON record {level, value} within granted levels",
            "GET /spaces/:space/people/:person/records": "records in readable levels",
            "POST /spaces/:space/people/:person/search": "{query, mode: words|meaning|both, hits} within readable levels",
            "POST /spaces/:space/people/:person/conversations": "{day, started_at, text, level} stored locally",
            "GET /spaces/:space/people/:person/conversations": "readable conversations by day or inclusive from/to",
          },
        });
      }

      if (req.method === "GET" && (url.pathname === "/ui" || url.pathname.startsWith("/ui/"))) {
        return await serveUiAsset(res, url.pathname);
      }

      // `ok` (and the 200/503) is engine liveness only. `status` also folds
      // in whether every configured scope's collection exists — "degraded"
      // with `missing_scopes` when one doesn't — see scope-health.mjs.
      if (route === "GET /health") {
        const [h, sc] = await Promise.all([engineHealth(), checkScopes()]);
        const body = { ...SERVICE, ...(instanceId ? { instance_id: instanceId } : {}), ...h, status: healthStatus(h.ok, sc), ...sc };
        if (layerFile) body.layers = await layersHealth();
        return send(res, h.ok ? 200 : 503, body);
      }

      // Liveness alias: process-up check only, no CLI shell-out. Deliberately
      // always 200 (never mirrors /health's 503) so external checkers (Salus,
      // Argus) never 404 or page on a transient engine hiccup — deep engine
      // health stays on /health.
      if (route === "GET /healthz") {
        return send(res, 200, { ...SERVICE, alive: true });
      }

      if (route === "GET /metrics") {
        if (url.searchParams.get("format") === "json") {
          return send(res, 200, { ...SERVICE, ...httpMetrics.snapshot() });
        }
        const body = httpMetrics.renderPrometheus();
        res.writeHead(200, {
          "content-type": "text/plain; version=0.0.4; charset=utf-8",
          "content-length": Buffer.byteLength(body),
        });
        return res.end(body);
      }

      if (route === "GET /scopes") {
        return send(res, 200, { ...SERVICE, ...(await scopesFn()) });
      }

      if (route === "GET /config") {
        const m = await scopeMap();
        return send(res, 200, {
          ...SERVICE,
          vector_backend: m.vector_backend || "swarm",
          qdrant_url: m.qdrant_url,
          embedder: m.embedder,
          default_scope: m.default_scope,
          fallback_collection: m.fallback_collection,
          scopes: m.scopes,
          ladder: m.ladder,
        });
      }

      if (route === "GET /note" || (req.method === "GET" && url.pathname.startsWith("/notes/"))) {
        // The alias segment is decoded first so an encoded "%2F"/"%2E%2E" still
        // hits readNote()'s bare-file-name validation and is rejected (400).
        const source =
          route === "GET /note"
            ? url.searchParams.get("source")
            : safeDecode(url.pathname.slice("/notes/".length));
        const note = await readNote(source, {
          chunk: url.searchParams.get("chunk"),
          lines: url.searchParams.get("lines"),
        });
        return send(res, 200, { ...note, took_ms: Date.now() - t0 });
      }

      if (route === "GET /search") {
        // Thin GET-based dispatcher for the UI's Search panel: reuses
        // recall()/grep() verbatim (no new query-building logic here) so the
        // UI has one uniform GET fetch surface across a semantic/keyword
        // toggle rather than mixing GET/POST conventions across panels.
        const q = url.searchParams.get("q");
        const scope = url.searchParams.get("scope") || undefined;
        const modeParam = url.searchParams.get("mode");
        const mode = modeParam == null || modeParam === "" ? "recall" : modeParam;
        if (mode !== "recall" && mode !== "grep") {
          const err = new Error(`invalid mode '${mode}' — mode must be 'recall' (semantic) or 'grep' (keyword)`);
          err.status = 400;
          throw err;
        }
        const hitsParam = url.searchParams.get("hits");
        const radiusParam = url.searchParams.get("radius");
        const escalateParam = url.searchParams.get("escalate");
        const minScoreParam = url.searchParams.get("min_score");
        const crossBranchProvisionalParam = url.searchParams.get("cross_branch_provisional");
        const opts = {
          hits: hitsParam != null ? Number(hitsParam) : undefined,
          escalate: escalateParam === "true" || escalateParam === "1",
          radius: radiusParam != null ? Number(radiusParam) : undefined,
          cwd: url.searchParams.get("cwd") || undefined,
          includeCrossBranchProvisional:
            crossBranchProvisionalParam === "true" || crossBranchProvisionalParam === "1",
        };
        const result =
          mode === "recall"
            ? await recallFn(q, scope, { ...opts, minScore: minScoreParam != null ? Number(minScoreParam) : undefined })
            : await grepFn(q, scope, opts);
        return send(res, 200, { ...result, mode, took_ms: Date.now() - t0 });
      }

      if (route === "POST /grep") {
        const b = await readJson(req);
        meter.scope = b.scope;
        meter.scopeMissing = await isScopeMissing(b.scope);
        const result = await grepFn(b.query, b.scope, {
          hits: b.hits,
          escalate: b.escalate,
          radius: b.radius,
        });
        meter.hits = result.total_hits ?? 0;
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      // mn-03 (mnemosyne#101): one lookup across the layer file's layers.
      if (route === "POST /lookup") {
        if (!isEmbeddedBackend()) {
          return send(res, 501, { error: "lookup needs the embedded backend (MNEMOSYNE_HOME or MNEMOSYNE_VECTOR_BACKEND=embedded)" });
        }
        const b = await readJson(req);
        const m = await resolveScopes();
        const spaces = layerFile && layerFile.layers.some((l) => l.store === "spaces") ? getSpaces() : null;
        const result = await lookupLayers({
          layerFile,
          query: b.query,
          hits: b.hits,
          minScore: b.min_score,
          scopes: m.scopes || {},
          spaceDir: (name) => {
            const sp = spaces?.list().find((x) => x.name === name);
            return sp ? spaces.dirOf(sp.id) : null;
          },
          linksAllowed: Boolean(adminToken) && adminTokenMatches(req, adminToken),
        });
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      if (route === "POST /recall") {
        const b = await readJson(req);
        meter.scope = b.scope;
        meter.scopeMissing = await isScopeMissing(b.scope);
        const result = await recallFn(b.query, b.scope, {
          hits: b.hits,
          escalate: b.escalate,
          minScore: b.min_score,
          radius: b.radius,
          cwd: b.cwd,
          includeCrossBranchProvisional: b.cross_branch_provisional === true,
        });
        console.log(
          `[mnemosyne] recall q=${JSON.stringify(String(b.query || "").slice(0, 80))} ` +
            `scope=${b.scope || "(default)"} total_hits=${result.total_hits ?? 0}`
        );
        meter.hits = result.total_hits ?? 0;
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      if (route === "POST /remember") {
        // MNEMOSYNE_OPEN_REMEMBER keeps the plain text write-back open for
        // agent hooks that call Mnemosyne directly; the code-graph layer
        // still needs the token.
        if (!openRemember) {
          const denied = writeGate(req, route);
          if (denied) return send(res, ...denied);
        }
        const b = await readJson(req);
        meter.scope = b.layer === "code-graph" ? "code-graph" : b.scope;
        if (openRemember && b.layer === "code-graph") {
          const denied = writeGate(req, route);
          if (denied) return send(res, ...denied);
        }
        if (b.layer === "code-graph") {
          const { CodeGraphLayer } = await import("./layers/code-graph.mjs");
          const graph = new CodeGraphLayer();
          const result = await graph.remember(b.src, b.predicate, b.dst);
          return send(res, 200, { ...result, took_ms: Date.now() - t0 });
        }
        // PANT-2069: a client-marked write to the shared `top` scope goes to
        // the client's scope instead (422 when that scope isn't registered).
        const sourceRef = b.source_ref ?? b.sourceRef;
        const guarded = await guardSharedScopeWrite(
          { scope: b.scope, text: b.text, tag: b.tag, cwd: b.cwd, repo: b.repo, client: b.client, sourceRef },
          resolveScopes
        );
        if (guarded.rerouted) {
          console.warn(
            `[mnemosyne] remember rerouted ${guarded.rerouted.from} -> ${guarded.rerouted.to} (${guarded.rerouted.marker})`
          );
        }
        meter.scope = guarded.scope;
        const layerDenied = layerWriteDenied(req, b, [guarded.scope || "personal"]);
        if (layerDenied) return send(res, ...layerDenied);
        meter.scopeMissing = await isScopeMissing(guarded.scope);
        // PANT-977: explicit provenance for callers with no git cwd. Both or
        // neither; remember() validates them and answers 400 on a bad value.
        const result = await rememberFn(b.text, guarded.scope, {
          tag: b.tag,
          cwd: b.cwd,
          status: b.status,
          sourceRef,
          ...(b.link != null ? { link: b.link } : {}),
          writer: requestWriter(req, b) || null,
        });
        return send(res, 200, {
          ...result,
          ...(guarded.rerouted ? { rerouted: guarded.rerouted } : {}),
          took_ms: Date.now() - t0,
        });
      }

      // mn-01 (mnemosyne#101): many notes by link in one call. Always behind
      // the write gate (MNEMOSYNE_OPEN_REMEMBER covers single hook notes only).
      if (route === "POST /remember/batch") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        meter.scope = b.scope;
        if (Array.isArray(b.entries)) {
          const scopes = b.entries.map((e) => (e && typeof e === "object" && e.scope != null ? e.scope : b.scope ?? "personal"));
          const layerDenied = layerWriteDenied(req, b, scopes);
          if (layerDenied) return send(res, ...layerDenied);
        }
        const result = await rememberBatchFn(b.entries, {
          scope: b.scope,
          cwd: b.cwd,
          status: b.status,
          sourceRef: b.source_ref ?? b.sourceRef,
          writer: requestWriter(req, b) || null,
        });
        meter.hits = result.saved;
        return send(res, result.saved > 0 || !result.failed ? 200 : 422, { ...result, took_ms: Date.now() - t0 });
      }

      // mn-01: drop a note saved by link (its file and every chunk of it).
      if (route === "POST /forget") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        if (layerFile) {
          const scope = await linkNoteScope(b.link);
          const layerDenied = scope ? layerWriteDenied(req, b, [scope]) : null;
          if (layerDenied) return send(res, ...layerDenied);
        }
        const result = await forgetLinkFn(b.link);
        // mn-04: a forgotten end leaves no link behind in any links layer.
        if (layerFile && typeof b.link === "string") {
          const spaces = getSpaces();
          let removed = 0;
          for (const layer of layerFile.layers.filter((l) => l.store === "spaces")) {
            const space = spaces.list().find((sp) => sp.name === layer.space);
            if (space) removed += forgetLinkEnd(spaces.dirOf(space.id), b.link);
          }
          result.links_removed = removed;
        }
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      if (route === "POST /ingest") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        const result = await ingest(b);
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      if (route === "POST /lanes") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        const result = await addLaneFn(b.name, b.collection, b.ladder);
        return send(res, 200, { ...result, took_ms: Date.now() - t0 });
      }

      // PANT-983: the HTTP twin of `mnemosyne onboard --create` for a scope
      // POST /lanes already registered, so a new client repo can be indexed
      // without a shell in this container. Only creates the collection the
      // scope map already names (never picks a name of its own), and the
      // Python primitive it calls has no delete/drop path.
      if (route === "POST /collections") {
        if (!adminToken) {
          return send(res, 403, {
            error: "collection creation over HTTP is disabled; set MNEMOSYNE_ADMIN_TOKEN to enable it",
            route,
          });
        }
        if (!adminTokenMatches(req, adminToken)) {
          return send(res, 401, { error: "missing or wrong admin token (Authorization: Bearer <MNEMOSYNE_ADMIN_TOKEN>)", route });
        }
        const b = await readJson(req);
        const scope = b.scope == null ? "" : String(b.scope).trim();
        if (!scope) {
          const err = new Error("scope is required");
          err.status = 400;
          throw err;
        }
        const m = await resolveScopes();
        const collection = m.scopes[scope];
        if (!collection) {
          const err = new Error(`unknown scope '${scope}'; register it first with POST /lanes`);
          err.status = 400;
          throw err;
        }
        if (b.collection != null && String(b.collection) !== collection) {
          return send(res, 409, {
            error: `scope '${scope}' maps to collection '${collection}', not '${b.collection}'`,
            scope,
            collection,
            route,
          });
        }
        const result = await createCollection(collection, scope);
        if (!result.ok) {
          return send(res, 502, {
            error: result.detail,
            scope,
            collection,
            collection_created: result.collection_created,
            scope_mapped: result.scope_mapped,
            route,
          });
        }
        if (result.scope_mapped) resetScopes();
        checkScopes.invalidate();
        return send(res, result.collection_created ? 201 : 200, {
          scope,
          collection,
          collection_created: result.collection_created,
          scope_mapped: result.scope_mapped,
          detail: result.detail,
          took_ms: Date.now() - t0,
        });
      }

      // --- Operations (s-05): Reindex + Refresh config cache ------------------
      // THREE DISTINCT actions that must never be conflated:
      //   POST /index         -> TARGETED: shells out to `swarm-memory index`
      //                           for an operator-selected collection + >=1
      //                           path (default pruning; live Qdrant Cloud
      //                           write, synchronous).
      //   POST /reindex        -> BULK: scans a whole directory into a scope's
      //                           collection, async (202 + background run).
      //   POST /cache/refresh -> purely local: clears engine.mjs's in-memory
      //                           scopeMap cache only. No subprocess, no Qdrant,
      //                           no config.toml, no graph.sqlite. NOT a data
      //                           deletion of any kind.
      // None of these routes, nor any function either calls, ever wraps a
      // Qdrant collection delete/wipe/drop — no such verb exists in the
      // swarm-memory CLI and none is invented here. See SERVICE.md's hard
      // guardrail and "Two reindex paths".

      if (route === "POST /index") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        if (!b.collection || !String(b.collection).trim()) {
          const err = new Error("collection is required");
          err.status = 400;
          throw err;
        }
        const requested = Array.isArray(b.paths) ? b.paths.map((p) => String(p).trim()).filter(Boolean) : [];
        if (requested.length === 0) {
          const err = new Error("at least one path is required");
          err.status = 400;
          throw err;
        }
        // The CLI is never handed a directory or a symlink: the paths are
        // walked here (index-guard.mjs) and only real, non-hidden files under
        // MNEMOSYNE_REINDEX_ROOTS go to `swarm-memory index`.
        const { files, skipped } = await resolveIndexTargets(requested, reindexRoots);
        if (files.length === 0) {
          return send(res, 200, {
            reindexed: false,
            collection: String(b.collection),
            paths: requested,
            files_indexed: 0,
            skipped,
            detail: "nothing indexable under the given paths",
            took_ms: Date.now() - t0,
          });
        }
        // A directory can expand to thousands of files: run the CLI in batches
        // so the argv stays well under the OS limit, and add up the counts.
        const sum = (a, v) => (a == null || v == null ? null : a + v);
        let result = null;
        for (let i = 0; i < files.length; i += INDEX_BATCH_FILES) {
          const part = await reindexPathsFn(b.collection, files.slice(i, i + INDEX_BATCH_FILES));
          result = !result
            ? { ...part }
            : {
                ...part,
                files_indexed: sum(result.files_indexed, part.files_indexed),
                chunks_upserted: sum(result.chunks_upserted, part.chunks_upserted),
                embed_failures: sum(result.embed_failures, part.embed_failures),
                engine_output: [result.engine_output, part.engine_output].filter(Boolean).join("\n"),
              };
        }
        return send(res, 200, { ...result, paths: requested, files: files.length, skipped, took_ms: Date.now() - t0 });
      }

      if (route === "POST /reindex") {
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        meter.scope = b.scope;
        if (!b.scope || !String(b.scope).trim()) {
          const err = new Error("scope is required");
          err.status = 400;
          throw err;
        }
        // Reindex can take minutes: the request returns 202 with a job_id at
        // once and the caller polls GET /reindex/:job_id for the outcome.
        const directory = b.directory ? String(b.directory) : undefined;
        let expectedCount = null;
        if (b.expected_count !== undefined && b.expected_count !== null) {
          expectedCount = Number(b.expected_count);
          if (!Number.isInteger(expectedCount) || expectedCount < 0) {
            throw Object.assign(new Error("expected_count must be a whole number >= 0"), { status: 400 });
          }
        }
        meter.scopeMissing = await isScopeMissing(b.scope);
        return send(res, 202, await startReindexJob(String(b.scope), directory, { type: "api" }, { expectedCount }));
      }

      if (route === "GET /reindex") {
        return send(res, 200, { jobs: reindexJobs.list() });
      }

      if (req.method === "GET" && url.pathname.startsWith("/reindex/")) {
        const jobId = decodeURIComponent(url.pathname.slice("/reindex/".length));
        const job = reindexJobs.get(jobId);
        if (!job) return send(res, 404, { error: `unknown reindex job '${jobId}'`, route });
        return send(res, 200, job);
      }

      if (route === "POST /events/repo-merged") {
        // Event-driven entry point: Pantheon calls this when a merge lands, so
        // nothing in Mnemosyne polls or schedules. Indexes whatever is on disk
        // at the mapped directory — keeping that checkout at `ref` is the
        // caller's job.
        const denied = writeGate(req, route);
        if (denied) return send(res, ...denied);
        const b = await readJson(req);
        if (!b.repo || !String(b.repo).trim()) {
          const err = new Error("repo is required");
          err.status = 400;
          throw err;
        }
        const repo = String(b.repo);
        const mapping = repoScopes.get(normalizeRepo(repo));
        if (!mapping) {
          return send(res, 422, {
            error: `repo '${repo}' is not mapped to a scope (MNEMOSYNE_REPO_SCOPES)`,
            repo,
            route,
          });
        }
        const ref = b.ref ? String(b.ref) : null;
        const started = await startReindexJob(mapping.scope, mapping.directory, { type: "repo-merged", repo, ref });
        return send(res, 202, { ...started, repo, ref });
      }

      if (route === "POST /cache/refresh") {
        // Synchronous, local-only — never awaits anything, spawns nothing.
        const result = resetScopeMapCache();
        return send(res, 200, { ...SERVICE, ...result, took_ms: Date.now() - t0 });
      }

      // --- Graph (s-04, extended by la-02-graphify-adapter, soft-defaulted by
      // cr-01-graphify-default-layer): READ-ONLY impact-graph exploration.
      // isGraphifyConfigured() (bin/graphify-bridge.mjs) decides the backend
      // per request, not a plain "did MNEMOSYNE_LAYERS mention graphify"
      // check:
      //   - MNEMOSYNE_LAYERS explicitly names "graphify" -> graphify, always;
      //     a missing binary fails loudly (500), never silently downgraded.
      //   - MNEMOSYNE_LAYERS explicitly names something else (e.g. just
      //     "vector") -> swarm-memory's graph QUERY verbs via engine.mjs,
      //     always -- graphify is never even attempted (pluggability).
      //   - MNEMOSYNE_LAYERS entirely unset (bare install) -> SOFT default:
      //     graphify if its binary is on PATH, else the swarm-memory-backed
      //     path below with a loud console.warn() (not a hard failure) --
      //     preserves the zero-required-external-binary promise for a bare
      //     install (see SERVICE.md's "Graph" section, and
      //     bin/mnemosyne-mcp.mjs's identical wireGraphTools() pattern — this
      //     mirrors it for the browser UI, not just MCP). `graph add`/`graph
      //     remove` (mutation verbs) are never wrapped by either backend and
      //     no route below reaches them — mutation is out of scope.

      if (route === "GET /graph/stats") {
        if (isGraphifyConfigured()) {
          return send(res, 200, await graphifyStatsAction());
        }
        const stats = await graphStats();
        return send(res, 200, { ...stats, took_ms: Date.now() - t0 });
      }

      if (req.method === "GET" && url.pathname === "/graph/edges") {
        const node = url.searchParams.get("node") || undefined;
        if (isGraphifyConfigured()) {
          return send(res, 200, await graphifyEdgesAction(PORT, { node }));
        }
        const edges = await graphEdges(node);
        return send(res, 200, { node: node || null, count: edges.length, edges, took_ms: Date.now() - t0 });
      }

      if (req.method === "GET" && url.pathname.startsWith("/graph/impact/")) {
        const node = decodeURIComponent(url.pathname.slice("/graph/impact/".length));
        const depthParam = url.searchParams.get("depth");
        const depth = depthParam != null ? Number(depthParam) : undefined;
        if (isGraphifyConfigured()) {
          return send(res, 200, await graphifyImpactAction(PORT, node, { depth }));
        }
        const impact = await graphImpact(node, { depth });
        return send(res, 200, { node, count: impact.length, impact, took_ms: Date.now() - t0 });
      }

      if (req.method === "GET" && url.pathname.startsWith("/graph/deps/")) {
        const node = decodeURIComponent(url.pathname.slice("/graph/deps/".length));
        const depthParam = url.searchParams.get("depth");
        const depth = depthParam != null ? Number(depthParam) : undefined;
        if (isGraphifyConfigured()) {
          return send(res, 200, await graphifyDepsAction(PORT, node, { depth }));
        }
        const deps = await graphDeps(node, { depth });
        return send(res, 200, { node, count: deps.length, deps, took_ms: Date.now() - t0 });
      }

      return send(res, 404, { error: "not found", route });
    } catch (e) {
      const status = e.status || 500;
      if (e.tooLarge) {
        // Don't keep a half-read oversized upload open: destroy the request
        // once the 413 is on the wire. The rest of the upload is discarded
        // (never buffered) for a short linger first — closing a socket with
        // unread bytes makes the kernel RST it, and a client still writing its
        // body would see EPIPE instead of the 413. (No `connection: close`
        // header for the same reason: Node would close the socket immediately.)
        res.on("finish", () => {
          const linger = setTimeout(() => req.destroy(), OVERSIZE_LINGER_MS);
          req.once("end", () => {
            clearTimeout(linger);
            req.destroy();
          });
          req.resume();
        });
      }
      return send(res, status, { error: String(e.message || e), ...(e.code && typeof e.code === "string" && status < 500 ? { code: e.code } : {}), route });
    }
  });
}

// --- Graceful shutdown ------------------------------------------------------
// On SIGTERM/SIGINT: stop accepting connections, let in-flight requests (e.g.
// a remember() between writing its note file and finishing the index) run to
// completion for up to MNEMOSYNE_SHUTDOWN_GRACE_MS, then exit 0 with one
// structured log line saying whether everything drained.
const SHUTDOWN_GRACE_MS = Number(process.env.MNEMOSYNE_SHUTDOWN_GRACE_MS || 10_000);
let inFlight = 0;
let shuttingDown = null;

function trackInFlight(res) {
  inFlight += 1;
  let done = false;
  const release = () => {
    if (done) return;
    done = true;
    inFlight -= 1;
    if (shuttingDown && inFlight === 0) shuttingDown.finish(false);
  };
  res.on("finish", release);
  res.on("close", release);
}

function shutdown(server, signal) {
  if (shuttingDown) return;
  const t0 = Date.now();
  const pendingAtSignal = inFlight;
  let timer;
  shuttingDown = {
    finish(timedOut) {
      clearTimeout(timer);
      console.log(
        JSON.stringify({
          event: "mnemosyne.shutdown",
          signal,
          in_flight_at_signal: pendingAtSignal,
          in_flight_abandoned: inFlight,
          timed_out: timedOut,
          grace_ms: SHUTDOWN_GRACE_MS,
          duration_ms: Date.now() - t0,
        })
      );
      process.exit(0);
    },
  };
  server.close();
  server.closeIdleConnections();
  if (inFlight === 0) return shuttingDown.finish(false);
  timer = setTimeout(() => shuttingDown.finish(true), SHUTDOWN_GRACE_MS);
}

// PANT-2174: with a collection prefix, flag configured collections that don't
// carry it (they may belong to another instance on the same vector host).
async function warnUnprefixedCollections(prefix) {
  if (!prefix) return;
  try {
    const m = await scopeMap();
    const foreign = Object.entries(m.scopes || {}).filter(([, c]) => !String(c).startsWith(prefix));
    if (foreign.length) {
      console.warn(
        `[mnemosyne] WARNING: ${foreign.length} configured scope(s) use collections without the prefix '${prefix}': ` +
          foreign.map(([scope, c]) => `${scope}=${c}`).join(", ")
      );
    }
  } catch (err) {
    console.warn(`[mnemosyne] could not read the scope map to check collection prefixes: ${err.message}`);
  }
}

// core-api client when PANTHEON_API_URL is set, else null (the release memory
// is then off: deliveries answer 503 and nothing subscribes).
function createDefaultPantheonClient() {
  const baseUrl = resolvePantheonApiUrl();
  if (!baseUrl) return null;
  return createPantheonClient({ baseUrl, tokenSource: createCallerTokenSource({ baseUrl }) });
}

// Listen only when run as the entry point (node src/server.mjs, bin/mnemosyne,
// the Tauri sidecar) — importing this module (tests) just gets the factory.
function isDirectRun() {
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isDirectRun()) {
  // PANT-2174: --home/--host/--port/--collection-prefix (or their env vars).
  let instance;
  let prep;
  try {
    instance = resolveInstance({ argv: process.argv.slice(2) });
    applyInstanceEnv(instance);
    assertHomeFree(instance);
    // Throws (exit 2) on an unknown MNEMOSYNE_VECTOR_BACKEND: fail loud at startup.
    resolveVectorBackend();
    prep = prepareHome(instance);
    instance.vectorBackend = prep.vectorBackend.backend;
    instance.id = prep.instanceId || null;
    // ...and on an unknown MNEMOSYNE_EMBEDDING_PROVIDER, before any recall can hit it.
    // (Only resolved for the embedded backend or a local-only instance, as before mn-06.)
    const embedding =
      instance.vectorBackend === "embedded" || localOnlyMark(instance.home) ? resolveEmbeddingConfig() : null;
    // mn-06 (mnemosyne#101): an instance marked local-only never starts with
    // a hosted embedder, a hosted vector host or a non-loopback bind.
    const cfg = readConfig();
    // PANT-4799: fail loud at startup on an invalid MNEMOSYNE_MIN_SCORE or config.toml min_score.
    resolveMinScore(process.env, cfg);
    const localOnly = assertLocalOnly(instance, {
      embedding,
      vectorHosts: [cfg && cfg.qdrant_url, process.env.QDRANT_URL],
    });
    if (localOnly) console.log(`[mnemosyne] local-only (${localOnly}): loopback bind, local embedder and vector store`);
    if (instance.home) teeConsoleToFile(instance.paths.logFile);
    if (prep.seeded) {
      console.warn(
        `[mnemosyne] seeded ${prep.config} with collections prefixed '${prep.prefix}'; ` +
          "add your vector host / embedder settings to it"
      );
    }
  } catch (err) {
    console.error(`[mnemosyne] ${err.message}`);
    process.exit(2);
  }
  // mn-02 (mnemosyne#101): read <home>/layers.json, stop on a bad one, and
  // create every layer before listening. No file: nothing changes.
  let layerFile = null;
  let layerState = {};
  const startSpaces = instance.home ? createSpaces() : null;
  try {
    layerFile = loadLayerFile(instance.home);
    if (layerFile) {
      layerState = await ensureLayers(layerFile, { ensureScope: ensureLayerScope, spaces: startSpaces });
      const made = Object.entries(layerState).filter(([, v]) => v.created).map(([k]) => k);
      console.log(
        `[mnemosyne] layer file ${layerFile.path}: ${layerFile.layers.map((l) => `${l.name}(${l.level})`).join(", ")}` +
          (made.length ? `; created ${made.join(", ")}` : "")
      );
    }
  } catch (err) {
    console.error(`[mnemosyne] ${err.message}`);
    process.exit(2);
  }
  const reserved = warnReservedPort(instance.port);
  if (reserved) console.warn(reserved);
  const pantheonClient = createDefaultPantheonClient();
  const HOST = instance.host;
  const server = createMnemosyneServer({
    pantheonClient,
    host: HOST,
    instanceId: instance.id,
    layerFile,
    layerState,
    ...(startSpaces ? { spaces: startSpaces } : {}),
  });
  let stopParentWatch = () => {};
  const stop = (signal) => {
    stopParentWatch();
    if (instance.home) removeInstanceFile(instance.paths.instanceFile);
    shutdown(server, signal);
  };
  stopParentWatch = exitWithParent(process.env, () => stop("PARENT_GONE"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  // Last resort: an instance.json must never outlive its server.
  process.on("exit", () => {
    if (instance.home) removeInstanceFile(instance.paths.instanceFile);
  });
  server.on("error", (err) => {
    console.error(`[mnemosyne] cannot listen on ${HOST}:${instance.port}: ${err.message}`);
    process.exit(1);
  });
  server.listen(instance.port, HOST, () => {
    PORT = server.address().port;
    process.env.PORT = String(PORT);
    const record = instanceRecord(instance, { port: PORT, authRequired: authRequired(HOST, readApiToken()) });
    // The approve route of the mounted client API remembers through this server.
    process.env.MNEMOSYNE_REMEMBER_URL = record.url;
    if (instance.home) writeInstanceFile(instance.paths.instanceFile, record);
    // eslint-disable-next-line no-console
    console.log(
      `[mnemosyne] memory god listening on http://${HOST.includes(":") ? `[${HOST}]` : HOST}:${PORT}` +
        (instance.home ? ` (home=${instance.home}${instance.collectionPrefix ? `, prefix=${instance.collectionPrefix}` : ""})` : "") +
        ` vector_backend=${instance.vectorBackend} (${prep.vectorBackend.reason})`
    );
    warnUnprefixedCollections(instance.collectionPrefix);
    if (!readApiToken()) {
      console.warn(noTokenWarning(HOST));
    }
    if (!readAdminToken()) {
      console.warn("[mnemosyne] WARNING: MNEMOSYNE_ADMIN_TOKEN is not set; write routes accept loopback callers only");
    }
    if (isTruthyEnv(process.env.MNEMOSYNE_OPEN_REMEMBER)) {
      console.warn("[mnemosyne] WARNING: MNEMOSYNE_OPEN_REMEMBER is on; POST /remember needs no token");
    }
    // PANT-1633: subscribe at every startup (idempotent per consumerId).
    if (pantheonClient) {
      startReleaseSubscription(pantheonClient, {
        callbackUrl: process.env.MNEMOSYNE_EVENTS_CALLBACK_URL || DEFAULT_CALLBACK_URL,
      });
    } else {
      console.warn("[mnemosyne] PANTHEON_API_URL is not set; not subscribing to release/deploy events");
    }
  });
}

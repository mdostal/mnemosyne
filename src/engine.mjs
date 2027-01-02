// engine.mjs — thin wrapper around the proven `swarm-memory` CLI (Qdrant SSOT).
//
// PANT-2175 (mnemosyne#45): when the instance's vector backend resolves to
// `embedded` (see embedded/config.mjs resolveVectorBackend), the store-facing
// functions below dispatch to embedded/engine.mjs instead — a local SQLite
// store under <MNEMOSYNE_HOME>/vectors with no swarm-memory, Qdrant or
// daemon. Response shapes are identical, so the HTTP, /search and MCP layers
// are unaware of which backend answered.
//
// Mnemosyne does NOT own a store. It shells out to the already-working
// `swarm-memory` binary (--json) exactly like the Hermes MemoryProvider does,
// so recall/remember run over the live remote Qdrant Cloud corpus. This file is
// the only place that talks to the engine; the HTTP layer stays transport-only.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir, readFile, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  autoDetectWriteContext,
  detectGitContext,
  GitContextDetectionError,
  NO_COMMIT,
  normalizeSourceRef,
  STATUSES,
} from "./flight-status.mjs";
import { filterHitsByStatus } from "./status-filter.mjs";
import { decorateRefs } from "./refs.mjs";
import { walkIndexable } from "./index-guard.mjs";
import { prefixCollection } from "./instance.mjs";
import { isEmbeddedBackend, parseConfigToml } from "./embedded/config.mjs";
import * as embedded from "./embedded/engine.mjs";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// CLI binary — override with SWARM_MEMORY_BIN; otherwise resolve on PATH.
export const CLI = process.env.SWARM_MEMORY_BIN || "swarm-memory";

// Effective config.toml path — same resolution swarm-memory's own CLI uses
// (SWARM_MEMORY_CONFIG env override, else ~/.config/swarm-memory/config.toml;
// see swarm_memory/config.py's load_config()). Resolved fresh on every call
// (not cached at module load) so tests can point this at a throwaway fixture
// via process.env without ever touching the real file.
function defaultConfigPath() {
  return (
    process.env.SWARM_MEMORY_CONFIG ||
    path.join(homedir(), ".config", "swarm-memory", "config.toml")
  );
}

// Where `remember` writes note files before they are indexed. Append-only;
// the Qdrant collections themselves are never wiped or re-embedded wholesale.
// Read per call, not at import: src/instance.mjs sets MNEMOSYNE_NOTES_DIR to
// <home>/notes after this module may already be loaded (PANT-2174).
function notesDirPath() {
  return process.env.MNEMOSYNE_NOTES_DIR || path.join(homedir(), ".local", "share", "mnemosyne", "notes");
}

const CLI_TIMEOUT_MS = Number(process.env.MNEMOSYNE_CLI_TIMEOUT_MS || 90_000);
const HEALTH_TIMEOUT_MS = Number(process.env.MNEMOSYNE_HEALTH_TIMEOUT_MS || 30_000);
// mnemosyne-reconcile does one `swarm-memory grep` per note file it has not
// already confirmed synced -- ~40s observed for 35 sequential lookups on a
// real machine, well over the old 30s default. Since PANT-2983 it runs those
// lookups concurrently and skips files its manifest already confirmed, so a
// steady-state run only checks new notes; reconcileDrift() (below) also runs
// it in the background and never blocks health() on it.
const RECONCILE_TIMEOUT_MS = Number(process.env.MNEMOSYNE_RECONCILE_TIMEOUT_MS || 120_000);
const RECONCILE_BIN =
  process.env.MNEMOSYNE_RECONCILE_BIN ||
  path.join(__dirname, "..", "bin", "mnemosyne-reconcile");

// A generous env so the child CLI finds uv-installed tools + the qdrant key.
// Built fresh on every call (not cached at module load) — same rationale as
// defaultConfigPath() above: tests set env vars like SWARM_MEMORY_CONFIG /
// SWARM_MEMORY_GRAPH_DB on process.env after this module is imported (via a
// throwaway fixture), and a stale snapshot would silently ignore them.
function childEnv() {
  return {
    ...process.env,
    PATH: `/opt/homebrew/bin:${homedir()}/.local/bin:${process.env.PATH || ""}`,
  };
}

export async function run(args, { timeout = CLI_TIMEOUT_MS, signal } = {}) {
  const { stdout, stderr } = await execFileP(CLI, args, {
    timeout,
    signal,
    maxBuffer: 32 * 1024 * 1024,
    env: childEnv(),
  });
  return { stdout, stderr };
}

function parseReconcileOutput(stdout) {
  const parsed = JSON.parse(stdout);
  const driftCount = Number(parsed.drift_count);
  if (!Number.isFinite(driftCount)) {
    throw new Error("reconcile output missing numeric drift_count");
  }
  return { drift_count: driftCount };
}

async function runReconcile() {
  try {
    const { stdout } = await execFileP(RECONCILE_BIN, ["--json"], {
      timeout: RECONCILE_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: childEnv(),
    });
    return parseReconcileOutput(stdout);
  } catch (e) {
    if (e.stdout) {
      try {
        return parseReconcileOutput(e.stdout);
      } catch {
        // Fall through to explicit null below.
      }
    }
    return {
      drift_count: null,
      reconcile_error: String(e.message || e),
    };
  }
}

// reconcileDrift — bin/mnemosyne-reconcile shells one `swarm-memory grep`
// per tracked note file (O(N) in the size of ~/.local/share/mnemosyne/notes),
// so its real cost grows with how much has ever been remembered — it
// already takes ~40s at 35 notes on this machine. health() must stay a fast
// liveness-adjacent check, so this never blocks a health() call on a live
// reconcile run: it returns the last cached result immediately and kicks off
// a background refresh (deduped — a refresh already in flight is reused,
// never doubled) whenever the cache is missing or older than
// DRIFT_CACHE_MAX_AGE_MS. First-ever call before any refresh has completed
// returns drift_count: null with reconciling: true, not a hang.
const DRIFT_CACHE_MAX_AGE_MS = Number(process.env.MNEMOSYNE_DRIFT_CACHE_MAX_AGE_MS || 5 * 60_000);
let _driftCache = null; // { result, at }
let _driftRefreshInFlight = null; // Promise, deduped across concurrent health() calls
async function reconcileDrift() {
  const isStale = !_driftCache || Date.now() - _driftCache.at > DRIFT_CACHE_MAX_AGE_MS;
  if (isStale && !_driftRefreshInFlight) {
    _driftRefreshInFlight = runReconcile()
      .then((result) => {
        _driftCache = { result, at: Date.now() };
        return result;
      })
      .finally(() => {
        _driftRefreshInFlight = null;
      });
  }
  if (_driftCache) {
    return { ...(_driftCache.result), reconciling: isStale };
  }
  // No cached result yet (cold start, right after boot) — never block
  // health() waiting for it, even the first time. A refresh is already
  // in flight; the next health() call within DRIFT_CACHE_MAX_AGE_MS after
  // it finishes will get the real number.
  return { drift_count: null, reconciling: true };
}

// Cache the effective config (from `swarm-memory config`) so `remember` can
// resolve which collection a scope writes to, and GET /config can expose the
// rest (qdrant_url, embedder) read-only without a second shell-out.
let _scopeMap = null;
export async function scopeMap() {
  if (isEmbeddedBackend()) return embedded.scopeMap();
  if (_scopeMap) return _scopeMap;
  const { stdout } = await run(["config"]);
  const cfg = JSON.parse(stdout);
  _scopeMap = {
    qdrant_url: cfg.qdrant_url || null,
    embedder: cfg.embedder || null,
    scopes: cfg.scopes || {},
    ladder: cfg.ladder || {},
    default_scope: cfg.default_scope || "top",
    fallback_collection: cfg.fallback_collection || "claude_knowledge",
  };
  return _scopeMap;
}

// resetScopeMapCache — s-05's "Refresh config cache" action. Clears ONLY the
// in-memory _scopeMap cache above, so the next scopeMap() call (reached via
// GET /scopes, GET /config, or remember()'s scope->collection lookup)
// re-shells out to `swarm-memory config` and reads it fresh instead of
// serving the cached copy. This function itself does not call run() —
// spawns ZERO subprocesses, touches ZERO external state: not Qdrant, not
// config.toml (no read, no write), not graph.sqlite. This is the entire,
// deliberately narrow meaning of "clear"/"refresh" in this codebase — never
// confuse this with deleting or wiping anything. See
// s-05-reindex-controls.yaml and SERVICE.md's hard no-wipe guardrail.
export function resetScopeMapCache() {
  _scopeMap = null;
  return { cache_cleared: true };
}

// health — run the engine self-test (Qdrant + embedder + graph reachability).
export async function health() {
  if (isEmbeddedBackend()) return embedded.health();
  const last_check = new Date().toISOString();
  const drift = await reconcileDrift();
  try {
    const { stdout, stderr } = await run(["check"], { timeout: HEALTH_TIMEOUT_MS });
    const text = stdout + stderr;
    const ok = /result:\s*PASS/i.test(text);
    return { ok, engine: "swarm-memory", detail: text.trim(), ...drift, last_check };
  } catch (e) {
    return { ok: false, engine: "swarm-memory", error: String(e.message || e), ...drift, last_check };
  }
}

// scopes — the configured scopes + escalation ladders (the layer map).
export async function scopes() {
  const m = await scopeMap();
  return m;
}

// recall(query, scope, {hits, escalate, minScore, cwd, includeCrossBranchProvisional}) —
// semantic recall with surrounding context + full provenance, straight from
// the engine's --json.
//
// la-05-recall-status-filtering: the merged result is filtered by flight
// status (la-04) before being returned. Default: confirmed-only across
// branches, EXCEPT the caller's own current branch's `provisional` writes,
// which are always included (an agent sees its own in-flight work). The
// caller's branch is resolved from `opts.cwd` (defaulting to process.cwd(),
// same convention as remember()'s `opts.cwd`) via real git state — never
// assumed. Pass `opts.includeCrossBranchProvisional: true` to explicitly
// opt into seeing cross-branch provisional/superseded entries too (for
// review/debugging use cases). See status-filter.mjs for the filtering
// rules. Entries with no flight-status header (pre-la-04 legacy notes, or
// hits from a layer with no git-context concept) are never filtered.
// kw-01-js-server-parallel-keyword: identity used to dedupe a hit that both
// the vector layer and the keyword (grep) layer independently found. Prefer
// the swarm-memory chunk identity (full_path/location/source + chunk_index)
// when available -- that's a real "same chunk" match. When chunk_index isn't
// present (e.g. a layer that doesn't report it), fall back to the hit text
// itself so two different, unrelated hits that merely share a source file
// are never incorrectly collapsed into one.
function hitIdentity(hit) {
  const source = hit.full_path || hit.location || hit.source || "";
  const chunk = hit.chunk_index != null ? String(hit.chunk_index) : String(hit.text || "");
  return `${source}::${chunk}`;
}

// kw-01: merges the vector result shape ({total_hits, scopes[]}) with the
// keyword result shape (also normalized to {total_hits, scopes[]} by grep())
// into one response. Per scope: keyword hits are appended after vector hits
// (vector stays ranked first since it carries a real similarity score);
// a hit found by both paths (same source+chunk) is kept once, with its
// match_type promoted to "both" and provenance.matched_both noted so the
// dual-match signal isn't silently dropped.
function mergeVectorAndKeyword(vectorResult, keywordResult) {
  const scopesByName = new Map();
  const order = [];

  for (const s of Array.isArray(vectorResult.scopes) ? vectorResult.scopes : []) {
    const clone = { ...s, hits: Array.isArray(s.hits) ? [...s.hits] : [] };
    scopesByName.set(s.scope, clone);
    order.push(s.scope);
  }

  for (const ks of Array.isArray(keywordResult?.scopes) ? keywordResult.scopes : []) {
    let target = scopesByName.get(ks.scope);
    if (!target) {
      target = { ...ks, hits: [] };
      scopesByName.set(ks.scope, target);
      order.push(ks.scope);
    }
    const seen = new Map(target.hits.map((h) => [hitIdentity(h), h]));
    for (const kh of Array.isArray(ks.hits) ? ks.hits : []) {
      const id = hitIdentity(kh);
      const existing = seen.get(id);
      if (existing) {
        // Same source+chunk found by both paths: keep the existing (vector)
        // hit -- it carries a real similarity score -- but note the keyword
        // path also matched it rather than dropping that signal.
        existing.match_type = "both";
        existing.provenance = existing.provenance || {};
        existing.provenance.matched_both = true;
      } else {
        target.hits.push(kh);
        seen.set(id, kh);
      }
    }
  }

  const scopes = order.map((name) => scopesByName.get(name));
  const total_hits = scopes.reduce((n, s) => n + (Array.isArray(s.hits) ? s.hits.length : 0), 0);
  return { query: vectorResult.query, total_hits, scopes };
}

export async function recall(query, scope, opts = {}) {
  if (!query || !String(query).trim()) {
    const err = new Error("query is required");
    err.status = 400;
    throw err;
  }
  if (isEmbeddedBackend()) {
    // Hybrid BM25 + vector with RRF fusion happens inside the embedded store;
    // there is no swarm-memory graph to merge, so the code-graph layer is not
    // attempted. Status filtering and refs are applied exactly as below.
    const result = await embedded.recall(query, scope, opts);
    result.layers_attempted = result.retrieval.mode === "hybrid" ? ["vector", "lexical"] : ["lexical"];
    return decorateRefs(await applyStatusFilter(result, opts));
  }
  const args = ["recall", String(query), "--json", "--hits", String(opts.hits || 5)];
  if (scope) args.push("--scope", String(scope));
  if (opts.escalate) args.push("--escalate");
  if (opts.minScore != null) args.push("--min-score", String(opts.minScore));
  if (opts.radius != null) args.push("--radius", String(opts.radius));

  // kw-01: vector and keyword (grep) are ALWAYS run in parallel now, not as a
  // sequential escalation gated on vector's hit count. Per
  // docs/qdrant-hybrid-retrieval-experiment.md's recommendation: this corpus's
  // own score calibration (see ~/.config/swarm-memory/config.toml's comment)
  // shows real matches and noise land in nearly the same 0.50-0.56 score
  // band, so a "how weak is weak enough to escalate" threshold isn't
  // reliable here -- run both, merge, and let honest provenance sort it out.
  // Promise.allSettled (not Promise.all) so one side's rejection doesn't
  // prevent the other's results from being used, and the added latency is
  // the max of the two calls, not their sum.
  const [vectorOutcome, keywordOutcome] = await Promise.allSettled([run(args), grep(query, scope, opts)]);

  let vectorResult;
  let vectorError = null;
  if (vectorOutcome.status === "fulfilled") {
    try {
      vectorResult = JSON.parse(vectorOutcome.value.stdout);
      // Decorate provenance
      if (vectorResult.scopes) {
        for (const s of vectorResult.scopes) {
          if (s.hits) {
            for (const h of s.hits) {
              h.provenance = h.provenance || {};
              h.provenance.layer = "vector";
              h.match_type = "semantic";
            }
          }
        }
      }
    } catch (e) {
      vectorError = e;
      console.error(`[mnemosyne] ERROR recall: vector layer unavailable: ${e.message}`);
      vectorResult = { total_hits: 0, scopes: [] };
    }
  } else {
    vectorError = vectorOutcome.reason;
    console.error(`[mnemosyne] ERROR recall: vector layer unavailable: ${vectorError.message}`);
    vectorResult = { total_hits: 0, scopes: [] };
  }

  let keywordResult = null;
  let keywordError = null;
  if (keywordOutcome.status === "fulfilled") {
    keywordResult = keywordOutcome.value;
    // grep() already decorates provenance.layer = "file"; add match_type
    // here (recall()'s own concern, not grep()'s) without touching grep().
    if (keywordResult.scopes) {
      for (const s of keywordResult.scopes) {
        if (s.hits) {
          for (const h of s.hits) {
            h.match_type = "keyword";
          }
        }
      }
    }
  } else {
    keywordError = keywordOutcome.reason;
    console.error(`[mnemosyne] ERROR recall: keyword (file) layer failed: ${keywordError.message}`);
  }

  // Both layers failed: same "throw the original vector error" contract the
  // old sequential-fallback path had when its escalation attempt also failed.
  if (vectorError && keywordError) {
    throw vectorError;
  }

  vectorResult.query = String(query);
  let recallResult = mergeVectorAndKeyword(vectorResult, keywordResult);

  // Preserve the existing vector-error degradation-marker behavior exactly:
  // when vector genuinely errored, every hit in the merged result is (by
  // construction) from the keyword layer alone, and gets marked degraded --
  // a distinct concern from "also try keyword", not a replacement for it.
  if (vectorError) {
    for (const s of recallResult.scopes) {
      for (const h of s.hits || []) {
        h.provenance = h.provenance || {};
        h.provenance.degraded = true;
      }
    }
  }

  // layers_attempted honestly reflects that both were genuinely tried on
  // every successful call -- not just the old escalation-fallback ones.
  recallResult.layers_attempted = ["vector", "file"];

  // Merge the code-graph layer after the vector+keyword recall path has
  // produced its merged result.
  const { CodeGraphLayer } = await import("./layers/code-graph.mjs");
  const { mergeLayerResults } = await import("./merge.mjs");
  const graphLayer = new CodeGraphLayer();
  const graphHits = await graphLayer.recall(String(query));
  const withGraph = mergeLayerResults(recallResult, graphHits);
  withGraph.layers_attempted = [...recallResult.layers_attempted, "code-graph"];
  // PANT-838: host-independent `ref` per hit (see refs.mjs).
  return decorateRefs(await applyStatusFilter(withGraph, opts));
}

// applyStatusFilter — la-05-recall-status-filtering. Resolves the caller's
// own current git branch from opts.cwd (never fatal to recall() if
// unresolvable — an ambiguous git context degrades to the safe default:
// no branch to prove "this is my own provisional work" against, so
// cross-branch provisional entries stay excluded, same as any other
// caller whose branch can't be confirmed), then filters every scope's hits
// and recomputes total_hits to match.
async function applyStatusFilter(result, opts) {
  let callerBranch = null;
  try {
    const ctx = await detectGitContext({ cwd: opts.cwd });
    callerBranch = ctx.branch;
  } catch (e) {
    if (!(e instanceof GitContextDetectionError)) throw e;
    // Fall through with callerBranch staying null.
  }

  const filterOptions = {
    callerBranch,
    includeCrossBranchProvisional: opts.includeCrossBranchProvisional === true,
  };

  if (Array.isArray(result.scopes)) {
    for (const s of result.scopes) {
      if (Array.isArray(s.hits)) {
        s.hits = await filterHitsByStatus(s.hits, filterOptions);
      }
    }
    result.total_hits = result.scopes.reduce((n, s) => n + (Array.isArray(s.hits) ? s.hits.length : 0), 0);
  }

  return result;
}

// remember(text, scope, {tag, status, sourceRef, cwd, defaultBranch}) —
// write-back. Persists the note to a file, then indexes (upserts,
// --no-prune) it into the scope's collection so it becomes immediately
// recallable. Additive only: never prunes other files' chunks.
//
// la-04-flight-status-schema: every write also carries a flight `status`
// (provisional|confirmed|superseded) + `source_ref` ({branch, commit_sha,
// pr_url}), auto-detected from real cwd git state unless the caller passes
// both explicitly. An explicit sourceRef may omit commit_sha (PANT-977: a
// client-level note has no commit); the header then reads `commit=none`.
// Outside a Git repository, notes are confirmed with branch=none and no commit.
// Auto-detection failing on an ambiguous repo state
// (detached HEAD or broken Git) fails the whole write loudly —
// same "never write with guessed data" contract as this function's existing
// swarm-memory failure handling, and this story's explicit risk mitigation.
// Recall-side filtering on `status` is la-05 — not implemented here.
// Note files are named `<timestamp>-<tag>-<random>.md` and created with the
// `wx` flag, so two same-tag writes in the same millisecond can never
// overwrite each other: the random suffix makes a clash vanishingly
// unlikely, and `wx` turns the rare clash that does happen into an EEXIST we
// retry with a fresh suffix instead of a silent overwrite.
async function writeNewNoteFile(base, content) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const file = path.join(notesDirPath(), `${base}-${randomBytes(4).toString("hex")}.md`);
    try {
      await writeFile(file, content, { encoding: "utf8", flag: "wx" });
      return file;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  throw new Error(`could not allocate a unique note file name for ${base}`);
}

function badRequest(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Flight status + source_ref for a write: both explicit, or auto-detected
// from the caller's git cwd (la-04). Shared by remember() and rememberBatch().
async function resolveWriteContext(opts) {
  const explicitStatus = opts.status;
  const explicitSourceRef = opts.sourceRef || opts.source_ref;
  let status;
  let sourceRef;
  if (explicitStatus !== undefined || explicitSourceRef !== undefined) {
    if (explicitStatus === undefined || explicitSourceRef === undefined) {
      const err = new Error(
        "opts.status and opts.sourceRef must both be provided together, or both omitted to auto-detect"
      );
      err.status = 400;
      throw err;
    }
    if (!STATUSES.includes(explicitStatus)) {
      const err = new Error(`invalid status '${explicitStatus}'. must be one of: ${STATUSES.join(", ")}`);
      err.status = 400;
      throw err;
    }
    try {
      sourceRef = normalizeSourceRef(explicitSourceRef);
    } catch (e) {
      const err = new Error(`invalid source_ref: ${e.message}`);
      err.status = 400;
      throw err;
    }
    status = explicitStatus;
  } else {
    try {
      const detected = await autoDetectWriteContext({ cwd: opts.cwd, defaultBranch: opts.defaultBranch });
      status = detected.status;
      sourceRef = detected.source_ref;
    } catch (e) {
      if (e instanceof GitContextDetectionError && e.reason === "not_repository") {
        return { status: "confirmed", sourceRef: { branch: "none", commit_sha: null, pr_url: null } };
      }
      if (e instanceof GitContextDetectionError) {
        const err = new Error(
          `write-through rejected: flight-status auto-detection failed: ${e.message}. Pass opts.status and opts.sourceRef explicitly ` +
            `(HTTP/MCP: \`status\` + \`source_ref\` in the body) to write anyway.`
        );
        err.status = 422;
        throw err;
      }
      throw e;
    }
  }
  return { status, sourceRef };
}

// ---- mn-01 (mnemosyne#101): save by link -----------------------------------
// A caller that owns its own keys (GigRadar, Sosia: `program:kind/id`) sends
// `link`. The note file is named from the link, so saving the same link again
// overwrites that one file and re-indexes it with pruning: one note per link,
// never an old version ranking beside the new one. forgetLink() removes the
// file as well as the chunks, so neither recall nor a later reindex of the
// notes folder can bring it back. Embedded backend only for now: the Qdrant
// path has no way to drop a note's points and refuses a link loudly.

export const LINK_MAX_LENGTH = 512;

/** Validates a caller's link; returns it trimmed, or throws 400. */
export function validateLink(link) {
  if (typeof link !== "string") throw badRequest("link must be a string");
  const v = link.trim();
  if (!v) throw badRequest("link must not be empty");
  if (v.length > LINK_MAX_LENGTH) throw badRequest(`link is longer than ${LINK_MAX_LENGTH} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(v)) throw badRequest("link must not contain spaces or control characters");
  return v;
}

/** The note file a link is saved in: one file per link, named by its hash. */
export function linkNoteFile(link) {
  return path.join(notesDirPath(), `link-${createHash("sha256").update(link).digest("hex").slice(0, 40)}.md`);
}

function refuseLinkWithoutEmbedded() {
  return badRequest(
    "save-by-link needs the embedded backend (MNEMOSYNE_VECTOR_BACKEND=embedded or MNEMOSYNE_HOME): " +
      "the Qdrant path cannot drop a note's old chunks yet, so a link would leave old versions behind",
    501
  );
}

function noteHeader(useScope, status, sourceRef, link, writer = null) {
  return (
    `<!-- remembered via Mnemosyne @ ${new Date().toISOString()} scope=${useScope} ` +
    `status=${status} branch=${sourceRef.branch} commit=${sourceRef.commit_sha ?? NO_COMMIT}` +
    (link ? ` link=${encodeURIComponent(link)}` : "") +
    (writer ? ` writer=${encodeURIComponent(writer)}` : "") +
    ` -->\n`
  );
}

// mn-03: the writer a note is saved by is a plain name (the layer file's rule).
const WRITER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Validates an optional writer name; returns it or null, or throws 400. */
export function validateWriter(writer) {
  if (writer == null || writer === "") return null;
  if (typeof writer !== "string" || !WRITER_NAME_RE.test(writer)) {
    throw badRequest("writer must be a plain name: letters, digits, '-' and '_' (at most 64)");
  }
  return writer;
}

// Writes a link's note file in place (temp file + rename, so a reader never
// sees half a note). Returns {file, replaced}.
async function writeLinkNoteFile(link, content) {
  const file = linkNoteFile(link);
  let replaced = false;
  try {
    await stat(file);
    replaced = true;
  } catch {
    /* new link */
  }
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, file);
  return { file, replaced };
}

function resolveWriteScope(m, scope) {
  const useScope = scope || "personal";
  const collection = m.scopes[useScope];
  if (!collection) throw badRequest(`unknown scope '${useScope}'. known: ${Object.keys(m.scopes).join(", ")}`);
  return { useScope, collection };
}

async function rememberByLink(text, link, useScope, collection, status, sourceRef, writer = null) {
  await mkdir(notesDirPath(), { recursive: true });
  const { file, replaced } = await writeLinkNoteFile(
    link,
    noteHeader(useScope, status, sourceRef, link, writer) + String(text) + "\n"
  );
  const s = embedded.store();
  // Saved again under another scope: the old copy goes.
  s.deleteSource(file, { exceptCollection: collection });
  let res;
  try {
    res = await embedded.indexFiles(collection, [file], { prune: true });
  } catch (e) {
    const err = new Error(`write-through failed: embedded index errored, file kept at ${file} for recovery: ${e.message}`);
    err.status = 500;
    err.file = file;
    throw err;
  }
  if (!(res.chunks_upserted > 0)) {
    const err = new Error(`write-through failed: embedded store did not confirm chunks_upserted, file kept at ${file} for recovery`);
    err.status = 500;
    err.file = file;
    throw err;
  }
  return {
    remembered: true,
    link,
    replaced,
    scope: useScope,
    collection,
    file,
    chunks_upserted: res.chunks_upserted,
    engine_output:
      `embedded: ${replaced ? "replaced" : "saved"} ${link} as ${res.chunks_upserted} chunks in ${collection}` +
      (res.embed_failures ? ` (${res.embed_failures} embed failures: stored lexical-only, backfilled on recall)` : ""),
    embed_failures: res.embed_failures,
    status,
    source_ref: sourceRef,
  };
}

/**
 * forgetLink(link) — removes a note saved by link: its file and its chunks in
 * every collection. Idempotent: an unknown link answers forgotten:false.
 */
export async function forgetLink(link) {
  const v = validateLink(link);
  if (!isEmbeddedBackend()) throw refuseLinkWithoutEmbedded();
  const file = linkNoteFile(v);
  let fileRemoved = false;
  try {
    await unlink(file);
    fileRemoved = true;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const s = embedded.store();
  const chunksDeleted = s.deleteLink(v) + s.deleteSource(file);
  s.wipeDisk();
  return { link: v, forgotten: fileRemoved || chunksDeleted > 0, file_removed: fileRemoved, chunks_deleted: chunksDeleted };
}

export const BATCH_MAX_ENTRIES = Number(process.env.MNEMOSYNE_BATCH_MAX_ENTRIES || 5000);

/**
 * rememberBatch(entries, {status, sourceRef, cwd, defaultBranch}) — saves many
 * notes by link in one call. Each entry is {link, text, scope?, tag?}. Every
 * valid entry is saved; a bad one is named in `errors` ({index, link, error})
 * and does not stop the rest. The write context (status/source_ref) is
 * resolved once for the whole batch.
 */
export async function rememberBatch(entries, opts = {}) {
  if (!Array.isArray(entries) || !entries.length) throw badRequest("entries must be a non-empty array");
  if (entries.length > BATCH_MAX_ENTRIES) throw badRequest(`at most ${BATCH_MAX_ENTRIES} entries per call (got ${entries.length})`);
  if (!isEmbeddedBackend()) throw refuseLinkWithoutEmbedded();
  const writer = validateWriter(opts.writer);
  const m = await scopeMap();
  const { status, sourceRef } = await resolveWriteContext(opts);
  const errors = [];
  const results = [];
  const seen = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const rawLink = e && typeof e === "object" ? e.link : undefined;
    try {
      if (!e || typeof e !== "object" || Array.isArray(e)) throw badRequest("entry must be an object {link, text, scope?}");
      const link = validateLink(e.link);
      if (seen.has(link)) throw badRequest(`duplicate link: also at index ${seen.get(link)}`);
      if (typeof e.text !== "string" || !e.text.trim()) throw badRequest("text is required");
      const { useScope, collection } = resolveWriteScope(m, e.scope ?? opts.scope);
      seen.set(link, i);
      const r = await rememberByLink(e.text, link, useScope, collection, status, sourceRef, writer);
      results.push({ index: i, link, scope: useScope, replaced: r.replaced, chunks_upserted: r.chunks_upserted });
    } catch (err) {
      if (!err.status || err.status >= 500) console.error(`[mnemosyne] ERROR remember batch entry ${i}: ${err.message}`);
      errors.push({ index: i, link: typeof rawLink === "string" ? rawLink : null, error: err.message });
    }
  }
  return {
    saved: results.length,
    replaced: results.filter((r) => r.replaced).length,
    failed: errors.length,
    errors,
    results,
    status,
    source_ref: sourceRef,
  };
}

export async function remember(text, scope, opts = {}) {
  if (!text || !String(text).trim()) throw badRequest("text is required");
  const link = opts.link == null ? null : validateLink(opts.link);
  if (link && !isEmbeddedBackend()) throw refuseLinkWithoutEmbedded();
  const writer = validateWriter(opts.writer);
  const m = await scopeMap();
  const { useScope, collection } = resolveWriteScope(m, scope);
  const { status, sourceRef } = await resolveWriteContext(opts);
  if (link) return rememberByLink(text, link, useScope, collection, status, sourceRef, writer);

  await mkdir(notesDirPath(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const tag = (opts.tag || "note").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
  const header = noteHeader(useScope, status, sourceRef, null, writer);
  const file = await writeNewNoteFile(`${stamp}-${tag}`, header + String(text) + "\n");

  if (isEmbeddedBackend()) {
    let res;
    try {
      res = await embedded.indexFiles(collection, [file], { prune: false });
    } catch (e) {
      console.error(`[mnemosyne] ERROR remember: embedded index failed for scope=${useScope} file=${file}: ${e.message}`);
      const err = new Error(`write-through failed: embedded index errored, file kept at ${file} for recovery: ${e.message}`);
      err.status = 500;
      err.file = file;
      throw err;
    }
    if (!(res.chunks_upserted > 0)) {
      const err = new Error(
        `write-through failed: embedded store did not confirm chunks_upserted, file kept at ${file} for recovery`
      );
      err.status = 500;
      err.file = file;
      throw err;
    }
    return {
      remembered: true,
      scope: useScope,
      collection,
      file,
      chunks_upserted: res.chunks_upserted,
      engine_output:
        `embedded: upserted ${res.chunks_upserted} chunks into ${collection}` +
        (res.embed_failures ? ` (${res.embed_failures} embed failures: stored lexical-only, backfilled on recall)` : ""),
      embed_failures: res.embed_failures,
      status,
      source_ref: sourceRef,
    };
  }

  // Direct-mapped scope -> collection; index appends this one new file. The
  // file above is already on disk and is kept regardless of what happens
  // next — it is the recovery artifact for manual reconciliation if the
  // Qdrant upsert below diverges from it.
  const args = ["index", collection, "--no-prune", file];
  let out;
  try {
    const { stdout, stderr } = await run(args);
    out = (stdout + stderr).trim();
  } catch (e) {
    const detail = `${e.stdout || ""}${e.stderr || ""}`.trim() || e.message;
    console.error(
      `[mnemosyne] ERROR remember: swarm-memory index failed for scope=${useScope} file=${file}: ${detail}`
    );
    const err = new Error(
      `write-through failed: index command errored, file kept at ${file} for recovery: ${detail}`
    );
    err.status = 500;
    err.file = file;
    throw err;
  }

  const upserted = /upserted\s+(\d+)\s+chunks/i.exec(out);
  const chunksUpserted = upserted ? Number(upserted[1]) : 0;
  if (!(chunksUpserted > 0)) {
    console.error(
      `[mnemosyne] ERROR remember: swarm-memory index reported no upserted chunks for scope=${useScope} file=${file}: ${out || "(empty output)"}`
    );
    const err = new Error(
      `write-through failed: Qdrant upsert did not confirm chunks_upserted, file kept at ${file} for recovery: ${out || "(empty output)"}`
    );
    err.status = 500;
    err.file = file;
    throw err;
  }

  return {
    remembered: true,
    scope: useScope,
    collection,
    file,
    chunks_upserted: chunksUpserted,
    engine_output: out,
    status,
    source_ref: sourceRef,
  };
}

// reindexPaths(collection, paths) — s-05's general-purpose targeted Reindex
// action (POST /index), wrapping `swarm-memory index <collection>
// <paths...>`. Named distinctly from reindex(scope, opts) below (POST
// /reindex, the bulk scope-wide action) — same underlying CLI verb, two
// different operator intents, see SERVICE.md's "Two reindex paths". This is
// DELIBERATELY the CLI's DEFAULT pruning behavior — --no-prune is NEVER
// passed here. That flag is reserved for remember()'s pure-additive
// single-note-file writes above (a freshly generated file has nothing to
// prune anyway). Default pruning, per swarm_memory/indexer.py's
// index_paths(): for each indexed path, after upserting its chunks, the CLI
// deletes points matching `full_path == <that exact file>` AND
// `chunk_index >= <its new chunk count>` — i.e. only the stale tail chunks
// of a file that shrank since its last index, scoped strictly to that one
// file's own full_path. It is never a collection-wide delete and never
// touches any file that wasn't passed in `paths`. This is refresh/cleanup,
// not a wipe.
//
// Requires an explicit, operator-selected collection (from the s-02 lanes
// list in the UI) and at least one path — no "reindex everything" / no
// wildcard / no-target mode is supported. Both are validated (400) before
// any subprocess is spawned.
export async function reindexPaths(collection, paths) {
  if (!collection || !String(collection).trim()) {
    const err = new Error("collection is required");
    err.status = 400;
    throw err;
  }
  const pathList = Array.isArray(paths)
    ? paths.map((p) => String(p).trim()).filter(Boolean)
    : [];
  if (pathList.length === 0) {
    const err = new Error("at least one path is required");
    err.status = 400;
    throw err;
  }
  // Reindexing an operator-selected path set (potentially a whole directory)
  // can genuinely take a while against the live embedder + Qdrant Cloud —
  // give it a generous floor well above the default CLI_TIMEOUT_MS, which is
  // sized for single-call recall/remember/grep, not bulk indexing.
  if (isEmbeddedBackend()) {
    // Same file walk the CLI does for a directory argument, through the
    // index guard (no symlinks, no dotfiles, stays under the given root).
    const files = [];
    for (const p of pathList) {
      const st = await stat(p).catch(() => null);
      if (st && st.isDirectory()) {
        for await (const f of walkReindexable(p)) files.push(f);
      } else {
        files.push(p);
      }
    }
    const res = await embedded.indexFiles(String(collection), files, { prune: true });
    return {
      reindexed: true,
      collection: String(collection),
      paths: pathList,
      files_indexed: res.files_indexed,
      chunks_upserted: res.chunks_upserted,
      embed_failures: res.embed_failures,
      total_points: res.total_points,
      engine_output:
        `embedded: ${res.files_indexed} files indexed, ${res.chunks_upserted} chunks upserted, ` +
        `${res.embed_failures} embed failures -> ${res.total_points} total points` +
        (res.errors.length ? `; ${res.errors.length} unreadable: ${res.errors.map((e) => e.file).join(", ")}` : ""),
    };
  }
  const timeout = Math.max(CLI_TIMEOUT_MS, 10 * 60_000);
  const args = ["index", String(collection), ...pathList];
  const { stdout, stderr } = await run(args, { timeout });
  const out = (stdout + stderr).trim();
  // Matches cmd_index's real summary line (swarm_memory/cli.py):
  //   "✓ <collection>: N files indexed, M chunks upserted, F embed failures → T total points"
  const summary =
    /✓\s+\S+:\s+(\d+)\s+files indexed,\s+(\d+)\s+chunks upserted,\s+(\d+)\s+embed failures\s+→\s+([\d,]+)\s+total points/.exec(
      out
    );
  return {
    reindexed: true,
    collection: String(collection),
    paths: pathList,
    files_indexed: summary ? Number(summary[1]) : null,
    chunks_upserted: summary ? Number(summary[2]) : null,
    embed_failures: summary ? Number(summary[3]) : null,
    total_points: summary ? Number(summary[4].replace(/,/g, "")) : null,
    engine_output: out,
  };
}

// grep(query, scope, {hits, escalate, radius, timeout, signal}) — KEYWORD scroll (no embedder).
// Deterministic exact-string matching — the reliable path for identifiers
// (ticket IDs, error codes, tokens) that semantic recall does not encode well.
export async function grep(query, scope, opts = {}) {
  if (!query || !String(query).trim()) {
    const err = new Error("query is required");
    err.status = 400;
    throw err;
  }
  if (isEmbeddedBackend()) return decorateRefs(await embedded.grep(query, scope, opts));
  const args = ["grep", String(query), "--json", "--hits", String(opts.hits || 5)];
  if (scope) args.push("--scope", String(scope));
  if (opts.escalate) args.push("--escalate");
  if (opts.radius != null) args.push("--radius", String(opts.radius));
  const runOpts = {};
  if (opts.timeout) runOpts.timeout = opts.timeout;
  if (opts.signal) runOpts.signal = opts.signal;
  const { stdout } = await run(args, runOpts);
  // grep --json returns a top-level array of {scope,collection,hits[]}.
  // Normalize to the recall shape ({total_hits, scopes[]}) so consumers merge cleanly.
  const scopesArr = JSON.parse(stdout);
  
  // Decorate provenance
  for (const s of scopesArr) {
    if (s.hits) {
      for (const h of s.hits) {
        h.provenance = h.provenance || {};
        h.provenance.layer = "file";
      }
    }
  }
  
  const total = scopesArr.reduce((n, s) => n + (s.hits ? s.hits.length : 0), 0);
  return decorateRefs({ query: String(query), total_hits: total, scopes: scopesArr, match_mode: "keyword" });
}

// --- graph: READ-ONLY impact-graph exploration ------------------------------
//
// Wraps `swarm-memory graph {stats,edges,impact,deps}` — the graph's own
// query verbs. Deliberately does NOT wrap `graph add`/`graph remove` (the
// graph's mutation verbs): nothing in the design discussion calls for
// editing the graph from the UI, and doing so would be scope creep beyond
// what s-04 asked for. See s-04-graph-view.yaml's acceptance criteria.

// graphStats — graph size + origin breakdown. `graph stats` has no --json
// flag because its output is already bare JSON (confirmed via a live run:
// `{"nodes": 22, "edges": 30, "edges_by_origin": {...}, "db": "..."}`).
export async function graphStats() {
  const { stdout } = await run(["graph", "stats"]);
  return JSON.parse(stdout);
}

// graphEdges(node?) — list edges, or only those touching `node` when given.
// Each edge: {src, predicate, dst, origin, created_at}.
export async function graphEdges(node) {
  const args = ["graph", "edges"];
  if (node) args.push(String(node));
  args.push("--json");
  const { stdout } = await run(args);
  return JSON.parse(stdout);
}

function requireGraphNode(node, who) {
  if (!node || !String(node).trim()) {
    const err = new Error(`${who}: node is required`);
    err.status = 400;
    throw err;
  }
}

// graphImpact(node, {depth}) — reverse closure: what is affected if `node`
// changes. A node with no impact (or an unknown node) returns `[]` with a
// clean exit — confirmed live, not assumed — so this never throws for a
// merely-unknown node, only for a missing/blank one.
export async function graphImpact(node, opts = {}) {
  requireGraphNode(node, "graph impact");
  const args = ["graph", "impact", String(node), "--json"];
  if (opts.depth != null) args.push("--depth", String(opts.depth));
  const { stdout } = await run(args);
  return JSON.parse(stdout);
}

// graphDeps(node, {depth}) — forward closure: what `node` depends on. Same
// unknown-node-returns-[] behavior as graphImpact (confirmed live).
export async function graphDeps(node, opts = {}) {
  requireGraphNode(node, "graph deps");
  const args = ["graph", "deps", String(node), "--json"];
  if (opts.depth != null) args.push("--depth", String(opts.depth));
  const { stdout } = await run(args);
  return JSON.parse(stdout);
}

// --- addLane: the ONLY supported config.toml mutation ----------------------
//
// Adds a new [scopes]/[ladder] entry to swarm-memory's config.toml. Never
// removes or overwrites an existing entry, and never touches Qdrant — this is
// a local text-file edit only. Schema confirmed by reading the real
// ~/.config/swarm-memory/config.toml (read-only) and swarm_memory/config.py:
// [scopes] and [ladder] are flat tables (`name = "collection"` /
// `name = ["parent", ...]`), not `[scopes.<name>]` sub-tables.
//
// Atomic-write sequence (per s-02-lanes-browser):
//   1. Read the current config.toml.
//   2. Back it up to config.toml.bak (single generation — overwrites any
//      prior backup).
//   3. Textually insert the new entry/entries (surgical line insertion right
//      after the relevant table header — never touches existing lines).
//   4. Write the result to a temp file in the same directory.
//   5. Validate: run `swarm-memory --config <tmp> config` (the config
//      subcommand already emits JSON; it does not talk to Qdrant) and
//      confirm the new scope (and ladder, if given) round-trips exactly.
//   6. Only on success: rename the temp file over the original (atomic).
//      On ANY failure: delete the temp file and leave the original
//      byte-identical; throw a clear error.
const SCOPE_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COLLECTION_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/;

function tomlString(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Extracts the existing keys of a flat top-level TOML table by scanning raw
// text between `[tableName]` and the next `[...]` header (or EOF). This is a
// deliberately minimal text scan — not a full TOML parser — matched to the
// same surgical-insertion approach used for the write itself, so both read
// and write agree on where a table's boundaries are.
function tableKeys(text, tableName) {
  const headerRe = new RegExp(`^\\s*\\[${tableName}\\]\\s*$`);
  const anyHeaderRe = /^\s*\[/;
  const keys = [];
  let inTable = false;
  for (const line of text.split("\n")) {
    if (headerRe.test(line)) {
      inTable = true;
      continue;
    }
    if (inTable && anyHeaderRe.test(line)) break;
    if (inTable) {
      const m = /^\s*([A-Za-z0-9_.-]+)\s*=/.exec(line);
      if (m) keys.push(m[1]);
    }
  }
  return keys;
}

// Inserts a new line immediately after `[tableName]`'s header line — i.e.
// inside the table, before any of its existing entries. Existing lines are
// never modified or reordered.
function insertIntoTable(text, tableName, newLine) {
  const headerRe = new RegExp(`^\\s*\\[${tableName}\\]\\s*$`);
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => headerRe.test(l));
  if (idx === -1) {
    const err = new Error(`config.toml has no [${tableName}] table — refusing to guess where to insert`);
    err.status = 500;
    throw err;
  }
  lines.splice(idx + 1, 0, newLine);
  return lines.join("\n");
}

// In-process async mutex for config.toml writes: each caller chains onto the
// previous one's promise, so waiters sleep on the event loop (no busy-wait)
// and run strictly one at a time in arrival order. A failed write releases
// the lock just like a successful one.
let _configLock = Promise.resolve();
function withConfigLock(fn) {
  const result = _configLock.then(fn);
  _configLock = result.catch(() => {});
  return result;
}

export async function addLane(name, collection, ladder) {
  if (!name || !SCOPE_NAME_RE.test(String(name))) {
    const err = new Error(
      "invalid lane name: must start with a letter and contain only letters, digits, '-' or '_'"
    );
    err.status = 400;
    throw err;
  }
  if (!collection || !COLLECTION_NAME_RE.test(String(collection))) {
    const err = new Error(
      "invalid collection name: must start with a letter and contain only letters, digits, '-' or '_'"
    );
    err.status = 400;
    throw err;
  }
  let ladderArr;
  if (ladder != null) {
    if (!Array.isArray(ladder) || ladder.some((s) => !SCOPE_NAME_RE.test(String(s)))) {
      const err = new Error("ladder must be an array of valid scope names");
      err.status = 400;
      throw err;
    }
    ladderArr = ladder.map(String);
  }

  // PANT-2174: an instance started with --collection-prefix /
  // MNEMOSYNE_COLLECTION_PREFIX gets every new lane's collection namespaced
  // under it, so two instances sharing one Qdrant never collide. A name that
  // already carries the prefix is left alone.
  collection = prefixCollection(String(collection), process.env.MNEMOSYNE_COLLECTION_PREFIX || "");

  // Serialized: the read / duplicate-check / rename below is a
  // read-modify-write of one shared file, so two concurrent adds must not
  // interleave or the second rename silently drops the first lane.
  return withConfigLock(() => writeLane(name, collection, ladderArr));
}

/**
 * mn-02 (mnemosyne#101): makes sure a layer's scope is in config.toml at
 * start. Keeps an existing mapping (returns its collection); otherwise adds
 * `name -> collection` the same way POST /lanes does. Layer names follow the
 * layer file's rule (letters, digits, '-', '_'), which also allows a leading digit.
 */
export async function ensureLayerScope(name, collection) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(name))) {
    throw badRequest("invalid layer name: use only letters, digits, '-' and '_'");
  }
  if (!COLLECTION_NAME_RE.test(String(collection))) {
    throw badRequest("invalid collection name: must start with a letter and contain only letters, digits, '-' or '_'");
  }
  return withConfigLock(async () => {
    const configPath = defaultConfigPath();
    const text = await readFile(configPath, "utf8");
    if (tableKeys(text, "scopes").includes(String(name))) {
      _scopeMap = null;
      const m = await scopeMap();
      return { added: false, name: String(name), collection: m.scopes[String(name)] };
    }
    return writeLane(String(name), String(collection), undefined);
  });
}

async function writeLane(name, collection, ladderArr) {
  const configPath = defaultConfigPath();
  const original = await readFile(configPath, "utf8");

  // Duplicate check against the raw file itself (the source of truth for
  // this mutation) — not the in-process scopeMap() cache, which may be stale.
  const existingScopes = tableKeys(original, "scopes");
  if (existingScopes.includes(String(name))) {
    const err = new Error(`lane '${name}' already exists in config.toml — add-only, refusing to overwrite`);
    err.status = 409;
    throw err;
  }

  // Step 2: single-generation backup, overwriting any prior one.
  const backupPath = configPath + ".bak";
  await writeFile(backupPath, original, "utf8");

  // Step 3: surgical insertion.
  let mutated = insertIntoTable(original, "scopes", `${name} = ${tomlString(collection)}`);
  if (ladderArr && ladderArr.length) {
    const arr = `[${ladderArr.map((s) => tomlString(s)).join(", ")}]`;
    mutated = insertIntoTable(mutated, "ladder", `${name} = ${arr}`);
  }

  // Step 4: write to a temp file in the same directory (same filesystem, so
  // the final rename is atomic).
  const tmpPath = path.join(path.dirname(configPath), `.config.toml.tmp-${randomBytes(6).toString("hex")}`);
  await writeFile(tmpPath, mutated, "utf8");

  // Step 5: validate by pointing the real CLI at the temp file. `config`
  // already loads+dumps JSON with no Qdrant/network I/O.
  try {
    // Embedded instances have no swarm-memory CLI: parse the temp file with
    // the same TOML reader the embedded backend loads config.toml with.
    const parsed = isEmbeddedBackend()
      ? parseConfigToml(await readFile(tmpPath, "utf8"))
      : JSON.parse((await run(["--config", tmpPath, "config"], { timeout: 30_000 })).stdout);
    if (!parsed.scopes || parsed.scopes[name] !== String(collection)) {
      throw new Error("new scope did not round-trip through `swarm-memory config`");
    }
    if (ladderArr && ladderArr.length) {
      const got = parsed.ladder && parsed.ladder[name];
      const matches = Array.isArray(got) && got.length === ladderArr.length && got.every((v, i) => v === ladderArr[i]);
      if (!matches) throw new Error("new ladder entry did not round-trip through `swarm-memory config`");
    }
  } catch (e) {
    // ANY validation failure: clean up the temp file, leave the original
    // untouched (it was never written to), surface a clear error.
    await unlink(tmpPath).catch(() => {});
    const detail = e && e.stderr ? String(e.stderr).trim().split("\n").pop() : e && e.message ? e.message : String(e);
    const err = new Error(`add-lane validation failed — config.toml left untouched: ${detail}`);
    err.status = 422;
    throw err;
  }

  // Step 6: atomic rename over the original, only after validation passed.
  await rename(tmpPath, configPath);

  // The new lane won't be visible via the in-process cache until it's
  // invalidated (recall/remember/GET /config/etc. all read through it).
  _scopeMap = null;

  return { added: true, name: String(name), collection: String(collection), ladder: ladderArr || null };
}

// --- reindex: bulk, scope-wide directory scan -------------------------------
//
// Distinct from reindexPaths(collection, paths) above (POST /index, the
// operator-targeted action) — see SERVICE.md's "Two reindex paths". This is
// the bulk action: for initial index builds or recovering a stale index
// across a whole directory. Extensions to scan; the walk itself is
// index-guard.mjs's (first-cut-trust t1k): symlinks are never followed,
// dotfiles (.env, .env.*) and hidden directories are skipped, and every file
// must stay under `directory`.
export const REINDEX_EXTENSIONS = new Set([".ts", ".md", ".yaml", ".yml"]);

export function walkReindexable(directory, opts = {}) {
  return walkIndexable(directory, { extensions: REINDEX_EXTENSIONS, ...opts });
}

const NOTE_SCOPE_RE = /^<!-- remembered via Mnemosyne @ \S+ scope=(\S+)/;

async function noteScope(file) {
  try {
    const head = (await readFile(file, "utf8")).slice(0, 1024);
    const m = NOTE_SCOPE_RE.exec(head);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * mn-05: the files a rebuild of `scope` indexes. Notes remembered under
 * another scope are left out (an instance home keeps every scope's notes in
 * one folder), and this scope's own notes are added when the folder being
 * rebuilt doesn't hold them, so a rebuild never drops a remembered note.
 */
async function rebuildPlan(scope, files) {
  const planned = [];
  const seen = new Set();
  const add = async (file) => {
    const real = await realpath(file).catch(() => path.resolve(file));
    if (seen.has(real)) return;
    seen.add(real);
    planned.push(file);
  };
  for (const file of files) {
    const s = await noteScope(file);
    if (s !== null && s !== scope) continue;
    await add(file);
  }
  let names = [];
  try {
    names = await readdir(notesDirPath());
  } catch {
    names = [];
  }
  for (const name of names.sort()) {
    if (!name.endsWith(".md")) continue;
    const file = path.join(notesDirPath(), name);
    if ((await noteScope(file)) === scope) await add(file);
  }
  return planned;
}

// reindex(scope, {directory}) — scans `directory` (default cwd) for
// .ts/.md/.yaml(.yml) files and indexes each one into the scope's Qdrant
// collection, one file at a time (mirrors `remember`'s file-by-file
// contract) so a single bad file does not abort the whole run. Indexing is
// append-only and idempotent (swarm-memory upserts/dedupes by content), so a
// reindex is always safe to retry in full after a partial failure — no
// resume bookkeeping needed. Per-file failures are collected and returned,
// never silently dropped.
export async function reindex(scope, opts = {}) {
  const m = await scopeMap();
  const useScope = scope || m.default_scope;
  const collection = m.scopes[useScope];
  if (!collection) {
    const err = new Error(
      `unknown scope '${useScope}'. known: ${Object.keys(m.scopes).join(", ")}`
    );
    err.status = 400;
    throw err;
  }

  const directory = opts.directory || process.cwd();
  const files = [];
  for await (const file of walkReindexable(directory)) {
    files.push(file);
  }

  // mn-05 (mnemosyne#101): an instance home rebuilds instead of adding on top
  // (a note deleted from disk must not survive in the index), and only from
  // this scope's own notes.
  if (opts.rebuild && isEmbeddedBackend()) {
    const planned = await rebuildPlan(useScope, files);
    const expected = opts.expectedCount != null ? Number(opts.expectedCount) : planned.length;
    const res = await embedded.rebuildCollection(collection, planned, { expected });
    return {
      scope: useScope,
      collection,
      directory,
      files_scanned: files.length,
      files_indexed: res.files_indexed,
      embed_failures: res.embed_failures,
      errors: res.errors,
      rebuild: {
        swapped: res.swapped,
        expected: res.expected,
        indexed: res.indexed,
        ...(res.swapped
          ? { chunks: res.chunks }
          : { difference: res.difference, missing: res.missing, missing_count: res.missing_count }),
      },
    };
  }

  if (isEmbeddedBackend()) {
    const res = await embedded.indexFiles(collection, files, { prune: true });
    return {
      scope: useScope,
      collection,
      directory,
      files_scanned: files.length,
      files_indexed: res.files_indexed,
      embed_failures: res.embed_failures,
      errors: res.errors,
    };
  }

  const errors = [];
  let filesIndexed = 0;
  for (const file of files) {
    try {
      await run(["index", collection, file]);
      filesIndexed += 1;
    } catch (e) {
      const detail = `${e.stdout || ""}${e.stderr || ""}`.trim() || e.message;
      console.error(
        `[mnemosyne] ERROR reindex: swarm-memory index failed for scope=${useScope} file=${file}: ${detail}`
      );
      errors.push({ file, error: detail });
    }
  }

  return {
    scope: useScope,
    collection,
    directory,
    files_scanned: files.length,
    files_indexed: filesIndexed,
    errors,
  };
}

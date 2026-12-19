// mnemo-client.mjs — how the hooks talk to the memory god.
//
// Writes go through Pantheon's core-api when PANTHEON_API_URL is set (PANT-2097,
// see "remember through core-api" below); reads stay direct.
// Primary path: the Mnemosyne HTTP service (src/server.mjs, default :8477),
// which wraps the swarm-memory engine over the remote Qdrant SSOT.
// Fallback path: if the service is unreachable, shell out to the same
// `swarm-memory` CLI directly — same engine, same corpus. This keeps the
// agent loop resilient: a memory miss or a down service NEVER breaks a ticket.
//
// Zero third-party deps (Node built-ins only), matching the repo philosophy.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { clientAuthHeader } from "../../src/api-auth.mjs";
import { CLIENTS, SHARED_SCOPE, isClientScope } from "../../src/client-guard.mjs";
import {
  createCallerTokenSource,
  createPantheonClient,
  resolvePantheonApiUrl,
} from "../../src/pantheon-client.mjs";

const execFileP = promisify(execFile);

export const MNEMOSYNE_URL =
  process.env.MNEMOSYNE_URL || "http://127.0.0.1:8477";
const CLI = process.env.SWARM_MEMORY_BIN || "swarm-memory";
const HTTP_TIMEOUT_MS = Number(process.env.MNEMOSYNE_HTTP_TIMEOUT_MS || 20_000);
const CLI_TIMEOUT_MS = Number(process.env.MNEMOSYNE_CLI_TIMEOUT_MS || 90_000);
const NOTES_DIR =
  process.env.MNEMOSYNE_NOTES_DIR ||
  path.join(homedir(), ".local", "share", "mnemosyne", "notes");

const CHILD_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:${homedir()}/.local/bin:${process.env.PATH || ""}`,
};

// Every Mnemosyne route but /health(z) needs a Bearer token (PANT-1398):
// MNEMOSYNE_ADMIN_TOKEN when this process has it (writes need it,
// first-cut-trust t1k), else MNEMOSYNE_API_TOKEN / MNEMOSYNE_API_TOKEN_FILE.
// See src/api-auth.mjs.
function adminAuthHeader() {
  return clientAuthHeader();
}

async function httpJson(method, route, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(MNEMOSYNE_URL + route, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...adminAuthHeader() },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const json = await res.json();
    if (!res.ok) {
      const e = new Error(json.error || `HTTP ${res.status}`);
      e.status = res.status;
      throw e;
    }
    return json;
  } finally {
    clearTimeout(t);
  }
}

async function cli(args, { timeout = CLI_TIMEOUT_MS } = {}) {
  const { stdout, stderr } = await execFileP(CLI, args, {
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    env: CHILD_ENV,
  });
  return { stdout, stderr };
}

// --- recall ------------------------------------------------------------------
// Returns the engine's native --json recall shape (total_hits, scopes[].hits[]).
// `via` tells the caller which path served it (service|cli|none).
export async function recall(query, scope, opts = {}) {
  const payload = {
    query,
    scope,
    hits: opts.hits || 5,
    escalate: !!opts.escalate,
  };
  if (opts.minScore != null) payload.min_score = opts.minScore;
  if (opts.radius != null) payload.radius = opts.radius;

  // 1) service
  try {
    const r = await httpJson("POST", "/recall", payload);
    return { ...r, via: "service" };
  } catch (serviceErr) {
    // 2) direct CLI fallback (same engine)
    try {
      const args = ["recall", String(query), "--json", "--hits", String(payload.hits)];
      if (scope) args.push("--scope", String(scope));
      if (opts.escalate) args.push("--escalate");
      if (opts.minScore != null) args.push("--min-score", String(opts.minScore));
      if (opts.radius != null) args.push("--radius", String(opts.radius));
      const { stdout } = await cli(args);
      return { ...JSON.parse(stdout), via: "cli", service_error: String(serviceErr.message || serviceErr) };
    } catch (cliErr) {
      return {
        total_hits: 0,
        scopes: [],
        via: "none",
        service_error: String(serviceErr.message || serviceErr),
        cli_error: String(cliErr.message || cliErr),
      };
    }
  }
}

// --- grep (keyword) ----------------------------------------------------------
// Deterministic exact-string recall (ticket IDs, error codes, tokens) that
// semantic search does not encode well. Service /grep primary, CLI fallback.
// Normalized to the recall shape ({total_hits, scopes[]}). Never throws — an
// empty keyword result is normal, not an error.
export async function grep(query, scope, opts = {}) {
  const payload = { query, scope, hits: opts.hits || 5, escalate: !!opts.escalate };
  if (opts.radius != null) payload.radius = opts.radius;
  try {
    const r = await httpJson("POST", "/grep", payload);
    return { ...r, via: "service" };
  } catch {
    try {
      const args = ["grep", String(query), "--json", "--hits", String(payload.hits)];
      if (scope) args.push("--scope", String(scope));
      if (opts.escalate) args.push("--escalate");
      if (opts.radius != null) args.push("--radius", String(opts.radius));
      const { stdout } = await cli(args);
      const scopesArr = JSON.parse(stdout);
      const total = scopesArr.reduce((n, s) => n + (s.hits ? s.hits.length : 0), 0);
      return { query: String(query), total_hits: total, scopes: scopesArr, via: "cli" };
    } catch {
      return { total_hits: 0, scopes: [], via: "none" };
    }
  }
}

// --- remember through core-api (PANT-2097) ----------------------------------
// Pantheon's god-to-god rule (pantheon-v2 docs/ARCHITECTURE.md "God-to-god
// calls"): reads may go straight to Mnemosyne, writes go through core-api.
// When core-api is configured (PANTHEON_API_URL, which both Multica runtimes
// set), a note is posted there with the runtime-agent caller token, and
// core-api forwards it to POST /remember with Mnemosyne's admin token, so
// Mnemosyne's plain /remember stays closed (MNEMOSYNE_OPEN_REMEMBER=0):
//   - a client's scope (`firefly-events`, `firefly-events--flayr`) goes to
//     POST /api/memory/remember {client, repo?, text, tag}, which checks the
//     client;
//   - any other scope goes to POST /api/memory/agent-notes {text, scope, tag}.
// The caller token is fetched the sanctioned way (POST /api/secrets/inject
// into the runtime's own dir, read once, deleted; src/pantheon-client.mjs).
//
// Env:
//   PANTHEON_API_URL                 core-api; unset = the direct path below.
//   MNEMOSYNE_HOOK_CALLER_TOKEN_TAGS selector; default the runtime-agent token.
//   PANTHEON_SECRETS_SHARED_DIR      the runtime's own secrets dir (compose:
//                                    /pantheon-secrets/multica-runtime[-example]).

/** pantheon-v2 config/pantheon-callers.yaml `runtime-agent` token selector. */
export const RUNTIME_AGENT_TOKEN_TAGS = "provider=pantheon,kind=caller-token,caller=runtime-agent";

/** Where a note to `scope` goes on core-api: {path, body}. */
export function coreApiRememberRequest(text, scope, tag) {
  const s = String(scope || SHARED_SCOPE);
  if (isClientScope(s)) {
    for (const [id, client] of Object.entries(CLIENTS)) {
      if (s === client.scope) return { path: "/api/memory/remember", body: { client: id, text, tag } };
      if (s.startsWith(`${client.scope}--`)) {
        return { path: "/api/memory/remember", body: { client: id, repo: s.slice(client.scope.length + 2), text, tag } };
      }
    }
  }
  return { path: "/api/memory/agent-notes", body: { text, scope: s, tag } };
}

/** Posts the note through core-api. Throws on any failure (PantheonApiError, CallerTokenError). */
export async function rememberViaCoreApi(text, scope, opts = {}) {
  const env = opts.env || process.env;
  const baseUrl = resolvePantheonApiUrl(env);
  const fetchImpl = opts.fetchImpl;
  const tokenSource = createCallerTokenSource({
    baseUrl,
    env: {
      MNEMOSYNE_CALLER_TOKEN_TAGS: env.MNEMOSYNE_HOOK_CALLER_TOKEN_TAGS || RUNTIME_AGENT_TOKEN_TAGS,
      PANTHEON_SECRETS_SHARED_DIR: env.PANTHEON_SECRETS_SHARED_DIR || "/pantheon-secrets",
    },
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(opts.readFileImpl ? { readFileImpl: opts.readFileImpl } : {}),
    ...(opts.unlinkImpl ? { unlinkImpl: opts.unlinkImpl } : {}),
  });
  const client = createPantheonClient({ baseUrl, tokenSource, ...(fetchImpl ? { fetchImpl } : {}), timeoutMs: HTTP_TIMEOUT_MS });
  const { path: route, body } = coreApiRememberRequest(text, scope, opts.tag || "note");
  const r = (await client.post(route, body)) || {};
  const result = r.result && typeof r.result === "object" ? r.result : {};
  return { ...result, remembered: result.remembered ?? true, scope: r.scope || result.scope || body.scope, via: "core-api", route };
}

// --- remember ----------------------------------------------------------------
// Write-back. With core-api configured the note goes through it (above) and
// only there: a refusal or an outage is reported, never retried straight at
// Mnemosyne, whose /remember answers 401 to a runtime anyway. Without core-api
// the service path is preferred (POST /remember). CLI fallback writes a note
// file then indexes it (--no-prune, additive) — never wipes the corpus.
export async function remember(text, scope, opts = {}) {
  const tag = opts.tag || "note";
  if (resolvePantheonApiUrl(opts.env || process.env)) {
    try {
      return await rememberViaCoreApi(text, scope, { ...opts, tag });
    } catch (err) {
      return { remembered: false, via: "none", service_error: `core-api: ${String(err?.message || err)}` };
    }
  }
  // 1) service
  try {
    const r = await httpJson("POST", "/remember", { text, scope, tag });
    return { ...r, via: "service" };
  } catch (serviceErr) {
    // 2) direct CLI fallback
    try {
      const cfgRaw = (await cli(["config"])).stdout;
      const cfg = JSON.parse(cfgRaw);
      const useScope = scope || "personal";
      const collection = (cfg.scopes || {})[useScope];
      if (!collection) throw new Error(`unknown scope '${useScope}'`);
      await mkdir(NOTES_DIR, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const safeTag = String(tag).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
      const file = path.join(NOTES_DIR, `${stamp}-${safeTag}.md`);
      const header = `<!-- remembered via Mnemosyne hook @ ${new Date().toISOString()} scope=${useScope} -->\n`;
      await writeFile(file, header + String(text) + "\n", "utf8");
      const { stdout, stderr } = await cli(["index", collection, "--no-prune", file]);
      const out = (stdout + stderr).trim();
      const upserted = /upserted\s+(\d+)\s+chunks/i.exec(out);
      return {
        remembered: true,
        scope: useScope,
        collection,
        file,
        chunks_upserted: upserted ? Number(upserted[1]) : null,
        via: "cli",
        service_error: String(serviceErr.message || serviceErr),
      };
    } catch (cliErr) {
      return {
        remembered: false,
        via: "none",
        service_error: String(serviceErr.message || serviceErr),
        cli_error: String(cliErr.message || cliErr),
      };
    }
  }
}

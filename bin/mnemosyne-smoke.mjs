#!/usr/bin/env node
// bin/mnemosyne-smoke.mjs — the deploy smoke checks .pantheon/smoke.yaml runs
// (pantheon-v2 tb-04, PANT-1586 / PANT-1624).
//
// Pantheon's bin/pantheon-redeploy runs these inside the freshly deployed
// container (`docker compose exec -T mnemosyne node bin/mnemosyne-smoke.mjs
// <check>`) after liveness (/healthz) passes, on a new deploy only. A non-zero
// exit fails the check and rolls the deploy back.
//
//   node bin/mnemosyne-smoke.mjs health   # GET /health: engine self-test passes
//                                         # (Qdrant reachable) AND the embedder
//                                         # answers its ping
//   node bin/mnemosyne-smoke.mjs recall   # GET /search?mode=recall: a real
//                                         # semantic recall through the store,
//                                         # with no per-scope engine error and
//                                         # no degraded (keyword-only) hits
//
// Why the embedder matters: /healthz is always 200 and /health's `ok` only
// covers Qdrant. `swarm-memory check` still says PASS when the embedder is
// down, and /recall then answers 200 with zero hits (PANT-1852: "every
// /recall answered 'embedder unreachable' with zero hits while /health said
// PASS"). Both checks here catch that.
//
// Read-only: two GETs, no writes, no subprocesses. Output lands on the deploy
// ticket, so it prints only statuses, counts and short sanitized error text —
// never the /health detail (it names the Qdrant URL) and never a token.
//
// It talks to its own container over loopback with the same Authorization the
// in-repo clients use (clientAuthHeader: admin token, else API token, else
// none — loopback passes the gate when no token is configured).

import { pathToFileURL } from "node:url";
import { clientAuthHeader } from "../src/api-auth.mjs";

const BASE = (process.env.MNEMOSYNE_SMOKE_URL || `http://127.0.0.1:${process.env.PORT || 8477}`).replace(/\/+$/, "");
const REQUEST_TIMEOUT_MS = Number(process.env.MNEMOSYNE_SMOKE_TIMEOUT_MS || 45_000);
const RECALL_QUERY = process.env.MNEMOSYNE_SMOKE_QUERY || "mnemosyne memory recall";

// Strip anything URL- or token-shaped before it reaches the ticket.
export function sanitize(text, max = 300) {
  return String(text ?? "")
    .replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "<url>")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

async function getJson(path) {
  const res = await fetch(BASE + path, {
    headers: { accept: "application/json", ...clientAuthHeader() },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // leave body null; callers report the status
  }
  return { status: res.status, body };
}

// The embedder line `swarm-memory check` prints when its ping fails
// ("⚠ embedder not reachable (...)") or when building it threw ("⚠ embedder: ...").
const EMBEDDER_DOWN = /embedder not reachable|⚠\s*embedder:/i;

/** Pure verdict for a GET /health response. Returns [ok, message]. */
export function judgeHealth({ status, body }) {
  if (status !== 200 || !body || body.ok !== true) {
    const why = body ? sanitize(body.error || "engine self-test failed") : "non-JSON body";
    return [false, `GET /health -> HTTP ${status}, ok=${body?.ok}: ${why}`];
  }
  const detail = typeof body.detail === "string" ? body.detail : "";
  if (EMBEDDER_DOWN.test(detail)) {
    return [false, "GET /health -> engine ok but the embedder is not reachable (semantic recall would return nothing)"];
  }
  const missing = Array.isArray(body.missing_scopes) && body.missing_scopes.length
    ? ` (missing scope collections: ${body.missing_scopes.length})`
    : "";
  return [true, `GET /health -> HTTP 200, ok=true, status=${body.status ?? "?"}${missing}`];
}

/** Pure verdict for a GET /search?mode=recall response. Returns [ok, message]. */
export function judgeRecall({ status, body }) {
  if (status !== 200 || !body) {
    const why = body ? sanitize(body.error || body.code || "") : "non-JSON body";
    return [false, `recall -> HTTP ${status}${why ? `: ${why}` : ""}`];
  }
  const scopes = Array.isArray(body.scopes) ? body.scopes : null;
  if (!scopes) return [false, "recall -> HTTP 200 but no scopes[] in the response"];
  if (!Array.isArray(body.layers_attempted) || !body.layers_attempted.includes("vector")) {
    return [false, "recall -> HTTP 200 but the vector layer was not attempted"];
  }
  const errored = scopes.filter((s) => s && s.error);
  if (errored.length) {
    return [false, `recall -> scope ${sanitize(errored[0].scope, 60)} errored: ${sanitize(errored[0].error)}`];
  }
  const hits = scopes.flatMap((s) => (Array.isArray(s?.hits) ? s.hits : []));
  if (hits.some((h) => h?.provenance?.degraded)) {
    return [false, "recall -> vector layer unavailable (hits are keyword-only, marked degraded)"];
  }
  return [true, `recall -> HTTP 200, ${scopes.length} scope(s), ${body.total_hits ?? hits.length} hit(s), layers ${body.layers_attempted.join("+")}`];
}

const CHECKS = {
  health: async () => judgeHealth(await getJson("/health")),
  recall: async () =>
    judgeRecall(await getJson(`/search?mode=recall&hits=1&q=${encodeURIComponent(RECALL_QUERY)}`)),
};

async function main(argv) {
  const name = argv[0];
  const check = CHECKS[name];
  if (!check) {
    console.error(`usage: node bin/mnemosyne-smoke.mjs <${Object.keys(CHECKS).join("|")}>`);
    return 2;
  }
  try {
    const [ok, message] = await check();
    (ok ? console.log : console.error)(`${ok ? "PASS" : "FAIL"} ${name}: ${message}`);
    return ok ? 0 : 1;
  } catch (e) {
    console.error(`FAIL ${name}: ${BASE} unreachable: ${sanitize(e?.cause?.code || e?.message || e)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}

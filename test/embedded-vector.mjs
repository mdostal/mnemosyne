// embedded-vector.mjs — PANT-2175 (mnemosyne#45): the embedded local vector
// backend, end to end over HTTP with REAL `node src/server.mjs` processes and
// NO swarm-memory / Qdrant anywhere (SWARM_MEMORY_BIN points at a path that
// does not exist, so any shell-out would fail the test).
//
// Embeddings come from a fake local HTTP embedding server in this process
// that speaks the OpenAI (/v1/embeddings) and Ollama (/api/embed) formats and
// returns deterministic, synonym-aware vectors: "car" and "automobile" share
// a dimension, "dog"/"puppy"/"canine" another, and so on. That makes
// "semantic recall with no lexical overlap" a real, checkable property.
//
// Proves:
//   - backend selection: fresh standalone home or unconfigured shared install -> embedded; a
//     qdrant_url in config.toml, or an explicit MNEMOSYNE_VECTOR_BACKEND=qdrant
//     -> the unchanged swarm-memory path; a bad value fails startup loudly;
//   - embedded indexing via POST /remember into <home>/vectors;
//   - semantic recall (query shares no word with the note) via /recall,
//     GET /search and the MCP recall action, hybrid RRF when both match;
//   - persistence across a server restart, without re-embedding stored notes;
//   - clean fallback: no provider -> lexical BM25, flagged in `retrieval`;
//     a failing provider -> lexical answers flagged degraded (loud failure);
//   - scope / collection_prefix isolation between two homes.
//
// Usage: node test/embedded-vector.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVectorBackend, resolveEmbeddingConfig } from "../src/embedded/config.mjs";
import { createEmbedder, embeddingUnavailableReason } from "../src/embedded/embedding.mjs";
import { recallAction } from "../bin/mnemosyne-skill-helper.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

// --- fake embedding server ----------------------------------------------------
const GROUPS = [
  ["car", "cars", "automobile", "vehicle", "sedan", "tires", "tire"],
  ["dog", "dogs", "puppy", "canine", "hound", "pet"],
  ["database", "postgres", "sql", "storage", "migration"],
];
const BUCKETS = 16;
function fakeVector(text) {
  const v = new Array(GROUPS.length + BUCKETS).fill(0);
  for (const tok of String(text).toLowerCase().match(/[a-z0-9]+/g) || []) {
    const g = GROUPS.findIndex((words) => words.includes(tok));
    if (g >= 0) v[g] += 1;
    else {
      let h = 0;
      for (const ch of tok) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[GROUPS.length + (h % BUCKETS)] += 0.3;
    }
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
const embedLog = []; // every text the fake embedder was asked to embed
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const send = (status, obj) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    if (req.url.startsWith("/broken")) return send(500, { error: "embedder down" });
    const b = JSON.parse(body || "{}");
    if (req.method === "POST" && req.url === "/v1/embeddings") {
      if (req.headers.authorization !== "Bearer test-key") return send(401, { error: "bad key" });
      const input = Array.isArray(b.input) ? b.input : [b.input];
      embedLog.push(...input);
      // Out of order on purpose: the client must sort by `index`.
      return send(200, { data: input.map((t, index) => ({ index, embedding: fakeVector(t) })).reverse(), model: b.model });
    }
    if (req.method === "POST" && req.url === "/api/embed") {
      const input = Array.isArray(b.input) ? b.input : [b.input];
      embedLog.push(...input);
      return send(200, { embeddings: input.map(fakeVector) });
    }
    send(404, { error: "not found" });
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const FAKE_URL = `http://127.0.0.1:${fake.address().port}`;

// --- server processes ---------------------------------------------------------
const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-embedded-"));
const fakeUserHome = path.join(scratch, "user-home");
mkdirSync(fakeUserHome);
const children = [];
const NO_SWARM = path.join(scratch, "no-such-swarm-memory");

function childEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|QDRANT_|OPENAI_|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, HOME: fakeUserHome, SWARM_MEMORY_BIN: NO_SWARM, ...extra };
}
const OPENAI_ENV = {
  MNEMOSYNE_EMBEDDING_PROVIDER: "openai",
  MNEMOSYNE_EMBEDDING_MODEL: "fake-embed-1",
  MNEMOSYNE_EMBEDDING_BASE_URL: `${FAKE_URL}/v1`,
  MNEMOSYNE_EMBEDDING_API_KEY: "test-key",
};

function start(home, prefix, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "src", "server.mjs"), "--home", home, "--port", "0", "--collection-prefix", prefix],
    { env: childEnv(extraEnv), stdio: ["ignore", "pipe", "pipe"] }
  );
  child.log = "";
  child.stdout.on("data", (d) => (child.log += d));
  child.stderr.on("data", (d) => (child.log += d));
  child.exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  children.push(child);
  return child;
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function readInstance(home, pid) {
  try {
    const rec = JSON.parse(readFileSync(path.join(home, "instance.json"), "utf8"));
    return rec.pid === pid ? rec : null;
  } catch {
    return null;
  }
}

async function call(rec, method, route, body) {
  const res = await fetch(`${rec.url}${route}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const post = (rec, route, body) => call(rec, "POST", route, body);
const get = (rec, route) => call(rec, "GET", route);

const SOURCE = { status: "confirmed", source_ref: { branch: "main", commit_sha: "abcdef1" } };
const remember = (rec, text) => post(rec, "/remember", { text, scope: "personal", ...SOURCE });
const recall = (rec, query, extra = {}) => post(rec, "/recall", { query, ...extra });
const hitsOf = (r) => (r.body.scopes || []).flatMap((s) => s.hits || []);
const texts = (r) => hitsOf(r).map((h) => h.text);

async function stop(child) {
  child.kill("SIGTERM");
  return child.exited;
}

try {
  console.log("backend selection (unit)");
  {
    const home = path.join(scratch, "sel");
    mkdirSync(home);
    const cfg = path.join(home, "config.toml");
    const env = { MNEMOSYNE_HOME: home, SWARM_MEMORY_CONFIG: cfg };
    ok(resolveVectorBackend({ SWARM_MEMORY_CONFIG: cfg, MNEMOSYNE_VECTORS_DIR: path.join(home, "vectors") }).backend === "embedded", "no home or external config -> embedded");
    ok(resolveVectorBackend({ SWARM_MEMORY_BIN: NO_SWARM }).backend === "swarm", "explicit shared swarm binary -> swarm");
    writeFileSync(cfg, 'default_scope = "personal"\n[scopes]\npersonal = "x_personal"\n');
    ok(resolveVectorBackend(env).backend === "embedded", "fresh home without qdrant_url -> embedded");
    ok(resolveVectorBackend({ ...env, QDRANT_URL: "http://q:6333" }).backend === "swarm", "QDRANT_URL on a fresh home -> swarm");
    ok(resolveVectorBackend({ SWARM_MEMORY_CONFIG: cfg, MNEMOSYNE_VECTORS_DIR: path.join(home, "vectors"), QDRANT_URL: "http://q:6333" }).backend === "swarm", "no home with QDRANT_URL -> swarm");
    writeFileSync(cfg, 'qdrant_url = "http://q:6333"\n[scopes]\npersonal = "x_personal"\n');
    ok(resolveVectorBackend(env).backend === "swarm", "qdrant_url in the home's config.toml -> swarm");
    ok(resolveVectorBackend({ SWARM_MEMORY_CONFIG: cfg }).backend === "swarm", "no home with configured qdrant_url -> swarm");
    ok(resolveVectorBackend({ ...env, MNEMOSYNE_VECTOR_BACKEND: "embedded" }).backend === "embedded", "explicit embedded wins");
    ok(resolveVectorBackend({ MNEMOSYNE_VECTOR_BACKEND: "qdrant" }).backend === "swarm" &&
      resolveVectorBackend({ MNEMOSYNE_VECTOR_BACKEND: "swarm" }).backend === "swarm", "explicit qdrant/swarm -> swarm");
    let threw = null;
    try {
      resolveVectorBackend({ MNEMOSYNE_VECTOR_BACKEND: "lancedb" });
    } catch (e) {
      threw = e;
    }
    ok(threw && /not one of/.test(threw.message), "an unknown MNEMOSYNE_VECTOR_BACKEND throws");
    writeFileSync(cfg, '[scopes]\npersonal = "x_personal"\n');
    mkdirSync(path.join(home, "vectors"));
    ok(resolveVectorBackend({ ...env, QDRANT_URL: "http://q:6333" }).backend === "embedded",
      "an existing <home>/vectors stays embedded despite an inherited QDRANT_URL");
  }

  console.log("embedding providers (unit)");
  {
    ok(embeddingUnavailableReason(resolveEmbeddingConfig({}, null)) !== null, "no provider configured -> unavailable with a reason");
    ok(embeddingUnavailableReason(resolveEmbeddingConfig({ MNEMOSYNE_EMBEDDING_PROVIDER: "openai" }, null)) !== null,
      "openai on api.openai.com without a key -> unavailable");
    const tableCfg = resolveEmbeddingConfig({}, { embedding: { provider: "ollama", base_url: FAKE_URL, model: "m" } });
    ok(tableCfg.provider === "ollama" && tableCfg.baseUrl === FAKE_URL, "[embedding] table in config.toml is honoured");
    const ollama = createEmbedder(tableCfg);
    const [v1, v2] = await ollama.embed(["car", "automobile"]);
    ok(v1.length === GROUPS.length + BUCKETS && Math.abs(v1[0] - v2[0]) < 1e-9, "ollama /api/embed format works");
    const openai = createEmbedder(resolveEmbeddingConfig(OPENAI_ENV, null));
    const [a, b] = await openai.embed(["dog", "car"]);
    ok(a[1] > 0.9 && b[0] > 0.9, "openai /v1/embeddings format works and is re-sorted by index");
  }

  console.log("fresh standalone home, embedded + openai-compatible embedder, no swarm-memory");
  const homeA = path.join(scratch, "home-a");
  let a = start(homeA, "ea_", OPENAI_ENV);
  let recA = await waitFor(() => readInstance(homeA, a.pid), 20_000, "A's instance.json");
  ok(recA.vector_backend === "embedded", `instance.json records vector_backend=embedded (${recA.vector_backend})`);
  ok(existsSync(path.join(homeA, "vectors")), "<home>/vectors created");
  ok(/vector_backend=embedded/.test(a.log), "startup log names the vector backend");
  let h = await get(recA, "/health");
  ok(h.status === 200 && h.body.engine === "embedded" && h.body.embedding?.available === true && h.body.embedding.mode === "hybrid",
    `/health: engine embedded, hybrid via the embedder (${h.status} ${h.body.engine} ${h.body.embedding?.mode})`);
  const cfgA = await get(recA, "/config");
  ok(cfgA.body.vector_backend === "embedded" && cfgA.body.scopes.personal === "ea_personal", "/config: embedded, prefixed scope map");

  const notes = [
    "The automobile needs new tires before winter",
    "My puppy loves chasing tennis balls in the park",
    "Postgres storage migration finished for the billing service",
  ];
  for (const n of notes) {
    const r = await remember(recA, n);
    ok(r.status === 200 && r.body.collection === "ea_personal" && r.body.chunks_upserted === 1 && !r.body.embed_failures,
      `remember -> ea_personal, 1 chunk, embedded (${r.status} ${JSON.stringify(r.body.error || r.body.engine_output)})`);
  }
  ok(existsSync(path.join(homeA, "vectors", "index.sqlite")), "store persisted at <home>/vectors/index.sqlite");

  console.log("semantic recall (no lexical overlap)");
  const grepCar = await post(recA, "/grep", { query: "car" });
  ok(grepCar.status === 200 && grepCar.body.total_hits === 0, "keyword grep for 'car' finds nothing (no lexical overlap)");
  let r = await recall(recA, "car", { hits: 1 });
  ok(r.status === 200 && /automobile/.test(texts(r)[0] || ""), `recall 'car' -> the automobile note (${texts(r)[0]})`);
  ok(hitsOf(r)[0]?.match_type === "semantic" && r.body.retrieval?.mode === "hybrid" && r.body.retrieval.fusion === "rrf",
    "hit is semantic, retrieval hybrid/rrf");
  const p = hitsOf(r)[0]?.provenance || {};
  ok(p.layer === "vector" && p.backend === "embedded" && p.embed_model === "openai:fake-embed-1" && p.content_sha256 && p.indexed_at &&
    p.retrieved_at && hitsOf(r)[0].chunk_span && hitsOf(r)[0].ref,
    "provenance: layer, backend, embed_model, content hash, timestamps, chunk span, ref");
  const s = await get(recA, `/search?q=${encodeURIComponent("canine")}&hits=1`);
  ok(s.status === 200 && /puppy/.test(texts(s)[0] || ""), `GET /search 'canine' -> the puppy note (${texts(s)[0]})`);
  const mcp = await recallAction(recA.port, { query: "sql database", hits: 1 });
  const mcpTop = mcp.scopes.flatMap((x) => x.hits)[0];
  ok(/Postgres/.test(mcpTop?.text || ""), `MCP recall action 'sql database' -> the Postgres note (${mcpTop?.text})`);
  r = await recall(recA, "postgres migration", { hits: 3 });
  ok(hitsOf(r)[0]?.match_type === "hybrid" && /Postgres/.test(hitsOf(r)[0].text), "lexical + vector agree -> match_type hybrid, ranked first");
  r = await recall(recA, "car", { hits: 3, min_score: 0.99 });
  ok(r.status === 200 && hitsOf(r).every((x) => x.match_type !== "semantic" || x.provenance.similarity >= 0.99),
    "min_score filters vector candidates by cosine");
  r = await recall(recA, "car", { scope: "nope" });
  ok(r.status === 400, "unknown scope -> 400");

  console.log("persistence across restart");
  ok((await stop(a)).code === 0, "A exits cleanly");
  const embedsBefore = embedLog.length;
  a = start(homeA, "ea_", OPENAI_ENV);
  recA = await waitFor(() => readInstance(homeA, a.pid), 20_000, "A's instance.json after restart");
  r = await recall(recA, "vehicle", { hits: 1 });
  ok(/automobile/.test(texts(r)[0] || ""), "after restart: recall 'vehicle' -> the automobile note");
  ok(embedLog.length - embedsBefore === 1, `after restart only the query was embedded, stored notes were not (${embedLog.length - embedsBefore})`);
  h = await get(recA, "/health");
  const coll = (h.body.collections || []).find((c) => c.collection === "ea_personal");
  ok(coll && coll.chunks === 3 && coll.embedded === 3, `store still holds 3 embedded chunks (${JSON.stringify(coll)})`);

  console.log("clean fallback: no embedding provider -> lexical BM25");
  const homeB = path.join(scratch, "home-b");
  const b = start(homeB, "eb_");
  const recB = await waitFor(() => readInstance(homeB, b.pid), 20_000, "B's instance.json");
  h = await get(recB, "/health");
  ok(h.status === 200 && h.body.embedding?.available === false && h.body.embedding.mode === "lexical" && h.body.embedding.reason,
    "/health: embedding unavailable, mode lexical, with a reason");
  const rb = await remember(recB, "The automobile in home B needs an oil change");
  ok(rb.status === 200 && rb.body.collection === "eb_personal" && rb.body.chunks_upserted === 1, "remember works without an embedder");
  r = await recall(recB, "automobile oil");
  ok(r.status === 200 && /home B/.test(texts(r)[0] || "") && hitsOf(r)[0].match_type === "keyword", "recall falls back to BM25 keyword hits");
  ok(r.body.retrieval?.mode === "lexical" && r.body.retrieval.degraded === false && /no embedding provider/.test(r.body.retrieval.reason || ""),
    "retrieval says lexical, not degraded, and why");
  r = await recall(recB, "car");
  ok(r.status === 200 && r.body.total_hits === 0, "no semantic matches without an embedder (and no error)");

  console.log("isolation between homes / prefixes");
  r = await recall(recA, "oil change automobile", { hits: 10 });
  ok(!texts(r).some((t) => /home B/.test(t)), "A never sees B's note");
  r = await recall(recB, "puppy tennis", { hits: 10 });
  ok(r.body.total_hits === 0, "B never sees A's notes");
  h = await get(recB, "/health");
  ok((h.body.collections || []).every((c) => c.collection.startsWith("eb_")), "B's store only holds eb_ collections");

  console.log("loud degradation: embedder failing");
  const homeC = path.join(scratch, "home-c");
  const c = start(homeC, "ec_", { ...OPENAI_ENV, MNEMOSYNE_EMBEDDING_BASE_URL: `${FAKE_URL}/broken/v1` });
  const recC = await waitFor(() => readInstance(homeC, c.pid), 20_000, "C's instance.json");
  const rc = await remember(recC, "The automobile in home C is red");
  ok(rc.status === 200 && rc.body.chunks_upserted === 1 && rc.body.embed_failures === 1,
    "remember still stores the note when the embedder fails, and counts the failure");
  r = await recall(recC, "automobile red");
  ok(r.status === 200 && /home C/.test(texts(r)[0] || ""), "recall still answers from BM25");
  ok(r.body.retrieval?.degraded === true && hitsOf(r)[0]?.provenance?.degraded === true && /failed/.test(r.body.retrieval.reason),
    "response and hits are flagged degraded with the reason");
  ok(/embedded vector search degraded/.test(c.log), "the failure is logged");

  console.log("explicit qdrant on a fresh home keeps the swarm-memory path");
  const homeD = path.join(scratch, "home-d");
  const d = start(homeD, "ed_", { MNEMOSYNE_VECTOR_BACKEND: "qdrant" });
  const recD = await waitFor(() => readInstance(homeD, d.pid), 20_000, "D's instance.json");
  ok(recD.vector_backend === "swarm" && !existsSync(path.join(homeD, "vectors")), "D: vector_backend swarm, no <home>/vectors");
  h = await get(recD, "/health");
  ok(h.body.engine === "swarm-memory" && h.status === 503, "D's /health goes to swarm-memory (missing here -> 503, not embedded)");

  console.log("bad MNEMOSYNE_VECTOR_BACKEND fails startup");
  const e = start(path.join(scratch, "home-e"), "ee_", { MNEMOSYNE_VECTOR_BACKEND: "lancedb" });
  const exitE = await e.exited;
  ok(exitE.code === 2 && /MNEMOSYNE_VECTOR_BACKEND/.test(e.log), `exits 2 with a clear message (${exitE.code})`);

  for (const child of [a, b, c, d]) await stop(child);
} catch (err) {
  fails++;
  console.error(err);
  for (const child of children) if (child.log) console.error(`--- child ${child.pid} log ---\n${child.log}`);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  fake.close();
  rmSync(scratch, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} embedded-vector check(s) failed`);
  process.exit(1);
}
console.log("\nall embedded-vector checks passed");

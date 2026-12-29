// safe-rebuild.mjs — mn-05 (mnemosyne#101): reindex in an instance home is a
// safe rebuild, end to end with REAL `node src/server.mjs` processes on the
// embedded backend and a fake local embedding server.
//
// Proves the story's checks:
//   - no folder -> refused, nothing indexed (it used to index the cwd);
//   - a rebuild stopped half way -> the old copy still answers;
//   - a count that differs from the record -> no swap, and the difference is shown;
// and the trial problem: a note deleted from disk is not found after reindex.
//
// Usage: node test/safe-rebuild.mjs
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");
const ADMIN = "rebuild-test-admin-token";

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

// --- fake embedding server; `embedDelayMs` makes each call slow -------------
let embedDelayMs = 0;
let embedCalls = 0;
function fakeVector(text) {
  const v = new Array(16).fill(0);
  for (const tok of String(text).toLowerCase().match(/[a-z0-9]+/g) || []) {
    let h = 0;
    for (const ch of tok) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % 16] += 1;
  }
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    embedCalls++;
    const b = JSON.parse(body || "{}");
    const input = Array.isArray(b.input) ? b.input : [b.input];
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: fakeVector(t) })), model: b.model }));
    }, embedDelayMs);
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const EMBED_ENV = {
  MNEMOSYNE_EMBEDDING_PROVIDER: "openai",
  MNEMOSYNE_EMBEDDING_MODEL: "fake-embed-1",
  MNEMOSYNE_EMBEDDING_BASE_URL: `http://127.0.0.1:${fake.address().port}/v1`,
  MNEMOSYNE_EMBEDDING_API_KEY: "test-key",
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-rebuild-"));
const fakeUserHome = path.join(scratch, "user-home");
mkdirSync(fakeUserHome);
const children = [];

function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|QDRANT_|OPENAI_|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME: fakeUserHome,
    SWARM_MEMORY_BIN: path.join(scratch, "no-such-swarm-memory"),
    MNEMOSYNE_ADMIN_TOKEN: ADMIN,
    ...extra,
  };
}

function start(home, prefix, extra = {}) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "src", "server.mjs"), "--home", home, "--port", "0", "--collection-prefix", prefix],
    { env: childEnv(extra), stdio: ["ignore", "pipe", "pipe"] }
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
    const v = await fn();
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

async function call(rec, method, route, body, { token = ADMIN, headers = {} } = {}) {
  const res = await fetch(`${rec.url}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const post = (rec, route, body, opts) => call(rec, "POST", route, body, opts);
const get = (rec, route, opts) => call(rec, "GET", route, undefined, opts);
const SOURCE = { status: "confirmed", source_ref: { branch: "main", commit_sha: "abcdef1" } };
const LAYERS = {
  owner: "mathew",
  programs: ["gigradar"],
  layers: [{ name: "notes", level: "subject", writers: ["mathew", "gigradar"], link_kinds: ["note"] }],
};

/** Every source and text a recall for `query` returns in scope notes. */
async function recallAll(rec, query) {
  const r = await post(rec, "/recall", { query, scope: "notes", k: 20 });
  const hits = (r.body.scopes || []).flatMap((s) => s.hits || []);
  return { status: r.status, hits, text: hits.map((h) => h.text || "").join("\n") };
}

function storeRows(home, where = "1=1", params = []) {
  const file = path.join(home, "vectors", "index.sqlite");
  if (!existsSync(file)) return 0;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM chunks WHERE ${where}`).get(...params).n;
  } finally {
    db.close();
  }
}
const shadowRows = (home) => storeRows(home, "collection LIKE '~rebuild~%'");

async function runJob(rec, body) {
  const r = await post(rec, "/reindex", body);
  if (r.status !== 202) return { start: r };
  const job = await waitFor(
    async () => {
      const g = await get(rec, `/reindex/${r.body.job_id}`);
      return g.body.status !== "running" ? g.body : null;
    },
    60_000,
    `reindex job ${r.body.job_id}`
  );
  return { start: r, job };
}

const linkFile = (home, link) =>
  path.join(home, "notes", `link-${createHash("sha256").update(link).digest("hex").slice(0, 40)}.md`);

try {
  const home = path.join(scratch, "home");
  const docs = path.join(home, "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(path.join(home, "layers.json"), JSON.stringify(LAYERS, null, 2));
  writeFileSync(path.join(docs, "alpha.md"), "# Alpha\nThe alpha doc talks about walruses.\n");
  writeFileSync(path.join(docs, "beta.md"), "# Beta\nThe beta doc talks about pelicans.\n");
  let srv = start(home, "rb_", EMBED_ENV);
  let rec = await waitFor(() => readInstance(home, srv.pid), 20_000, "instance.json");

  let r = await post(rec, "/remember/batch", {
    writer: "mathew",
    ...SOURCE,
    entries: [
      { link: "mathew:note/keep", scope: "notes", text: "Keep this note about marmots." },
      { link: "mathew:note/gone", scope: "notes", text: "This note about ocelots will be deleted from disk." },
    ],
  });
  ok(r.status === 200 && r.body.saved === 2, `two notes remembered (${r.status} ${JSON.stringify(r.body.errors || [])})`);

  console.log("no folder -> refused, nothing indexed");
  {
    const before = storeRows(home);
    const res = await post(rec, "/reindex", { scope: "notes" });
    ok(res.status === 400 && res.body.code === "directory_required", `POST /reindex without a folder -> 400 directory_required (${res.status} ${res.body.code})`);
    ok(/inside its home/.test(res.body.error || ""), `the error says why (${res.body.error})`);
    const jobs = await get(rec, "/reindex");
    ok(jobs.body.jobs.length === 0, "no reindex job was started");
    ok(storeRows(home) === before, `nothing indexed (rows ${before} -> ${storeRows(home)})`);
    const outside = await post(rec, "/reindex", { scope: "notes", directory: scratch });
    ok(outside.status === 403 && /outside/.test(outside.body.error), `a folder outside the home -> 403 (${outside.status})`);
    const missing = await post(rec, "/reindex", { scope: "notes", directory: path.join(home, "nope") });
    ok(missing.status === 400, `a folder inside the home that doesn't exist -> 400 (${missing.status})`);
  }

  console.log("a deleted note is not found after reindex (trial problem)");
  {
    ok(/ocelots/.test((await recallAll(rec, "ocelots")).text), "before: the ocelot note is found");
    unlinkSync(linkFile(home, "mathew:note/gone"));
    const { start: s, job } = await runJob(rec, { scope: "notes", directory: docs });
    ok(s.status === 202, `POST /reindex {directory: docs} -> 202 (${s.status} ${s.body.error || ""})`);
    ok(job.status === "succeeded" && job.rebuild?.swapped === true, `rebuild swapped (${job.status} ${JSON.stringify(job.rebuild)} ${job.error || ""})`);
    ok(job.rebuild?.expected === 3 && job.rebuild?.indexed === 3, "count: 2 docs + the 1 note still on disk");
    ok(!/ocelots/.test((await recallAll(rec, "ocelots")).text), "after: the deleted note is gone");
    ok(/marmots/.test((await recallAll(rec, "marmots")).text), "the scope's remaining note is kept");
    ok(/walruses/.test((await recallAll(rec, "walruses")).text), "the docs are indexed");
    ok(shadowRows(home) === 0, "no rebuild copy left behind");
    const health = await get(rec, "/health");
    ok(!JSON.stringify(health.body).includes("~rebuild~"), "health never lists a rebuild copy");
  }

  console.log("a count that differs from the record -> no swap, the difference is shown");
  {
    writeFileSync(path.join(docs, "alpha.md"), "# Alpha\nThe alpha doc now talks about narwhals.\n");
    const { job } = await runJob(rec, { scope: "notes", directory: docs, expected_count: 5 });
    ok(job.status === "failed" && job.rebuild?.swapped === false, `job failed without a swap (${job.status} ${JSON.stringify(job.rebuild)})`);
    ok(job.rebuild?.expected === 5 && job.rebuild?.indexed === 3 && job.rebuild?.difference === -2, "the job shows expected 5, indexed 3, difference -2");
    ok(/record says 5/.test(job.error || ""), `the error names the record (${job.error})`);
    ok(/walruses/.test((await recallAll(rec, "walruses")).text), "the old copy still answers (walruses)");
    ok(!/narwhals/.test((await recallAll(rec, "narwhals")).text), "the new text was not swapped in (no narwhals)");
    ok(shadowRows(home) === 0, "the refused copy was dropped");
    const bad = await post(rec, "/reindex", { scope: "notes", directory: docs, expected_count: "lots" });
    ok(bad.status === 400, `expected_count must be a whole number (${bad.status})`);
  }

  console.log("a rebuild stopped half way -> the old copy still answers");
  {
    for (let i = 0; i < 4; i++) writeFileSync(path.join(docs, `new-${i}.md`), `# New ${i}\nA new doc about flamingos number ${i}.\n`);
    embedDelayMs = 4000;
    const calls = embedCalls;
    const res = await post(rec, "/reindex", { scope: "notes", directory: docs });
    ok(res.status === 202, `slow rebuild started (${res.status})`);
    await waitFor(() => shadowRows(home) > 0 && embedCalls > calls, 30_000, "the rebuild copy to fill");
    srv.kill("SIGKILL");
    await srv.exited;
    embedDelayMs = 0;
    const left = shadowRows(home);
    ok(left > 0, `the run was killed half way (${left} rows in the rebuild copy)`);
    srv = start(home, "rb_", EMBED_ENV);
    rec = await waitFor(() => readInstance(home, srv.pid), 20_000, "instance.json after restart");
    ok(/walruses/.test((await recallAll(rec, "walruses")).text), "after restart the old copy answers (walruses)");
    ok(!/flamingos|narwhals/.test((await recallAll(rec, "flamingos narwhals")).text), "nothing from the stopped run is searched");
    const health = await get(rec, "/health");
    ok(!JSON.stringify(health.body).includes("~rebuild~"), "the leftover copy is not listed");
    const { job } = await runJob(rec, { scope: "notes", directory: docs });
    ok(job.status === "succeeded" && job.rebuild?.swapped === true && job.rebuild.indexed === 7, `the next rebuild finishes (${JSON.stringify(job.rebuild)})`);
    ok(/flamingos/.test((await recallAll(rec, "flamingos")).text) && /narwhals/.test((await recallAll(rec, "narwhals")).text), "and its text answers now");
    ok(shadowRows(home) === 0, "the leftover copy was cleared");
  }
  await (srv.kill("SIGTERM"), srv.exited);
} catch (err) {
  fails++;
  console.error(err);
  for (const child of children) if (child.log) console.error(`--- child ${child.pid} log ---\n${child.log.slice(-6000)}`);
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  fake.close();
  rmSync(scratch, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} safe-rebuild check(s) failed`);
  process.exit(1);
}
console.log("\nall safe-rebuild checks passed");

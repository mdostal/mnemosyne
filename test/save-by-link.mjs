// save-by-link.mjs — mn-01 (mnemosyne#101): a note keyed by its link, end to
// end over HTTP with REAL `node src/server.mjs` processes on the embedded
// backend (no swarm-memory, no Qdrant: SWARM_MEMORY_BIN points nowhere).
//
// Proves the story's checks:
//   - the same link saved twice with new text -> recall gives one hit, the new
//     text (also when the second save moves it to another scope);
//   - a forgotten link -> nothing comes back by meaning, by word, or after a
//     reindex of the notes folder;
//   - 1000 entries in one call -> accepted once; a bad entry is named (index +
//     link) without losing the rest; sending the batch again replaces, never
//     duplicates;
//   - no link -> today's behaviour (a new file per write, no `link` in hits);
//   - the Qdrant path refuses a link with a clear message.
//
// Usage: node test/save-by-link.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

// --- fake embedding server (Ollama format), synonym-aware ----------------------
const GROUPS = [
  ["car", "cars", "automobile", "vehicle", "sedan"],
  ["dog", "dogs", "puppy", "canine", "hound"],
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
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    const b = JSON.parse(body || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    const input = Array.isArray(b.input) ? b.input : [b.input];
    res.end(JSON.stringify({ embeddings: input.map(fakeVector) }));
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const EMBED_ENV = {
  MNEMOSYNE_EMBEDDING_PROVIDER: "ollama",
  MNEMOSYNE_EMBEDDING_MODEL: "fake-embed",
  MNEMOSYNE_EMBEDDING_BASE_URL: `http://127.0.0.1:${fake.address().port}`,
};

// --- server processes -----------------------------------------------------------
const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-link-"));
const fakeUserHome = path.join(scratch, "user-home");
mkdirSync(fakeUserHome);
const children = [];

function childEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|QDRANT_|OPENAI_|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, HOME: fakeUserHome, SWARM_MEMORY_BIN: path.join(scratch, "no-such-swarm-memory"), ...extra };
}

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
const save = (rec, link, text, scope = "personal") => post(rec, "/remember", { text, scope, link, ...SOURCE });
const hitsOf = (r) => (r.body.scopes || []).flatMap((s) => s.hits || []);
const bodyOf = (t) => String(t).replace(/^<!--[\s\S]*?-->\s*/, "").trim();

try {
  const home = path.join(scratch, "home");
  mkdirSync(home);
  writeFileSync(
    path.join(home, "config.toml"),
    'default_scope = "personal"\n[scopes]\npersonal = "sl_personal"\nwork = "sl_work"\n'
  );
  const a = start(home, "sl_", { ...EMBED_ENV, MNEMOSYNE_REINDEX_ROOTS: home });
  const rec = await waitFor(() => readInstance(home, a.pid), 20_000, "instance.json");
  ok(rec.vector_backend === "embedded", `embedded backend (${rec.vector_backend})`);
  const notesDir = path.join(home, "notes");

  console.log("same link saved twice -> one hit, the new text");
  {
    const link = "gigradar:job/41";
    let r = await save(rec, link, "Quokka role at Northwind: old salary band");
    ok(r.status === 200 && r.body.link === link && r.body.replaced === false, `first save keyed by link (${r.status})`);
    const firstFile = r.body.file;
    r = await save(rec, link, "Quokka role at Northwind: revised salary band and remote");
    ok(r.status === 200 && r.body.replaced === true && r.body.file === firstFile, "second save replaces the same note file");
    r = await post(rec, "/recall", { query: "quokka northwind salary", hits: 10 });
    const hits = hitsOf(r);
    ok(hits.length === 1, `recall gives one hit (${hits.length})`);
    ok(hits[0] && /revised salary band/.test(hits[0].text) && !/old salary band/.test(hits[0].text), "and it is the new text");
    ok(hits[0]?.link === link, `the hit names its link (${hits[0]?.link})`);
    r = await post(rec, "/grep", { query: "Quokka", hits: 10 });
    ok(hitsOf(r).length === 1, `grep also finds one note (${hitsOf(r).length})`);

    // Saved again under another scope: the old scope's copy goes.
    r = await save(rec, link, "Quokka role at Northwind: moved to work scope", "work");
    ok(r.status === 200 && r.body.scope === "work", "re-save into another scope");
    r = await post(rec, "/recall", { query: "quokka northwind", scope: "personal", hits: 10 });
    ok(hitsOf(r).length === 0, `nothing left in the old scope (${hitsOf(r).length})`);
    r = await post(rec, "/recall", { query: "quokka northwind", scope: "work", hits: 10 });
    ok(hitsOf(r).length === 1 && /moved to work scope/.test(hitsOf(r)[0].text), "one hit, new text, in the new scope");
  }

  console.log("forgotten link -> gone by meaning, by word, and after reindex");
  {
    const link = "sosia:fact/car-1";
    let r = await save(rec, link, "Mathilda drives a red sedan to the lake");
    ok(r.status === 200, "saved");
    r = await post(rec, "/recall", { query: "automobile", hits: 10 });
    ok(hitsOf(r).some((h) => h.link === link), "found by meaning before the delete (query shares no word)");
    r = await post(rec, "/forget", { link });
    ok(r.status === 200 && r.body.forgotten === true && r.body.file_removed === true && r.body.chunks_deleted > 0,
      `forget removes the file and its chunks (${JSON.stringify(r.body)})`);
    r = await post(rec, "/recall", { query: "automobile", hits: 10 });
    ok(!hitsOf(r).some((h) => /Mathilda/.test(h.text)), "nothing by meaning");
    r = await post(rec, "/recall", { query: "Mathilda sedan lake", hits: 10 });
    ok(!hitsOf(r).some((h) => /Mathilda/.test(h.text)), "nothing by word (recall)");
    r = await post(rec, "/grep", { query: "Mathilda", hits: 10 });
    ok(hitsOf(r).length === 0, "nothing by word (grep)");
    r = await post(rec, "/reindex", { scope: "personal", directory: notesDir });
    ok(r.status === 202, `reindex of the notes folder started (${r.status})`);
    const job = await waitFor(async () => {
      const j = await get(rec, `/reindex/${r.body.job_id}`);
      return j.body.status !== "running" ? j.body : null;
    }, 30_000, "reindex job");
    ok(job.status === "succeeded", `reindex succeeded (${job.status})`);
    r = await post(rec, "/recall", { query: "Mathilda sedan automobile", hits: 10 });
    ok(!hitsOf(r).some((h) => /Mathilda/.test(h.text)), "nothing after the reindex either");
    r = await post(rec, "/forget", { link });
    ok(r.status === 200 && r.body.forgotten === false, "forgetting it again is a no-op, not an error");
  }

  console.log("1000 entries in one call");
  {
    const entries = [];
    for (let i = 0; i < 1000; i++) entries.push({ link: `gigradar:company/c${i}`, text: `Company number c${i} builds widgets${i}` });
    entries.splice(500, 0, { link: "gigradar:company/broken", text: "" });
    entries.splice(700, 0, { link: "has a space", text: "bad link" });
    let r = await post(rec, "/remember/batch", { entries, scope: "personal", ...SOURCE });
    ok(r.status === 200 && r.body.saved === 1000, `1000 saved in one call (${r.status}, saved=${r.body.saved})`);
    ok(r.body.failed === 2, `two bad entries (${r.body.failed})`);
    const e1 = r.body.errors?.find((e) => e.index === 500);
    const e2 = r.body.errors?.find((e) => e.index === 700);
    ok(e1 && e1.link === "gigradar:company/broken" && /text/.test(e1.error), `the empty one is named (${JSON.stringify(e1)})`);
    ok(e2 && e2.link === "has a space" && /space/.test(e2.error), `the bad link is named (${JSON.stringify(e2)})`);
    r = await post(rec, "/grep", { query: "widgets999", hits: 10 });
    ok(hitsOf(r).length === 1 && hitsOf(r)[0].link === "gigradar:company/c999", "the last entry is recallable by its link");
    const linkFiles = () => readdirSync(notesDir).filter((f) => f.startsWith("link-") && f.endsWith(".md")).length;
    const before = linkFiles();
    r = await post(rec, "/remember/batch", { entries, scope: "personal", ...SOURCE });
    ok(r.status === 200 && r.body.saved === 1000 && r.body.replaced === 1000, `sending it again replaces all 1000 (${r.body.replaced})`);
    ok(linkFiles() === before, `no extra note files (${before} -> ${linkFiles()})`);
    r = await post(rec, "/grep", { query: "widgets999", hits: 10 });
    ok(hitsOf(r).length === 1, "still one hit for an entry after the second batch");
    r = await post(rec, "/remember/batch", { entries: [{ link: "x:y/z" }], ...SOURCE });
    ok(r.status === 422 && r.body.saved === 0 && r.body.errors.length === 1, "a batch with only bad entries answers 422");
    r = await post(rec, "/remember/batch", { entries: [], ...SOURCE });
    ok(r.status === 400, "an empty batch is a 400");
  }

  console.log("no link -> unchanged behaviour");
  {
    const text = "Plain unkeyed note about pelicans";
    const r1 = await post(rec, "/remember", { text, scope: "personal", ...SOURCE });
    const r2 = await post(rec, "/remember", { text, scope: "personal", ...SOURCE });
    ok(r1.status === 200 && r2.status === 200 && !("link" in r1.body), "remember without a link works and returns no link");
    ok(r1.body.file !== r2.body.file && !path.basename(r1.body.file).startsWith("link-"), "each write is its own timestamped file, as before");
    const r = await post(rec, "/recall", { query: "pelicans", hits: 10 });
    const hits = hitsOf(r).filter((h) => /pelicans/.test(h.text));
    ok(hits.length === 2 && hits.every((h) => !("link" in h)), `both notes come back, without a link field (${hits.length})`);
    ok(hits.every((h) => bodyOf(h.text) === text), "text as written");
  }

  console.log("bad links are refused");
  {
    let r = await save(rec, "", "x");
    ok(r.status === 400 && /link/.test(r.body.error), "empty link -> 400");
    r = await save(rec, "a".repeat(600), "x");
    ok(r.status === 400 && /longer/.test(r.body.error), "overlong link -> 400");
    r = await post(rec, "/forget", {});
    ok(r.status === 400, "forget without a link -> 400");
  }

  await (a.kill("SIGTERM"), a.exited);

  console.log("Qdrant path refuses a link");
  {
    const homeQ = path.join(scratch, "home-q");
    const q = start(homeQ, "sq_", { MNEMOSYNE_VECTOR_BACKEND: "qdrant" });
    const recQ = await waitFor(() => readInstance(homeQ, q.pid), 20_000, "Q's instance.json");
    ok(recQ.vector_backend === "swarm", "Q runs the swarm/Qdrant path");
    let r = await save(recQ, "gigradar:job/1", "anything");
    ok(r.status === 501 && /embedded backend/.test(r.body.error), `remember with a link -> 501 with a clear message (${r.status})`);
    r = await post(recQ, "/forget", { link: "gigradar:job/1" });
    ok(r.status === 501, "forget -> 501");
    r = await post(recQ, "/remember/batch", { entries: [{ link: "a:b/c", text: "t" }], ...SOURCE });
    ok(r.status === 501, "batch -> 501");
    ok(!existsSync(path.join(homeQ, "notes")) || readdirSync(path.join(homeQ, "notes")).length === 0, "and no note file was written");
    await (q.kill("SIGTERM"), q.exited);
  }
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
  console.log(`\n${fails} save-by-link check(s) failed`);
  process.exit(1);
}
console.log("\nall save-by-link checks passed");

// lookup-plan.mjs — mn-03 (mnemosyne#101): one lookup call over the layer
// file's layers, end to end with REAL `node src/server.mjs` processes on the
// embedded backend. Home A has no embedder (words only); home B uses a fake
// local embedding server, so meaning search runs too.
//
// Proves the story's checks:
//   - an exact name -> the subject layer is not searched;
//   - an unrelated word -> nothing found, also when one word matches by chance
//     below the minimum (min_score covers word hits, in /recall too);
//   - every hit has layer, link, indexed date and writer (owner/program/outsider);
//   - embedder off -> word hits still return, and the answer says meaning
//     search was off.
//
// Usage: node test/lookup-plan.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN = "lookup-test-admin-token";

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

// --- fake embedding server (same idea as test/embedded-vector.mjs) ---------
const GROUPS = [
  ["kubernetes", "k8s", "containers", "orchestration", "cluster"],
  ["python", "django", "flask", "pandas"],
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
    const input = Array.isArray(b.input) ? b.input : [b.input];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: fakeVector(t) })), model: b.model }));
  });
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const EMBED_ENV = {
  MNEMOSYNE_EMBEDDING_PROVIDER: "openai",
  MNEMOSYNE_EMBEDDING_MODEL: "fake-embed-1",
  MNEMOSYNE_EMBEDDING_BASE_URL: `http://127.0.0.1:${fake.address().port}/v1`,
  MNEMOSYNE_EMBEDDING_API_KEY: "test-key",
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-lookup-"));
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
  programs: ["gigradar", "suada"],
  layers: [
    { name: "quick", level: "quick", writers: ["gigradar"], link_kinds: ["job", "skill"] },
    { name: "jobs-skills", level: "subject", writers: ["gigradar", "mathew", "webcrawler"], link_kinds: ["job", "skill"] },
    { name: "links", level: "links", writers: ["gigradar"], link_kinds: ["company", "person"] },
    { name: "record", level: "record", store: "program" },
  ],
};

// The same notes in both homes.
async function seed(rec) {
  const save = (entries, writer) => post(rec, "/remember/batch", { entries, writer, ...SOURCE });
  let r = await save(
    [
      { link: "gigradar:skill/kubernetes", scope: "quick", text: "# Kubernetes\nskill" },
      { link: "gigradar:skill/python", scope: "quick", text: "# Python\nskill" },
    ],
    "gigradar"
  );
  ok(r.status === 200 && r.body.saved === 2, `quick layer seeded by gigradar (${r.status} ${JSON.stringify(r.body.errors || [])})`);
  r = await save(
    [{ link: "gigradar:job/42", scope: "jobs-skills", text: "Platform engineer job: runs Kubernetes clusters and containers for a fintech" }],
    "gigradar"
  );
  ok(r.status === 200 && r.body.saved === 1, "subject layer: a job note by gigradar (program)");
  r = await save(
    [{ link: "gigradar:job/7", scope: "jobs-skills", text: "Data analyst job: Python, pandas and dashboards for a retailer" }],
    "mathew"
  );
  ok(r.status === 200 && r.body.saved === 1, "subject layer: a job note by mathew (owner)");
  r = await save(
    [{ link: "web:page/3", scope: "jobs-skills", text: "Forum post about orchestration of cluster workloads, found on the web" }],
    "webcrawler"
  );
  ok(r.status === 200 && r.body.saved === 1, "subject layer: a note by webcrawler (outsider)");
}

try {
  console.log("home A: no embedder");
  const homeA = path.join(scratch, "home-a");
  mkdirSync(homeA);
  writeFileSync(path.join(homeA, "layers.json"), JSON.stringify(LAYERS, null, 2));
  const a = start(homeA, "la_");
  const recA = await waitFor(() => readInstance(homeA, a.pid), 20_000, "instance.json (A)");
  await seed(recA);

  console.log("an exact name -> the subject layer is not searched");
  {
    const r = await post(recA, "/lookup", { query: "Kubernetes" });
    ok(r.status === 200, `POST /lookup -> 200 (${r.status} ${r.body.error || ""})`);
    const plan = Object.fromEntries((r.body.plan || []).map((p) => [p.layer, p]));
    ok(r.body.stopped_at === "quick", `stopped at quick (${r.body.stopped_at})`);
    ok(plan.quick?.searched === true && plan.quick.exact === true, "quick was searched and had the exact match");
    ok(plan["jobs-skills"]?.searched === false && /exact match in quick/.test(plan["jobs-skills"].reason), `subject layer not searched (${plan["jobs-skills"]?.reason})`);
    ok(plan.links?.searched === false, "links layer not searched either");
    ok(r.body.hits.length >= 1 && r.body.hits.every((h) => h.layer === "quick"), "every hit is from the quick layer");
    ok(r.body.hits[0].link === "gigradar:skill/kubernetes" && r.body.hits[0].exact === true, "the exact match comes first");
    const byLink = await post(recA, "/lookup", { query: "gigradar:skill/python" });
    ok(byLink.body.stopped_at === "quick" && byLink.body.hits[0]?.link === "gigradar:skill/python", "a full link is an exact match too");
  }

  console.log("no exact match -> the lookup goes on to the subject layer, in the file's order");
  {
    const r = await post(recA, "/lookup", { query: "kubernetes clusters" });
    const plan = r.body.plan || [];
    ok(plan.map((p) => p.layer).join(",") === "quick,jobs-skills,links,record", "the plan follows the file's order");
    ok(r.body.stopped_at === null, "no exact match -> not stopped");
    ok(plan[1].searched === true, "subject layer searched");
    ok(r.body.hits.some((h) => h.layer === "jobs-skills" && h.link === "gigradar:job/42"), "the job note is found in the subject layer");
    ok(plan[3].searched === false && /opened by link/.test(plan[3].reason), "the record layer is never searched");
  }

  console.log("every hit has layer, link, indexed date and writer");
  {
    const r = await post(recA, "/lookup", { query: "job", min_score: 0 });
    const hits = r.body.hits || [];
    ok(hits.length >= 2, `hits found (${hits.length})`);
    ok(hits.every((h) => h.layer && h.level && h.link && !Number.isNaN(Date.parse(h.indexed_at)) && h.writer && h.writer.kind),
      "each hit carries layer, level, link, indexed_at and writer");
    const kind = (link) => hits.find((h) => h.link === link)?.writer;
    ok(kind("gigradar:job/42")?.kind === "program" && kind("gigradar:job/42").name === "gigradar", "gigradar -> program");
    ok(kind("gigradar:job/7")?.kind === "owner" && kind("gigradar:job/7").name === "mathew", "mathew -> owner");
    const web = (await post(recA, "/lookup", { query: "forum orchestration" })).body.hits.find((h) => h.link === "web:page/3");
    ok(web?.writer?.kind === "outsider" && web.writer.name === "webcrawler", `webcrawler -> outsider (${JSON.stringify(web?.writer)})`);
    ok(hits.every((h) => typeof h.source === "string" && h.source), "source is set on every hit");
    const rc = await post(recA, "/recall", { query: "pandas dashboards", scope: "jobs-skills" });
    const rh = rc.body.scopes?.[0]?.hits?.[0];
    ok(rh && rh.source === "gigradar:job/7" && rh.writer === "mathew", `/recall hits carry source and writer too (${rh?.source}, ${rh?.writer})`);
  }

  console.log("an unrelated word -> nothing found, also below the minimum");
  {
    let r = await post(recA, "/lookup", { query: "zebra" });
    ok(r.status === 200 && r.body.total_hits === 0, `'zebra' -> 0 hits (${r.body.total_hits})`);
    r = await post(recA, "/lookup", { query: "zebra saxophone volcano kubernetes" });
    ok(r.body.total_hits === 0 && r.body.min_score === 0.5, `one word of four by chance, default min_score 0.5 -> 0 hits (${r.body.total_hits})`);
    r = await post(recA, "/lookup", { query: "zebra saxophone volcano kubernetes", min_score: 0.2 });
    ok(r.body.total_hits > 0, `the same query with min_score 0.2 -> hits (${r.body.total_hits}): the minimum did the filtering`);
    r = await post(recA, "/recall", { query: "zebra saxophone volcano kubernetes", scope: "jobs-skills", min_score: 0.5 });
    ok(r.status === 200 && r.body.total_hits === 0, `/recall min_score covers word hits too (${r.body.total_hits})`);
    r = await post(recA, "/recall", { query: "zebra saxophone volcano kubernetes", scope: "jobs-skills" });
    ok(r.body.total_hits > 0, "/recall without min_score is unchanged (word hit returned)");
    r = await post(recA, "/lookup", { query: "x", min_score: 2 });
    ok(r.status === 400, "min_score outside 0..1 -> 400");
  }

  console.log("embedder off -> word hits return, and the answer says meaning search was off");
  {
    const r = await post(recA, "/lookup", { query: "kubernetes clusters" });
    ok(r.body.meaning?.on === false && /no embedding provider/.test(r.body.meaning.reason || ""), `meaning: ${JSON.stringify(r.body.meaning)}`);
    const sub = r.body.plan.find((p) => p.layer === "jobs-skills");
    ok(sub.mode === "words", "the subject layer ran on words");
    ok(r.body.hits.some((h) => h.match_type === "words"), "word hits returned");
  }

  console.log("links layer: ids only, with the admin token");
  {
    const spaces = await get(recA, "/spaces");
    const space = (spaces.body.spaces || []).find((s) => s.name === "links");
    ok(space, "the links space exists");
    const l = await post(recA, `/spaces/${space.id}/links`, { from: "company:acme", to: "person:jane", kind: "employs", level: "work", since: "2026-12-01", writer: "gigradar" });
    ok(l.status === 201, `a link is stored (${l.status} ${JSON.stringify(l.body)})`);
    let r = await post(recA, "/lookup", { query: "company:acme" });
    const linkHit = r.body.hits.find((h) => h.layer === "links");
    ok(linkHit && linkHit.link === "person:jane" && linkHit.relation === "employs" && linkHit.indexed_at === "2026-12-01" && linkHit.writer.kind === "program",
      `links hit: from, relation, to (${JSON.stringify(linkHit)})`);
    ok(r.body.stopped_at === "links", "an exact node stops at the links layer");
    r = await post(recA, "/lookup", { query: "company:acme" }, { token: "" });
    const lp = r.body.plan?.find((p) => p.layer === "links");
    ok(r.status === 200 && lp?.searched === false && /admin token/.test(lp.reason), `no admin token -> links not searched (${r.status} ${lp?.reason})`);
  }
  await (a.kill("SIGTERM"), a.exited);

  console.log("home B: with an embedder");
  const homeB = path.join(scratch, "home-b");
  mkdirSync(homeB);
  writeFileSync(path.join(homeB, "layers.json"), JSON.stringify(LAYERS, null, 2));
  const b = start(homeB, "lb_", EMBED_ENV);
  const recB = await waitFor(() => readInstance(homeB, b.pid), 20_000, "instance.json (B)");
  await seed(recB);
  {
    let r = await post(recB, "/lookup", { query: "k8s orchestration" });
    ok(r.body.meaning?.on === true && r.body.meaning.embedder === "openai:fake-embed-1", `meaning on (${JSON.stringify(r.body.meaning)})`);
    ok(r.body.plan.find((p) => p.layer === "jobs-skills").mode === "meaning+words", "subject layer ran meaning plus words");
    ok(r.body.hits.some((h) => h.layer === "jobs-skills" && h.link === "gigradar:job/42" && /meaning/.test(h.match_type)),
      "a meaning hit: 'k8s orchestration' finds the Kubernetes job");
    r = await post(recB, "/lookup", { query: "Kubernetes" });
    ok(r.body.stopped_at === "quick" && r.body.plan[1].searched === false, "exact name still stops before the subject layer");
    r = await post(recB, "/lookup", { query: "zebra" });
    ok(r.body.total_hits === 0, `'zebra' with meaning on -> 0 hits (${r.body.hits.map((h) => `${h.link}:${h.similarity}`).join(" ")})`);
  }
  await (b.kill("SIGTERM"), b.exited);

  console.log("no layer file -> lookup says so");
  {
    const homeC = path.join(scratch, "home-c");
    const c = start(homeC, "lc_");
    const recC = await waitFor(() => readInstance(homeC, c.pid), 20_000, "instance.json (C)");
    const r = await post(recC, "/lookup", { query: "anything" });
    ok(r.status === 409 && /layer file/.test(r.body.error), `409 without a layer file (${r.status})`);
    await (c.kill("SIGTERM"), c.exited);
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
  console.log(`\n${fails} lookup-plan check(s) failed`);
  process.exit(1);
}
console.log("\nall lookup-plan checks passed");

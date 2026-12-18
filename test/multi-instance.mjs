// multi-instance.mjs — PANT-2174 (mnemosyne#75, resolves #61) integration
// test: two REAL `node src/server.mjs` processes, each with its own --home
// and --port 0, sharing one (fake) vector store, must not see each other.
//
// Proves, end to end over HTTP:
//   - both bind OS-assigned ports and write an accurate <home>/instance.json;
//   - a note remembered in A is recalled in A and invisible to B, and the
//     reverse; notes land under each instance's own <home>/notes;
//   - the shared store holds both, but under each instance's prefixed
//     collection (a_personal / b_personal) — isolation comes from the home;
//   - a second server on a home that is already served refuses to start;
//   - SIGTERM removes instance.json;
//   - nothing is written under $HOME (pointed at an empty scratch dir).
//
// swarm-memory is test/fixtures/fake-qdrant-swarm-memory (no Qdrant needed).
//
// Usage: node test/multi-instance.mjs
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE = path.join(ROOT, "test", "fixtures", "fake-qdrant-swarm-memory");

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-multi-"));
const fakeUserHome = path.join(scratch, "user-home");
const store = path.join(scratch, "shared-qdrant.json");

// A clean env: no inherited Mnemosyne / swarm-memory / token settings, $HOME
// pointed at an empty dir so any write outside the instance home is visible.
function childEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME: fakeUserHome,
    SWARM_MEMORY_BIN: FAKE,
    // These two instances share one (fake) Qdrant on purpose; a fresh home
    // would otherwise default to the embedded store (PANT-2175, covered by
    // test/embedded-vector.mjs).
    MNEMOSYNE_VECTOR_BACKEND: "qdrant",
    MNEMO_TEST_NODE: process.execPath,
    FAKE_QDRANT_STORE: store,
  };
}

const children = [];
function start(home, prefix) {
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "src", "server.mjs"), "--home", home, "--port", "0", "--collection-prefix", prefix],
    { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] }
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

async function post(rec, route, body) {
  const res = await fetch(`${rec.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

const notesWith = (home, needle) =>
  existsSync(path.join(home, "notes"))
    ? readdirSync(path.join(home, "notes"), { recursive: true })
        .map((f) => path.join(home, "notes", String(f)))
        .filter((f) => f.endsWith(".md") && readFileSync(f, "utf8").includes(needle))
    : [];

const homeA = path.join(scratch, "home-a");
const homeB = path.join(scratch, "home-b");
try {
  console.log("two instances, distinct homes, --port 0");
  const a = start(homeA, "a_");
  const b = start(homeB, "b_");
  const recA = await waitFor(() => readInstance(homeA, a.pid), 20_000, "A's instance.json");
  const recB = await waitFor(() => readInstance(homeB, b.pid), 20_000, "B's instance.json");

  for (const [name, rec, home, prefix] of [["A", recA, homeA, "a_"], ["B", recB, homeB, "b_"]]) {
    ok(Number.isInteger(rec.port) && rec.port > 0 && rec.port !== 3000, `${name}: port 0 resolved to a real port (${rec.port})`);
    ok(rec.host === "127.0.0.1" && rec.home === home && rec.collection_prefix === prefix,
      `${name}: instance.json host/home/prefix are accurate`);
    ok(rec.auth_required === false && !Number.isNaN(Date.parse(rec.started_at)) && rec.url === `http://127.0.0.1:${rec.port}`,
      `${name}: auth_required/started_at/url are accurate`);
    const root = await fetch(`${rec.url}/`);
    ok(root.status === 200, `${name}: answers on its advertised port`);
    ok(/personal = "\w+"/.test(readFileSync(path.join(home, "config.toml"), "utf8")) &&
      readFileSync(path.join(home, "config.toml"), "utf8").includes(`personal = "${prefix}personal"`),
      `${name}: <home>/config.toml seeded with ${prefix}personal`);
  }
  ok(recA.port !== recB.port, "the two instances got different ports");

  console.log("writes in A are invisible to B, and the reverse");
  // PR checkouts have detached HEAD. Give both notes the same explicit
  // provenance so only instance isolation can keep them apart on recall.
  const note = { scope: "personal", status: "confirmed", source_ref: { branch: "main" } };
  const remA = await post(recA, "/remember", { ...note, text: "PANT2174 alpha marker AAA-7f3" });
  ok(remA.status === 200 && remA.body.collection === "a_personal", `A remembers into a_personal (${remA.status} ${remA.body.collection})`);
  const remB = await post(recB, "/remember", { ...note, text: "PANT2174 bravo marker BBB-9c1" });
  ok(remB.status === 200 && remB.body.collection === "b_personal", `B remembers into b_personal (${remB.status} ${remB.body.collection})`);

  const hits = async (rec, query) => {
    const r = await post(rec, "/recall", { query });
    return r.status === 200 ? (r.body.scopes || []).flatMap((s) => s.hits || []).filter((h) => String(h.text).includes(query)) : null;
  };
  ok((await hits(recA, "AAA-7f3"))?.length > 0, "A recalls its own note");
  ok((await hits(recB, "AAA-7f3"))?.length === 0, "B does not see A's note");
  ok((await hits(recB, "BBB-9c1"))?.length > 0, "B recalls its own note");
  ok((await hits(recA, "BBB-9c1"))?.length === 0, "A does not see B's note");

  ok(notesWith(homeA, "AAA-7f3").length === 1 && notesWith(homeB, "AAA-7f3").length === 0, "A's note file is under home-a/notes only");
  ok(notesWith(homeB, "BBB-9c1").length === 1 && notesWith(homeA, "BBB-9c1").length === 0, "B's note file is under home-b/notes only");
  const shared = JSON.parse(readFileSync(store, "utf8"));
  ok(shared.some((e) => e.collection === "a_personal") && shared.some((e) => e.collection === "b_personal") &&
    shared.every((e) => ["a_personal", "b_personal"].includes(e.collection)),
    "the shared store holds both, each under its own prefixed collection");

  console.log("one server per home");
  const dup = start(homeA, "a_");
  const dupExit = await Promise.race([dup.exited, new Promise((r) => setTimeout(() => r(null), 15_000))]);
  ok(dupExit && dupExit.code !== 0 && /already served/.test(dup.log), `a second server on home-a refuses to start (${dupExit && dupExit.code})`);
  ok(readInstance(homeA, a.pid), "and A's instance.json is left alone");

  console.log("SIGTERM cleans up");
  a.kill("SIGTERM");
  b.kill("SIGTERM");
  const [exitA, exitB] = await Promise.all([a.exited, b.exited]);
  ok(exitA.code === 0 && exitB.code === 0, `both exit cleanly (${exitA.code}, ${exitB.code})`);
  ok(!existsSync(path.join(homeA, "instance.json")) && !existsSync(path.join(homeB, "instance.json")), "instance.json removed from both homes");

  console.log("no writes outside the homes");
  const leaked = existsSync(fakeUserHome) ? readdirSync(fakeUserHome, { recursive: true }) : [];
  ok(leaked.length === 0, `nothing written under $HOME (${leaked.join(", ") || "empty"})`);
} catch (e) {
  ok(false, `unexpected error: ${e.message}`);
  for (const c of children) if (c.log) console.log(`--- child ${c.pid} log ---\n${c.log}`);
} finally {
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
}

console.log(fails ? `\n${fails} FAILED` : "\nall multi-instance checks passed");
process.exit(fails ? 1 : 0);

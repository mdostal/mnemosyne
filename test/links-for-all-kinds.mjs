// links-for-all-kinds.mjs — mn-04 (mnemosyne#101): the spaces links store
// takes the link kinds the layer file names, end to end with a REAL
// `node src/server.mjs` on the embedded backend.
//
// Proves the story's checks:
//   - a skill->project link: asking for the project returns the skill;
//   - a kind the file doesn't name -> refused;
//   - a forgotten end -> no link to it remains (DELETE {node}, POST /forget {link});
//   - a Cardea space (not named by the file) -> behaviour unchanged.
//
// Usage: node test/links-for-all-kinds.mjs
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ADMIN = "links-test-admin-token";

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-links-"));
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
  layers: [
    { name: "quick", level: "quick", writers: ["gigradar"], link_kinds: ["skill"] },
    { name: "skill-links", level: "links", space: "gigradar-links", writers: ["gigradar"], link_kinds: ["skill", "project"] },
  ],
};

try {
  const home = path.join(scratch, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "layers.json"), JSON.stringify(LAYERS, null, 2));
  const child = start(home, "lk_");
  const rec = await waitFor(() => readInstance(home, child.pid), 20_000, "instance.json");
  const spaces = (await get(rec, "/spaces")).body.spaces || [];
  const layerSpace = spaces.find((s) => s.name === "gigradar-links");
  ok(layerSpace, "the links layer's space was created at start");
  const L = `/spaces/${layerSpace.id}/links`;
  const link = (body) => post(rec, L, { kind: "used_in", level: "work", since: "2026-12-20", writer: "gigradar", ...body });
  const linksOf = async (node) => (await get(rec, `${L}?node=${encodeURIComponent(node)}`)).body.links;

  console.log("a skill->project link: asking for the project returns the skill");
  {
    let r = await link({ from: "gigradar:skill/rust", to: "gigradar:project/9" });
    ok(r.status === 201 && r.body.writer === "gigradar", `skill->project stored (${r.status} ${JSON.stringify(r.body)})`);
    r = await link({ from: "skill:go", to: "project:10" });
    ok(r.status === 201, `kind:id ends are accepted too (${r.status})`);
    const found = await linksOf("gigradar:project/9");
    ok(found?.length === 1 && found[0].from === "gigradar:skill/rust" && found[0].writer === "gigradar",
      `asking for the project returns the skill (${JSON.stringify(found)})`);
    r = await link({ from: "gigradar:skill/rust", to: "gigradar:project/9" });
    ok(r.status === 409, "the same link twice -> 409");
    const lk = await post(rec, "/lookup", { query: "gigradar:project/9" });
    const hit = lk.body.hits?.find((h) => h.layer === "skill-links");
    ok(hit && hit.link === "gigradar:skill/rust" && hit.writer?.kind === "program",
      `lookup finds the link with its writer (${JSON.stringify(hit)})`);
  }

  console.log("a kind the file doesn't name -> refused");
  {
    let r = await link({ from: "gigradar:job/1", to: "gigradar:project/9" });
    ok(r.status === 400 && /"job" is not named by layer skill-links/.test(r.body.error) && /skill, project/.test(r.body.error),
      `job is refused with the rule (${r.status} ${r.body.error})`);
    r = await link({ from: "company:acme", to: "person:jane" });
    ok(r.status === 400, `Cardea's own kinds are refused in this layer too (${r.status})`);
    r = await link({ from: "rust", to: "gigradar:project/9" });
    ok(r.status === 400 && /program:kind\/id or kind:id/.test(r.body.error), `a malformed end is refused (${r.body.error})`);
    r = await get(rec, `${L}?node=${encodeURIComponent("gigradar:job/1")}`);
    ok(r.status === 400, "asking for a kind the file doesn't name -> 400");
    r = await link({ from: "gigradar:skill/c", to: "gigradar:project/9", writer: "webcrawler" });
    ok(r.status === 403 && r.body.code === "writer_not_allowed", `a writer the layer doesn't name -> 403 (${r.status})`);
    r = await link({ from: "gigradar:skill/c", to: "gigradar:project/9", writer: undefined });
    ok(r.status === 403 && r.body.code === "writer_required", `no writer -> 403 (${r.status})`);
    ok((await linksOf("gigradar:project/9")).length === 1, "nothing refused was stored");
  }

  console.log("a forgotten end -> no link to it remains");
  {
    await link({ from: "gigradar:skill/python", to: "gigradar:project/9" });
    let r = await call(rec, "DELETE", L, { node: "gigradar:project/9", writer: "gigradar" });
    ok(r.status === 200 && r.body.removed === 2, `DELETE {node} removes both links (${JSON.stringify(r.body)})`);
    ok((await linksOf("gigradar:project/9")).length === 0, "no link to the project remains");
    ok((await linksOf("gigradar:skill/rust")).length === 0, "nor from the skill's side");

    r = await post(rec, "/remember", { link: "gigradar:skill/kotlin", scope: "quick", text: "# Kotlin", writer: "gigradar", ...SOURCE });
    ok(r.status === 200, `a linked note saved (${r.status})`);
    await link({ from: "gigradar:skill/kotlin", to: "gigradar:project/11" });
    await link({ from: "gigradar:skill/kotlin", to: "gigradar:project/12" });
    r = await post(rec, "/forget", { link: "gigradar:skill/kotlin", writer: "gigradar" });
    ok(r.status === 200 && r.body.forgotten === true && r.body.links_removed === 2,
      `POST /forget {link} drops the note and its links (${JSON.stringify(r.body)})`);
    ok((await linksOf("gigradar:project/11")).length === 0 && (await linksOf("gigradar:project/12")).length === 0,
      "no link to the forgotten note remains");
    ok((await linksOf("skill:go")).length === 1, "unrelated links stay");
  }

  console.log("a Cardea space -> behaviour unchanged");
  {
    const cardea = await post(rec, "/spaces", { name: "cardea-acme" });
    ok(cardea.status === 201, "a space the file does not name");
    const C = `/spaces/${cardea.body.id}/links`;
    let r = await post(rec, C, { from: "company:acme", to: "person:jane", kind: "employs", level: "work", since: "2026-12-01" });
    ok(r.status === 201 && !("writer" in r.body), `company-person still works, no writer needed (${r.status})`);
    r = await post(rec, C, { from: "skill:go", to: "project:10", kind: "used_in", level: "work", since: "2026-12-01" });
    ok(r.status === 400 && r.body.error === "invalid person request", `skill-project still refused there (${r.status} ${r.body.error})`);
    r = await post(rec, C, { from: "company:acme", to: "file:x", kind: "owns", level: "work", since: "2026-12-01" });
    ok(r.status === 201, "company-file still allowed");
    r = await post(rec, C, { from: "company:acme", to: "company:beta", kind: "owns", level: "work", since: "2026-12-01" });
    ok(r.status === 400, "company-company still refused");
    const got = (await get(rec, `${C}?node=person:jane`)).body.links;
    ok(got?.length === 1 && Object.keys(got[0]).join(",") === "from,to,kind,since,level", `same answer shape (${JSON.stringify(got)})`);
    r = await call(rec, "DELETE", C, { node: "person:jane" });
    ok(r.status === 400, "forget-an-end is only for layer spaces (Cardea forgets a person by DELETE /people/:person)");
    r = await call(rec, "DELETE", C, { from: "company:acme", to: "person:jane", kind: "employs", level: "work" });
    ok(r.status === 200 && r.body.removed === 1, "a Cardea link is still removed by its edge");
  }
  await (child.kill("SIGTERM"), child.exited);
} catch (err) {
  fails++;
  console.error(err);
  for (const child of children) if (child.log) console.error(`--- child ${child.pid} log ---\n${child.log}`);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} links-for-all-kinds check(s) failed`);
  process.exit(1);
}
console.log("\nall links-for-all-kinds checks passed");

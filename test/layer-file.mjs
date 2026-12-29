// layer-file.mjs — mn-02 (mnemosyne#101): one layer file per instance, end to
// end with REAL `node src/server.mjs` processes on the embedded backend (no
// swarm-memory, no Qdrant, no embedder: word search only).
//
// Proves the story's checks:
//   - a fresh home with the file -> every layer exists and /health lists it;
//   - a name with a colon -> start stops and says which name and what is allowed;
//   - a write by a caller the file doesn't name -> refused (remember, batch, forget);
//   - no file -> nothing changes (no `layers` in /health, writes need no writer).
//
// Usage: node test/layer-file.mjs
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateLayerFile } from "../src/layer-file.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-layers-"));
const fakeUserHome = path.join(scratch, "user-home");
mkdirSync(fakeUserHome);
const children = [];

function childEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|QDRANT_|OPENAI_|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return { ...env, HOME: fakeUserHome, SWARM_MEMORY_BIN: path.join(scratch, "no-such-swarm-memory") };
}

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

async function call(rec, method, route, body, headers = {}) {
  const res = await fetch(`${rec.url}${route}`, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const post = (rec, route, body, headers) => call(rec, "POST", route, body, headers);
const get = (rec, route) => call(rec, "GET", route);
const SOURCE = { status: "confirmed", source_ref: { branch: "main", commit_sha: "abcdef1" } };
const hitsOf = (r) => (r.body.scopes || []).flatMap((s) => s.hits || []);

const LAYERS = {
  owner: "mathew",
  programs: ["gigradar", "suada"],
  layers: [
    { name: "quick", level: "quick", writers: ["gigradar"], link_kinds: ["job", "skill"] },
    { name: "jobs-skills", level: "subject", writers: ["gigradar", "suada"], link_kinds: ["job", "skill"] },
    { name: "links", level: "links", writers: ["gigradar"], link_kinds: ["skill", "project"] },
    { name: "record", level: "record", store: "program" },
  ],
};

try {
  console.log("validation: names, levels, stores");
  {
    const v = validateLayerFile(LAYERS, "layers.json");
    ok(v.layers.map((l) => l.store).join(",") === "notes,notes,spaces,program", "stores default from the level");
    ok(v.layers[2].space === "links", "a links layer's space defaults to its name");
    const bad = (patch, re, what) => {
      try {
        validateLayerFile(patch, "layers.json");
        ok(false, `${what}: accepted`);
      } catch (e) {
        ok(re.test(e.message), `${what}: ${e.message}`);
      }
    };
    bad({ layers: [{ name: "gigradar:jobs", level: "quick", writers: ["g"] }] }, /"gigradar:jobs".*letters, digits, '-' and '_'/, "colon in a layer name");
    bad({ layers: [{ name: "q", level: "quick", writers: ["gigradar:x"] }] }, /"gigradar:x"/, "colon in a writer");
    bad({ layers: [{ name: "q", level: "quick", writers: [] }] }, /at least one writer/, "no writers");
    bad({ layers: [{ name: "q", level: "deep", writers: ["g"] }] }, /level "deep"/, "unknown level");
    bad({ layers: [{ name: "q", level: "quick", store: "spaces", writers: ["g"] }] }, /store "spaces"/, "store that cannot hold the level");
    bad({ layers: [{ name: "q", level: "quick", writers: ["g"] }, { name: "q", level: "subject", writers: ["g"] }] }, /used twice/, "a name used twice");
    bad({ layers: [{ name: "q", level: "quick", writers: ["g"], owner: "x" }] }, /unknown field "owner"/, "a misspelt field");
    const example = JSON.parse(readFileSync(path.join(ROOT, "docs", "examples", "gigradar.layers.json"), "utf8"));
    ok(validateLayerFile(example).layers.length === 4, "docs/examples/gigradar.layers.json is a valid layer file");
  }

  console.log("fresh home with the file -> every layer exists and /health lists it");
  const home = path.join(scratch, "home");
  mkdirSync(home);
  writeFileSync(path.join(home, "layers.json"), JSON.stringify(LAYERS, null, 2));
  const a = start(home, "lf_");
  const rec = await waitFor(() => readInstance(home, a.pid), 20_000, "instance.json");
  {
    const config = readFileSync(path.join(home, "config.toml"), "utf8");
    ok(/^quick = "lf_quick"$/m.test(config) && /^jobs-skills = "lf_jobs-skills"$/m.test(config), "config.toml maps the notes layers to prefixed collections");
    const registry = JSON.parse(readFileSync(path.join(home, "spaces", "registry.json"), "utf8"));
    ok(registry.spaces.some((s) => s.name === "links"), "the links layer has its space");
    const h = await get(rec, "/health");
    const layers = h.body.layers || [];
    ok(Array.isArray(h.body.layers) && layers.length === 4, `/health lists 4 layers (${layers.length})`);
    ok(layers.map((l) => l.name).join(",") === "quick,jobs-skills,links,record", "in the file's order");
    ok(layers.every((l) => l.exists === true), `every layer exists (${layers.map((l) => `${l.name}=${l.exists}`).join(" ")})`);
    const q = layers.find((l) => l.name === "quick");
    ok(q && q.level === "quick" && q.collection === "lf_quick" && q.writers.join() === "gigradar" && q.link_kinds.join() === "job,skill", "each layer shows level, store, writers and link kinds");
    ok(layers.find((l) => l.name === "links")?.space_id?.startsWith("sp_"), "the links layer shows its space id");
  }

  console.log("a write by a caller the file doesn't name -> refused");
  {
    let r = await post(rec, "/remember", { text: "Kestrel role, Go and Rust", scope: "jobs-skills", ...SOURCE });
    ok(r.status === 403 && r.body.code === "writer_required", `no writer -> 403 writer_required (${r.status})`);
    r = await post(rec, "/remember", { text: "Kestrel role, Go and Rust", scope: "jobs-skills", writer: "outsider", ...SOURCE });
    ok(r.status === 403 && r.body.code === "writer_not_allowed" && /outsider/.test(r.body.error), `unnamed writer -> 403 naming it (${r.status})`);
    r = await post(rec, "/remember", { text: "Kestrel role, Go and Rust", scope: "quick", writer: "suada", ...SOURCE });
    ok(r.status === 403, `a writer named for another layer only -> 403 (${r.status})`);
    r = await post(rec, "/grep", { query: "Kestrel", scope: "jobs-skills", hits: 5 });
    ok(hitsOf(r).length === 0, "nothing refused was stored");

    r = await post(rec, "/remember", { text: "Kestrel role, Go and Rust", scope: "jobs-skills", link: "gigradar:job/7", writer: "suada", ...SOURCE });
    ok(r.status === 200, `a named writer (body) may write (${r.status} ${r.body.error || ""})`);
    r = await post(rec, "/remember", { text: "Kestrel quick card", scope: "quick", link: "gigradar:job/7q", ...SOURCE }, { "x-mnemosyne-writer": "gigradar" });
    ok(r.status === 200, `a named writer (header) may write (${r.status} ${r.body.error || ""})`);
    r = await post(rec, "/grep", { query: "Kestrel", scope: "jobs-skills", hits: 5 });
    ok(hitsOf(r).length === 1, "and the note is there");

    r = await post(rec, "/remember/batch", { entries: [{ link: "gigradar:job/8", text: "Osprey role", scope: "jobs-skills" }], writer: "outsider", ...SOURCE });
    ok(r.status === 403 && r.body.layer === "jobs-skills", `batch by an unnamed writer -> 403 (${r.status})`);
    r = await post(rec, "/remember/batch", { entries: [{ link: "gigradar:job/8", text: "Osprey role" }], scope: "jobs-skills", writer: "gigradar", ...SOURCE });
    ok(r.status === 200 && r.body.saved === 1, `batch by a named writer -> saved (${r.status})`);

    r = await post(rec, "/forget", { link: "gigradar:job/7", writer: "outsider" });
    ok(r.status === 403, `forget by an unnamed writer -> 403 (${r.status})`);
    r = await post(rec, "/grep", { query: "Kestrel", scope: "jobs-skills", hits: 5 });
    ok(hitsOf(r).length === 1, "the note is still there");
    r = await post(rec, "/forget", { link: "gigradar:job/7", writer: "suada" });
    ok(r.status === 200 && r.body.forgotten === true, `forget by a named writer (${r.status})`);

    r = await post(rec, "/remember", { text: "A personal note, no layer", scope: "personal", ...SOURCE });
    ok(r.status === 200, `a scope that is not a layer keeps today's rules (${r.status})`);
  }
  await (a.kill("SIGTERM"), a.exited);

  console.log("restart keeps the layers (no duplicates)");
  {
    const b = start(home, "lf_");
    const recB = await waitFor(() => readInstance(home, b.pid), 20_000, "instance.json after restart");
    const config = readFileSync(path.join(home, "config.toml"), "utf8");
    ok((config.match(/^quick = /gm) || []).length === 1, "config.toml still has one quick scope");
    const registry = JSON.parse(readFileSync(path.join(home, "spaces", "registry.json"), "utf8"));
    ok(registry.spaces.filter((s) => s.name === "links").length === 1, "and one links space");
    const r = await post(recB, "/grep", { query: "Osprey", scope: "jobs-skills", hits: 5 });
    ok(hitsOf(r).length === 1, "earlier notes are still found");
    await (b.kill("SIGTERM"), b.exited);
  }

  console.log("a name with a colon -> start stops and says which name and what is allowed");
  {
    const homeBad = path.join(scratch, "home-bad");
    mkdirSync(homeBad);
    writeFileSync(
      path.join(homeBad, "layers.json"),
      JSON.stringify({ layers: [{ name: "gigradar:jobs-skills", level: "subject", writers: ["gigradar"] }] })
    );
    const c = start(homeBad, "lb_");
    const exit = await Promise.race([c.exited, new Promise((r) => setTimeout(() => r({ code: "timeout" }), 20_000))]);
    ok(exit.code === 2, `server exits 2 (${exit.code})`);
    ok(/"gigradar:jobs-skills"/.test(c.log) && /letters, digits, '-' and '_'/.test(c.log), `the message names it and the rule: ${c.log.trim().split("\n").pop()}`);
    ok(readInstance(homeBad, c.pid) === null, "it never listened");
  }

  console.log("no file -> nothing changes");
  {
    const homeNone = path.join(scratch, "home-none");
    const d = start(homeNone, "ln_");
    const recD = await waitFor(() => readInstance(homeNone, d.pid), 20_000, "instance.json (no file)");
    const h = await get(recD, "/health");
    ok(h.status === 200 && !("layers" in h.body), "/health has no layers field");
    const r = await post(recD, "/remember", { text: "Plain note", ...SOURCE });
    ok(r.status === 200, `a write needs no writer (${r.status})`);
    await (d.kill("SIGTERM"), d.exited);
  }
} catch (err) {
  fails++;
  console.error(err);
  for (const child of children) if (child.log) console.error(`--- child ${child.pid} log ---\n${child.log}`);
} finally {
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} layer-file check(s) failed`);
  process.exit(1);
}
console.log("\nall layer-file checks passed");

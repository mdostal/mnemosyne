// remember-via-core-api.mjs — PANT-2097: the runtime post-remember hook writes
// through Pantheon's core-api, so Mnemosyne's write gate can stay closed
// (MNEMOSYNE_OPEN_REMEMBER=0).
//
// Starts a real Mnemosyne HTTP server with an admin token and openRemember
// false (engine stubbed, no Qdrant), and a fake core-api that does what
// pantheon-v2's core/api/memory.ts does: /api/secrets/inject writes the
// runtime-agent caller token into the requested file, and
// /api/memory/agent-notes + /api/memory/remember check that token, then
// forward to Mnemosyne /remember with the admin token. Proves:
//   - a direct tokenless POST /remember (what a runtime used to send) is 401
//   - the hook (hooks/post-remember.mjs, PANTHEON_API_URL set) still stores
//     the note, via core-api, with the runtime-agent selector, and the
//     injected token file is deleted afterwards
//   - client scopes go to /api/memory/remember, everything else to agent-notes
//   - a core-api refusal is reported, never retried straight at Mnemosyne
//
// Usage: node test/remember-via-core-api.mjs
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMnemosyneServer } from "../src/server.mjs";
import { coreApiRememberRequest, remember, RUNTIME_AGENT_TOKEN_TAGS } from "../hooks/lib/mnemo-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ADMIN = "admin-token-for-test";
const CALLER = "runtime-agent-caller-token";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

const listen = (server) =>
  new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`)));
const close = (server) => new Promise((r) => server.close(r));

function readBody(req) {
  return new Promise((resolve) => {
    let buf = "";
    req.on("data", (c) => (buf += c));
    req.on("end", () => resolve(buf ? JSON.parse(buf) : {}));
  });
}

// --- the Mnemosyne side: real server, write gate closed ----------------------
const stored = [];
const mnemosyne = createMnemosyneServer({
  adminToken: ADMIN,
  openRemember: false,
  apiToken: "",
  health: async () => ({ ok: true }),
  scopeMap: async () => ({ scopes: { top: "claude_knowledge", janus: "janus_knowledge" } }),
  listCollections: async () => ({ names: ["claude_knowledge", "janus_knowledge"], points: {} }),
  resetScopeMapCache: () => {},
  remember: async (text, scope) => {
    stored.push({ text, scope });
    return { remembered: true, file: "note.md", chunks_upserted: 1 };
  },
});
const mnemoUrl = await listen(mnemosyne);

// --- the core-api side: fake of pantheon-v2's routes ------------------------
const coreCalls = [];
let refuseAgentNotes = false;
const core = createServer(async (req, res) => {
  const body = await readBody(req);
  const send = (status, obj) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  coreCalls.push({ path: req.url, body, token: req.headers["x-pantheon-operator-token"] });
  if (req.url === "/api/secrets/inject") {
    if (body.tags !== RUNTIME_AGENT_TOKEN_TAGS) return send(403, { error: "not the runtime-agent token" });
    await writeFile(body.path, `${body.key}=${CALLER}\n`);
    return send(200, { ok: true });
  }
  if (req.headers["x-pantheon-operator-token"] !== CALLER) return send(401, { error: "caller token required" });
  if (req.url === "/api/memory/agent-notes" && refuseAgentNotes) return send(403, { error: "scope belongs to a client" });
  if (req.url === "/api/memory/agent-notes" || req.url === "/api/memory/remember") {
    const scope = body.scope || (body.repo ? `${body.client}--${body.repo}` : body.client);
    const r = await fetch(`${mnemoUrl}/remember`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${ADMIN}` },
      body: JSON.stringify({ text: body.text, scope, tag: body.tag }),
    });
    const result = await r.json();
    return send(r.ok ? 201 : r.status, r.ok ? { scope, result } : result);
  }
  return send(404, { error: "no route" });
});
const coreUrl = await listen(core);
const secretsDir = await mkdtemp(path.join(tmpdir(), "mnemo-2097-secrets-"));

function runHook(input, env) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const k of ["MNEMOSYNE_URL", "MNEMOSYNE_API_TOKEN", "MNEMOSYNE_API_TOKEN_FILE", "MNEMOSYNE_HOOK_CALLER_TOKEN_TAGS"]) {
      if (!(k in env)) delete childEnv[k];
    }
    const p = spawn(process.execPath, [path.join(ROOT, "hooks", "post-remember.mjs")], { cwd: ROOT, env: childEnv });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.end(JSON.stringify(input));
  });
}

try {
  console.log("routing");
  ok(coreApiRememberRequest("t", "top", "x").path === "/api/memory/agent-notes", "top goes to agent-notes");
  ok(coreApiRememberRequest("t", "janus", "x").path === "/api/memory/agent-notes", "an agent scope goes to agent-notes");
  const client = coreApiRememberRequest("t", "firefly-events", "x");
  ok(client.path === "/api/memory/remember" && client.body.client === "firefly-events" && !client.body.repo, "a client scope goes to the client route");
  const repo = coreApiRememberRequest("t", "firefly-events--flayr", "x");
  ok(repo.path === "/api/memory/remember" && repo.body.repo === "flayr", "a client repo scope carries its repo");

  console.log("write gate closed");
  const direct = await fetch(`${mnemoUrl}/remember`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "runtime note", scope: "top", tag: "x" }),
  });
  ok(direct.status === 401, `direct tokenless POST /remember answers 401 (got ${direct.status})`);
  ok(stored.length === 0, "nothing stored by the direct write");

  console.log("hook through core-api");
  const run = await runHook(
    { text: "learned that the gate is closed", scope: "top", ticket: "PANT-2097", status: "in-progress" },
    { PANTHEON_API_URL: coreUrl, PANTHEON_SECRETS_SHARED_DIR: secretsDir, MNEMOSYNE_URL: "http://127.0.0.1:9" },
  );
  let out = {};
  try {
    out = JSON.parse(run.out || "{}");
  } catch {
    /* reported below */
  }
  ok(run.code === 0, "post-remember exits 0");
  ok(out.ok === true && out.via === "core-api", `post-remember stored via=${out.via} ok=${out.ok} ${out.error || run.err.slice(0, 200)}`);
  ok(stored.length === 1 && stored[0].scope === "top" && stored[0].text.includes("learned that the gate is closed"), "Mnemosyne stored the note in top");
  const inject = coreCalls.find((c) => c.path === "/api/secrets/inject");
  ok(inject && inject.body.tags === RUNTIME_AGENT_TOKEN_TAGS && inject.body.path.startsWith(secretsDir + path.sep), "token injected with the runtime-agent selector into the runtime's secrets dir");
  ok(coreCalls.some((c) => c.path === "/api/memory/agent-notes" && c.token === CALLER), "agent-notes carried the caller token");
  ok((await readdir(secretsDir)).length === 0, "the injected token file was deleted");

  console.log("client scope through core-api");
  const r = await remember("client note", "firefly-events--flayr", { env: { PANTHEON_API_URL: coreUrl, PANTHEON_SECRETS_SHARED_DIR: secretsDir } });
  ok(r.remembered === true && r.route === "/api/memory/remember", `client repo note went to /api/memory/remember (route=${r.route})`);
  ok(stored.at(-1)?.scope === "firefly-events--flayr", "stored in the client repo scope");

  console.log("refusal is reported, not bypassed");
  refuseAgentNotes = true;
  const before = stored.length;
  const refused = await remember("x", "top", {
    env: { PANTHEON_API_URL: coreUrl, PANTHEON_SECRETS_SHARED_DIR: secretsDir, MNEMOSYNE_URL: mnemoUrl },
  });
  ok(refused.remembered === false && refused.via === "none" && /403/.test(refused.service_error), "a 403 from core-api is reported");
  ok(stored.length === before, "and nothing reached Mnemosyne another way");
} finally {
  await close(core);
  await close(mnemosyne);
  await rm(secretsDir, { recursive: true, force: true });
}

if (fails) {
  console.log(`\n${fails} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");

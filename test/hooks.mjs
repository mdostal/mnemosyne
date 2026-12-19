// hooks.mjs — end-to-end proof of the v1 memory hook integration.
//
// Proves the auto-loading path through installed hook commands:
//   - bin/mnemosyne-install-hooks wires UserPromptSubmit -> pre-recall and
//     Stop -> post-remember into a scratch settings.json.
//   - UserPromptSubmit receives hookSpecificOutput.additionalContext.
//   - Stop persists a reviewed learning, and a later UserPromptSubmit recalls it
//     from the live Qdrant-backed corpus.
//   - High-level hits are injected before lower-level hits through the actual
//     pre-recall hook boundary.
//   - Scratch note files created by write-through are removed after the test.
//   - PANT-834: a Multica runner-boilerplate prompt injects no variable hits,
//     carries the issue uuid as ticket=, and honours MNEMOSYNE_TARGET_REPO.
//
//   node test/hooks.mjs
//
// Live round-trip coverage writes into a real Mnemosyne corpus, so it is
// opt-in: set MNEMOSYNE_LIVE_TESTS=1 (and MNEMOSYNE_URL if the service isn't
// on :8477). Agent shells export MNEMOSYNE_URL for their own hooks, so that
// alone is not consent to write test notes into it. Without the opt-in, or
// when /healthz is unreachable, the live portion prints a SKIP line.

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const INSTALL = path.join(ROOT, "bin", "mnemosyne-install-hooks");
const LIVE = process.env.MNEMOSYNE_LIVE_TESTS === "1";
// A runtime shell exports core-api's URL; with it post-remember writes through
// core-api instead of the stub (PANT-2097, test/remember-via-core-api.mjs).
if (!LIVE) delete process.env.PANTHEON_API_URL;
const LIVE_BASE = process.env.MNEMOSYNE_URL || "http://127.0.0.1:8477";

let fails = 0;
const cleanupFiles = new Set();
const cleanupDirs = new Set();
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

function runNode(args, inputObj, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
    if (inputObj) p.stdin.write(JSON.stringify(inputObj));
    p.stdin.end();
  });
}

function runInstalled(command, inputObj, env = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      shell: true,
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.write(JSON.stringify(inputObj));
    p.stdin.end();
  });
}

async function serviceAlive(base) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 3000);
  try {
    const res = await fetch(`${base}/healthz`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function installIntoScratch(serviceUrl) {
  const dir = await mkdtemp(path.join(tmpdir(), "mnemosyne-hooks-"));
  cleanupDirs.add(dir);
  const settingsPath = path.join(dir, "settings.json");
  const install = await runNode(
    [INSTALL, "--settings", settingsPath, "--yes", "--service-url", serviceUrl],
    null
  );
  ok(install.code === 0, `mnemosyne-install-hooks exits 0 (${settingsPath})`);
  const settings = JSON.parse(await readFile(settingsPath, "utf8"));
  const preCommand = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command || "";
  const stopCommand = settings.hooks?.Stop?.[0]?.hooks?.[0]?.command || "";
  ok(preCommand.includes(path.join(ROOT, "hooks", "pre-recall.mjs")), "installer wires UserPromptSubmit to this checkout's pre-recall hook");
  ok(stopCommand.includes(path.join(ROOT, "hooks", "post-remember.mjs")), "installer wires Stop to this checkout's post-remember hook");
  return { preCommand, stopCommand };
}

function parseJson(out, fallback = {}) {
  try {
    return JSON.parse(out || "{}");
  } catch {
    return fallback;
  }
}

function startHighLevelMemoryStub() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const input = body ? JSON.parse(body) : {};
      requests.push({ method: req.method, url: req.url, input });
      res.setHeader("content-type", "application/json");

      if (req.method === "GET" && req.url === "/healthz") {
        res.end(JSON.stringify({ alive: true }));
        return;
      }

      if (req.method === "POST" && req.url === "/grep") {
        res.end(JSON.stringify({ total_hits: 0, scopes: [] }));
        return;
      }

      if (req.method === "POST" && req.url === "/recall") {
        const scope = input.scope || "vector";
        const hit =
          scope === "meta"
            ? {
                source: "meta/auto-loading.md",
                full_path: "/memory/meta/auto-loading.md",
                chunk_span: [1, 3],
                score: 0.1,
                text: "High-level memory exists for hook auto-loading and must be injected first.",
              }
            : {
                source: "vector/hook-detail.md",
                full_path: "/memory/vector/hook-detail.md",
                chunk_span: [10, 14],
                score: 0.99,
                text: "Lower-level vector detail scores higher but must appear after meta.",
              };
        res.end(JSON.stringify({ total_hits: 1, scopes: [{ scope, hits: [hit] }] }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, requests, base: `http://127.0.0.1:${port}` });
    });
  });
}

async function testHighLevelFirstThroughHook() {
  const stub = await startHighLevelMemoryStub();
  try {
    const { preCommand } = await installIntoScratch(stub.base);
    const recalled = await runInstalled(
      preCommand,
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "Validate high-level hook memory order",
        scope: "vector",
        shared_scope: "meta",
        role: "developer",
        hits: 1,
        shared_hits: 1,
      },
      {
        MNEMOSYNE_URL: stub.base,
        SWARM_MEMORY_BIN: "/definitely/missing/swarm-memory",
      }
    );
    ok(recalled.code === 0, "pre-recall exits 0 for UserPromptSubmit");
    const json = parseJson(recalled.out);
    const injected = json.hookSpecificOutput?.additionalContext || "";
    ok(json.hookSpecificOutput?.hookEventName === "UserPromptSubmit", "pre-recall emits the UserPromptSubmit hook event name");
    ok(injected.length > 0, "pre-recall injects additionalContext");
    ok(json.mnemosyne?.canonical_bundle === injected, "canonical bundle matches additionalContext");
    ok(injected.indexOf("[meta") >= 0, "high-level meta hit appears in injected bundle");
    ok(injected.indexOf("[meta") < injected.indexOf("[vector"), "high-level hit is injected before lower-level vector hit");
    ok(
      stub.requests.some((r) => r.url === "/recall" && r.input.scope === "meta"),
      "pre-recall queries the high-level shared scope"
    );
  } finally {
    await new Promise((resolve) => stub.server.close(resolve));
  }
}

// PANT-834 fixture: the verbatim Multica runner prompt. Its semantic recall is
// what used to inject the same irrelevant top-scope hits into every turn.
const RUNNER_PROMPT_FIXTURE = path.join(__dirname, "fixtures", "pre-recall", "multica-runner-prompt.txt");
const RUNNER_ISSUE_ID = "01a0e4d0-4e6e-7c42-91d4-dbd18fe2f508";

// A stub whose /recall ALWAYS returns an off-topic hit (as the live corpus did
// for boilerplate) and whose /grep finds nothing for the issue uuid.
function startBoilerplateStub() {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const input = body ? JSON.parse(body) : {};
      requests.push({ method: req.method, url: req.url, input });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/recall") {
        res.end(JSON.stringify({
          total_hits: 1,
          scopes: [{ scope: input.scope, hits: [{
            source: "docker-disk-cleanup.md",
            full_path: "/notes/docker-disk-cleanup.md",
            chunk_span: [0, 2],
            score: 0.68,
            text: "OFF-TOPIC Docker VM disk cleanup note",
          }] }],
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/grep") {
        res.end(JSON.stringify({ total_hits: 0, scopes: [] }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, requests, base: `http://127.0.0.1:${port}` });
    });
  });
}

// Strip any scope/role/repo env the developer's shell may carry so "no env"
// really means no env.
function withoutScopeEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of ["MNEMOSYNE_TARGET_REPO", "MNEMOSYNE_SCOPE", "MNEMOSYNE_ROLE", "MNEMOSYNE_CWD", "MNEMOSYNE_SHARED_SCOPE"]) {
    delete env[k];
  }
  return { ...env, SWARM_MEMORY_BIN: "/definitely/missing/swarm-memory", ...extra };
}

async function runPreRecallRaw(inputObj, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, "hooks", "pre-recall.mjs")], { cwd: ROOT, env });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.write(JSON.stringify(inputObj));
    p.stdin.end();
  });
}

async function testRunnerBoilerplatePrompt() {
  const prompt = await readFile(RUNNER_PROMPT_FIXTURE, "utf8");
  const stub = await startBoilerplateStub();
  try {
    // 1) no env: no variable hits, ticket=<uuid>, no semantic recall at all.
    const res = await runPreRecallRaw(
      { hook_event_name: "UserPromptSubmit", prompt },
      withoutScopeEnv({ MNEMOSYNE_URL: stub.base })
    );
    ok(res.code === 0, "runner prompt: pre-recall exits 0");
    const json = parseJson(res.out);
    const injected = json.hookSpecificOutput?.additionalContext || "";
    const delta = json.mnemosyne?.variable_memory_delta || "";
    ok(injected.includes("mnemosyne-cache-prefix-v1"), "runner prompt: stable prefix is still injected");
    ok(!injected.includes("OFF-TOPIC"), "runner prompt: no off-topic semantic hit injected");
    ok(!/Prior Memory Delta/.test(delta) && !/^\d+\. \[/m.test(delta), "runner prompt: variable delta carries no hits");
    ok(delta.includes(`ticket=${RUNNER_ISSUE_ID}`), `runner prompt: delta marker carries ticket=${RUNNER_ISSUE_ID}`);
    ok(!stub.requests.some((r) => r.url === "/recall"), "runner prompt: semantic /recall is never called on boilerplate");
    ok(
      stub.requests.some((r) => r.url === "/grep" && r.input.query === RUNNER_ISSUE_ID),
      "runner prompt: keyword /grep runs on the extracted issue uuid"
    );

    // 2) MNEMOSYNE_TARGET_REPO decides the scope over the cwd basename.
    stub.requests.length = 0;
    const scoped = await runPreRecallRaw(
      { hook_event_name: "UserPromptSubmit", prompt },
      withoutScopeEnv({ MNEMOSYNE_URL: stub.base, MNEMOSYNE_TARGET_REPO: "example-org/janus" })
    );
    const scopedJson = parseJson(scoped.out);
    const scopedCtx = scopedJson.hookSpecificOutput?.additionalContext || "";
    ok(scoped.code === 0, "runner prompt + MNEMOSYNE_TARGET_REPO: pre-recall exits 0");
    ok(/mnemosyne-cache-prefix-v1 scope=janus /.test(scopedCtx), "runner prompt + MNEMOSYNE_TARGET_REPO=example-org/janus resolves scope=janus");
    ok(
      stub.requests.some((r) => r.url === "/grep" && r.input.scope === "janus"),
      "runner prompt + MNEMOSYNE_TARGET_REPO: keyword recall queries the janus scope"
    );

    // 3) task text after the preamble still gets semantic recall, minus the
    //    boilerplate, and a ticket key is picked up for keyword recall.
    stub.requests.length = 0;
    const withTask = await runPreRecallRaw(
      { hook_event_name: "UserPromptSubmit", prompt: `${prompt}\nFix PANT-834 scope resolution for the pre-recall hook.` },
      withoutScopeEnv({ MNEMOSYNE_URL: stub.base })
    );
    const recallReq = stub.requests.find((r) => r.url === "/recall");
    ok(withTask.code === 0, "runner prompt + task text: pre-recall exits 0");
    ok(
      recallReq && recallReq.input.query.startsWith("Fix PANT-834") && !/local coding agent|multica issue get/.test(recallReq.input.query),
      "runner prompt + task text: semantic query is the task text with boilerplate stripped"
    );
    ok(
      stub.requests.some((r) => r.url === "/grep" && r.input.query === "PANT-834"),
      "runner prompt + task text: ticket key PANT-834 feeds keyword recall"
    );
    ok(
      (parseJson(withTask.out).mnemosyne?.variable_memory_delta || "").includes(`ticket=PANT-834,${RUNNER_ISSUE_ID}`),
      "runner prompt + task text: ticket= lists the ticket key then the issue uuid"
    );
  } finally {
    await new Promise((resolve) => stub.server.close(resolve));
  }
}

async function testLiveStopToUserPromptRoundTrip() {
  if (!LIVE) {
    console.log("  SKIP  live hook round-trip (MNEMOSYNE_LIVE_TESTS=1 not set)");
    return;
  }
  if (!(await serviceAlive(LIVE_BASE))) {
    console.log(`  SKIP  live hook round-trip (${LIVE_BASE}/healthz unreachable)`);
    return;
  }

  const { preCommand, stopCommand } = await installIntoScratch(LIVE_BASE);
  const token = `MNEMO-HOOK-E2E-${Date.now()}`;
  const markerText =
    `Mnemosyne hook integration checkpoint for Stop/UserPromptSubmit. Unique token ${token}. ` +
    "This verifies the installed hook commands persist and recall memory through the live corpus.";

  const stored = await runInstalled(stopCommand, {
    hook_event_name: "Stop",
    text: markerText,
    scope: "personal",
    status: "reviewed",
    ticket: token,
    role: "developer",
  });
  ok(stored.code === 0, "post-remember exits 0 for Stop");
  const storedJson = parseJson(stored.out);
  ok(storedJson.ok === true, `post-remember persisted via=${storedJson.via} scope=${storedJson.scope} status=${storedJson.status}`);
  if (storedJson.file) cleanupFiles.add(storedJson.file);

  // A fixed sleep here is the wrong tool: remember() already waits
  // synchronously for chunks_upserted > 0 before returning, so this isn't
  // upsert-acknowledgment lag -- it's downstream index catch-up (e.g.
  // Qdrant payload/exact-match indexing) whose latency is variable and
  // grows with how much has already been written to the live corpus this
  // session (confirmed directly on 2026-08-13: a token findable at 5s
  // earlier in a session was still NOT findable at 6s later in the same
  // session, but was findable well after). Poll until the keyword-exact
  // match actually lands instead of guessing a fixed delay.
  let recalled;
  let recalledJson;
  let injected = "";
  const pollDeadline = Date.now() + 60_000;
  do {
    recalled = await runInstalled(preCommand, {
      hook_event_name: "UserPromptSubmit",
      prompt: `Find the hook integration checkpoint ${token}`,
      ticket: token,
      scope: "personal",
      role: "developer",
      hits: 5,
    });
    recalledJson = parseJson(recalled.out);
    injected = recalledJson.hookSpecificOutput?.additionalContext || "";
    if (injected.includes(token)) break;
    await new Promise((r) => setTimeout(r, 1000));
  } while (Date.now() < pollDeadline);

  ok(recalled.code === 0, "pre-recall exits 0 for UserPromptSubmit live recall");
  ok(injected.includes(token), "pre-recall recalls the Stop learning into additionalContext");
  ok(recalledJson.mnemosyne?.canonical_bundle === injected, "live recall canonical bundle matches additionalContext");
  ok(injected.includes("mnemosyne-cache-breakpoint"), "injected context includes the cache breakpoint marker");
  ok(/keyword-exact/.test(injected), "token surfaced via deterministic keyword-exact match");
  ok(/lines\s+\d+–\d+|chunk\s+\d+/.test(injected), "injected context carries line-range/chunk provenance");
  ok(/Prior Memory/.test(injected), "injected context is a Prior Memory section");

  if (storedJson.file) {
    try {
      await unlink(storedJson.file);
      cleanupFiles.delete(storedJson.file);
      ok(true, `cleaned up scratch note file -> ${storedJson.file}`);
    } catch (e) {
      ok(false, `failed to clean up scratch note file -> ${e.message}`);
    }
  } else {
    ok(false, "post-remember exposed the scratch note file for cleanup");
  }
}

try {
  await testHighLevelFirstThroughHook();
  await testRunnerBoilerplatePrompt();
  await testLiveStopToUserPromptRoundTrip();
} finally {
  for (const file of cleanupFiles) {
    try {
      await unlink(file);
    } catch {
      // Already reported above when cleanup was part of a checked assertion.
    }
  }
  for (const dir of cleanupDirs) {
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(fails ? `\n${fails} check(s) failed` : "\nall hook integration checks passed");
process.exit(fails ? 1 : 0);

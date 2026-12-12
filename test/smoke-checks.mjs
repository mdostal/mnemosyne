// smoke-checks.mjs — bin/mnemosyne-smoke.mjs, the checks .pantheon/smoke.yaml
// declares for Pantheon's deploy (tb-04, PANT-1624).
//
// Runs the real src/server.mjs (createMnemosyneServer) with stubbed engine
// calls, then runs the smoke script as a child process the way
// `docker compose exec -T mnemosyne node bin/mnemosyne-smoke.mjs <check>` does.
// Asserts both checks pass on a healthy service and each fails, with a
// sanitized message, when the service is broken: engine down, embedder down,
// a recall scope error, degraded hits, a wrong token, nothing listening.
//
// Usage: node test/smoke-checks.mjs

import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMnemosyneServer } from "../src/server.mjs";
import { judgeHealth, judgeRecall, sanitize } from "../bin/mnemosyne-smoke.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(__dirname, "..", "bin", "mnemosyne-smoke.mjs");
const QDRANT = "https://secret-cluster.example.cloud:6333";
const TOKEN = "smoke-test-api-token";

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

const HEALTHY_DETAIL = [
  "=== swarm-memory check ===",
  `  ✓ Qdrant reachable (${QDRANT}) — 3 collections`,
  "  ✓ embedder reachable (ollama: nomic-embed-text)",
  "  result: PASS",
].join("\n");
const EMBEDDER_DOWN_DETAIL = [
  "=== swarm-memory check ===",
  `  ✓ Qdrant reachable (${QDRANT}) — 3 collections`,
  "  ⚠ embedder not reachable (http://host.loopback.internal:11434) — semantic search will fall back to keyword grep",
  "  result: PASS",
].join("\n");

const okRecall = () => ({
  query: "q",
  total_hits: 1,
  scopes: [{ scope: "top", collection: "c", hits: [{ text: "x", provenance: { layer: "vector" } }] }],
  layers_attempted: ["vector", "file", "code-graph"],
});

const SCOPES = { qdrant_url: QDRANT, embedder: null, scopes: { top: "c" }, ladder: {}, default_scope: "top", fallback_collection: "c" };

async function withServer(stubs, fn) {
  const server = createMnemosyneServer({
    apiToken: TOKEN,
    adminToken: "",
    openRemember: false,
    repoScopes: new Map(),
    scopeMap: async () => SCOPES,
    listCollections: async () => ({ names: ["c"], points: {} }),
    collectionExists: null,
    resetScopeMapCache: () => {},
    grep: async () => ({ total_hits: 0, scopes: [] }),
    remember: async () => {
      throw new Error("smoke checks must never write");
    },
    pantheonClient: null,
    releaseMemory: { handle: async () => ({ status: 204, body: {} }), start: async () => {} },
    health: async () => ({ ok: true, engine: "swarm-memory", detail: HEALTHY_DETAIL }),
    recall: async () => okRecall(),
    ...stubs,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(url);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function runSmoke(check, url, token = TOKEN) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, check],
      {
        env: {
          PATH: process.env.PATH,
          MNEMOSYNE_SMOKE_URL: url,
          MNEMOSYNE_API_TOKEN: token,
          MNEMOSYNE_SMOKE_TIMEOUT_MS: "5000",
        },
        timeout: 20_000,
      },
      (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, out: `${stdout}${stderr}` }),
    );
  });
}

const leaks = (out) => out.includes("secret-cluster") || out.includes(TOKEN);

// --- healthy service: both pass --------------------------------------------
await withServer({}, async (url) => {
  for (const check of ["health", "recall"]) {
    const r = await runSmoke(check, url);
    ok(r.code === 0 && r.out.startsWith(`PASS ${check}`), `healthy: ${check} passes (${r.out.trim()})`);
    ok(!leaks(r.out), `healthy: ${check} output names no Qdrant URL or token`);
  }
});

// --- broken service: each failure mode fails the right check ---------------
const broken = [
  ["health", "engine self-test fails (503)", { health: async () => ({ ok: false, engine: "swarm-memory", error: `Qdrant unreachable at ${QDRANT}` }) }],
  ["health", "embedder down while /health ok=true", { health: async () => ({ ok: true, engine: "swarm-memory", detail: EMBEDDER_DOWN_DETAIL }) }],
  ["recall", "recall throws (500)", { recall: async () => { throw new Error(`Qdrant unreachable at ${QDRANT}`); } }],
  ["recall", "a scope reports an embedder error", {
    recall: async () => ({ ...okRecall(), total_hits: 0, scopes: [{ scope: "top", hits: [], error: "embedder unreachable at http://host.loopback.internal:11434: refused" }] }),
  }],
  ["recall", "vector layer down (degraded keyword hits)", {
    recall: async () => ({ ...okRecall(), scopes: [{ scope: "top", hits: [{ text: "x", provenance: { layer: "file", degraded: true } }] }] }),
  }],
];
for (const [check, label, stubs] of broken) {
  await withServer(stubs, async (url) => {
    const r = await runSmoke(check, url);
    ok(r.code === 1 && r.out.startsWith(`FAIL ${check}`), `broken (${label}): ${check} fails (${r.out.trim()})`);
    ok(!leaks(r.out), `broken (${label}): output names no Qdrant URL or token`);
  });
}

await withServer({}, async (url) => {
  const r = await runSmoke("recall", url, "wrong-token");
  ok(r.code === 1 && /HTTP 401/.test(r.out), `wrong token: recall fails with 401 (${r.out.trim()})`);
});

{
  // Nothing listening (port from a server that was just closed).
  const deadUrl = await withServer({}, async (url) => url);
  const r = await runSmoke("health", deadUrl);
  ok(r.code === 1 && /unreachable/.test(r.out), `nothing listening: health fails (${r.out.trim()})`);
}

{
  const r = await runSmoke("bogus", "http://127.0.0.1:1");
  ok(r.code === 2, "unknown check name exits 2 with usage");
}

// --- pure verdicts ----------------------------------------------------------
ok(judgeHealth({ status: 200, body: null })[0] === false, "judgeHealth: non-JSON body fails");
ok(judgeRecall({ status: 200, body: { scopes: [], layers_attempted: ["file"] } })[0] === false, "judgeRecall: vector layer not attempted fails");
ok(judgeRecall({ status: 200, body: { total_hits: 0, scopes: [], layers_attempted: ["vector", "file"] } })[0] === true, "judgeRecall: zero hits without an error passes (an empty corpus is not broken)");
ok(sanitize(`x ${QDRANT}/collections Bearer abc.def`) === "x <url> Bearer <redacted>", "sanitize strips URLs and bearer tokens");

if (fails) {
  console.error(`\n${fails} failure(s)`);
  process.exit(1);
}
console.log("\nsmoke-checks: all passed");

// release-memory.mjs (test): PANT-1633. Mnemosyne remembers releases and deploys.
//
// A stub core-api (a local http server) stands in for Pantheon: an event log,
// deploy history, releases and registry, plus the subscription and secrets
// inject routes. Mnemosyne runs in process with a stub engine: remember()
// appends to an in-memory store, recall() returns the notes in a scope whose
// text contains every query word.
//
// 1. Startup subscription: the body ticket asks for, with the caller token
//    header; 401 refreshes the token once; retries until core-api answers.
// 2. release:published -> 201, POST /recall for that god's release returns the note.
// 3. deploy:succeeded -> 201, recall returns a "deployed at" note.
// 4. Forged POSTs store nothing: unknown correlationId, a logged id with a
//    different type, a deploy core-api has no outcome for.
// 5. A repeated correlationId (the bus retry) is skipped; a repeated fact too.
// 6. A logged release core-api has not listed yet -> 202, stored on re-check
//    once it is listed.
// 7. core-api down -> 503 and nothing stored; non-private peer -> 403; no
//    PANTHEON_API_URL -> 503.
// 8. Caller token: read from the injected file, file deleted, never logged;
//    an operator-token selector is refused.
//
// Temp files only under os.tmpdir().
//
// Usage: node test/release-memory.mjs
import http from "node:http";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMnemosyneServer } from "../src/server.mjs";
import {
  CALLER_TOKEN_HEADER,
  CallerTokenError,
  createCallerTokenSource,
  createPantheonClient,
} from "../src/pantheon-client.mjs";
import {
  DEFAULT_CALLBACK_URL,
  createReleaseMemory,
  isPrivateNetworkPeer,
  startReleaseSubscription,
  subscriptionBody,
} from "../src/release-memory.mjs";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

const API_TOKEN = "pant-1633-api-token";
const CALLER_TOKEN = "pant-1633-caller-token-value";
const SCOPES = { top: "claude_knowledge", minerva: "minerva_knowledge", flayr: "flayr_knowledge" };
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

const tmp = await mkdtemp(path.join(tmpdir(), "mnemosyne-release-memory-"));

// --- stub core-api -------------------------------------------------------------
const core = {
  events: [],
  history: [],
  releases: [],
  products: [],
  subscriptions: [],
  injects: 0,
  rejectToken: null,
  down: false,
  tokenValue: CALLER_TOKEN,
};
const coreServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  const url = new URL(req.url, "http://core");
  const reply = (status, data) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (core.down) return reply(500, { error: "down" });
  const route = `${req.method} ${url.pathname}`;
  if (route === "POST /api/secrets/inject") {
    core.injects++;
    // A dir core-api cannot write is answered 200 anyway: the case of a
    // volume mounted in core-api but not in Mnemosyne.
    await writeFile(body.path, `${body.key}=${core.tokenValue}\n`).catch(() => {});
    return reply(200, { injected: true });
  }
  if (route === "POST /api/events/subscriptions") {
    const token = req.headers[CALLER_TOKEN_HEADER];
    if (!token || token === core.rejectToken) return reply(401, { error: "unknown caller" });
    core.subscriptions.push({ body, token });
    return reply(core.subscriptions.length === 1 ? 201 : 200, { subscription: body });
  }
  if (route === "GET /api/events") return reply(200, { events: [...core.events].reverse() });
  if (route === "GET /api/deploy/history") {
    const repo = url.searchParams.get("repo");
    return reply(200, core.history.filter((o) => !repo || o.repo.toLowerCase() === repo.toLowerCase()));
  }
  if (route === "GET /api/deploy/releases") return reply(200, core.releases);
  if (route === "GET /api/deploy/registry") return reply(200, { paused: false, services: [], products: core.products });
  return reply(404, { error: "not found" });
});
await new Promise((r) => coreServer.listen(0, "127.0.0.1", r));
const CORE_URL = `http://127.0.0.1:${coreServer.address().port}`;

// --- stub engine ------------------------------------------------------------------
const store = [];
const engine = {
  scopeMap: async () => ({ scopes: SCOPES, default_scope: "top" }),
  remember: async (text, scope, opts) => {
    if (!SCOPES[scope]) throw Object.assign(new Error(`unknown scope '${scope}'`), { status: 400 });
    store.push({ text, scope, opts });
    return { remembered: true, file: `note-${store.length}.md`, chunks_upserted: 1 };
  },
  recall: async (query, scope) => {
    const words = String(query).toLowerCase().split(/\s+/).filter(Boolean);
    const hits = store
      .filter((n) => !scope || n.scope === scope)
      .filter((n) => words.every((w) => n.text.toLowerCase().includes(w)))
      .map((n) => ({ text: n.text, scope: n.scope }));
    return { total_hits: hits.length, hits };
  },
};

const logs = [];
const logger = {
  log: (...a) => logs.push(a.join(" ")),
  warn: (...a) => logs.push(a.join(" ")),
};

const env = { PANTHEON_SECRETS_SHARED_DIR: tmp };
const tokenSource = createCallerTokenSource({ baseUrl: CORE_URL, env });
const client = createPantheonClient({ baseUrl: CORE_URL, tokenSource });

let nextId = 0;
function emit(type, payload, at = new Date().toISOString()) {
  const envelope = { type, payload, timestamp: at, source: "test", correlationId: `corr-${++nextId}` };
  core.events.push({ correlationId: envelope.correlationId, type, timestamp: at });
  return envelope;
}

async function withMnemosyne(opts, fn) {
  const releaseMemory =
    opts.releaseMemory ||
    createReleaseMemory({
      client: opts.client === undefined ? client : opts.client,
      remember: engine.remember,
      scopeMap: engine.scopeMap,
      logger,
      autoRecheck: false,
    });
  const server = createMnemosyneServer({
    apiToken: API_TOKEN,
    adminToken: "",
    openRemember: false,
    reindexRoots: [tmp],
    repoScopes: new Map(),
    health: async () => ({ ok: true }),
    scopeMap: engine.scopeMap,
    listCollections: async () => ({ names: Object.values(SCOPES), points: {} }),
    collectionExists: null,
    resetScopeMapCache: () => {},
    recall: engine.recall,
    grep: async () => ({ total_hits: 0 }),
    remember: engine.remember,
    pantheonClient: null,
    releaseMemory,
    ...(opts.isEventsPeer ? { isEventsPeer: opts.isEventsPeer } : {}),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(url, releaseMemory);
  } finally {
    releaseMemory.stop();
    await new Promise((r) => server.close(r));
  }
}

const deliver = (url, envelope) =>
  fetch(`${url}/events/pantheon`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope),
  });
const recallVia = async (url, query, scope) => {
  const res = await fetch(`${url}/recall`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_TOKEN}` },
    body: JSON.stringify({ query, scope }),
  });
  return res.json();
};

try {
  // --- 1. startup subscription ----------------------------------------------------
  {
    const body = subscriptionBody();
    ok(
      body.consumerId === "mnemosyne-releases" &&
        body.god === "mnemosyne" &&
        JSON.stringify(body.eventTypes) === JSON.stringify(["release:published", "deploy:succeeded"]) &&
        body.callbackUrl === "http://mnemosyne:8477/events/pantheon" &&
        DEFAULT_CALLBACK_URL === body.callbackUrl,
      "subscription body is the one the ticket asks for"
    );

    const sub = startReleaseSubscription(client, { logger, initialDelayMs: 10 });
    ok((await sub.done) === true, "startup subscription succeeds");
    ok(core.subscriptions.length === 1 && core.subscriptions[0].token === CALLER_TOKEN, "it sends the caller token header");
    ok(JSON.stringify(core.subscriptions[0].body) === JSON.stringify(body), "it posts the subscription body");

    // A rotated token: core-api refuses the cached one, the client refreshes once.
    core.rejectToken = CALLER_TOKEN;
    core.tokenValue = `${CALLER_TOKEN}-rotated`;
    const injectsBefore = core.injects;
    const again = startReleaseSubscription(client, { logger, initialDelayMs: 10 });
    ok((await again.done) === true && core.injects === injectsBefore + 1, "a 401 refreshes the token once and re-subscribes (idempotent re-post)");
    ok(core.subscriptions.at(-1).token === `${CALLER_TOKEN}-rotated`, "the retry carries the refreshed token");
    core.rejectToken = null;

    // core-api not up yet: retried with backoff until it answers.
    core.down = true;
    const retry = startReleaseSubscription(client, { logger, initialDelayMs: 20, maxDelayMs: 40 });
    await new Promise((r) => setTimeout(r, 60));
    core.down = false;
    ok((await retry.done) === true, "subscription retries until core-api answers");
    const stopped = startReleaseSubscription({ post: async () => { throw new Error("nope"); } }, { logger: { warn() {} }, initialDelayMs: 10 });
    stopped.stop();
    ok((await stopped.done) === false, "stop() ends the retry loop");
  }

  // --- 2-7. deliveries --------------------------------------------------------------
  await withMnemosyne({}, async (url, memory) => {
    // 2. release:published for a god.
    core.releases.push({ name: "minerva", repo: "mdostal/minerva", status: "found", tag: "v1.4.0", publishedAt: "2026-12-01T10:00:00Z", checkedAt: "x" });
    const release = emit("release:published", { product: "minerva", repo: "mdostal/minerva", tag: "v1.4.0", sha: SHA_A, url: null, source: "poll" });
    let res = await deliver(url, release);
    let body = await res.json();
    ok(res.status === 201 && body.stored === true && body.scope === "minerva", `release:published stores one note in the god's scope (got ${res.status} ${JSON.stringify(body).slice(0, 120)})`);
    const relNote = store.at(-1);
    ok(
      relNote?.text.startsWith("minerva v1.4.0 released at 2026-12-01T10:00:00Z: ") &&
        relNote.text.includes("https://github.com/mdostal/minerva/releases/tag/v1.4.0"),
      `release note text: ${relNote?.text}`
    );
    ok(relNote?.opts.tag === "release" && relNote.opts.status === "confirmed" && relNote.opts.sourceRef.branch === "v1.4.0", "release note carries tag/status/source_ref");
    let recall = await recallVia(url, "minerva v1.4.0 released", "minerva");
    ok(recall.total_hits === 1 && recall.hits[0].text === relNote.text, "POST /recall for that god's release returns the note");

    // 5. the bus retry: same correlationId again.
    const before = store.length;
    res = await deliver(url, release);
    body = await res.json();
    ok(res.status === 200 && body.duplicate === true && store.length === before, "a repeated correlationId is skipped");
    // The same release seen again under a new correlationId (webhook + poll).
    res = await deliver(url, emit("release:published", { product: "minerva", repo: "mdostal/minerva", tag: "v1.4.0", sha: SHA_A, url: null, source: "webhook" }));
    body = await res.json();
    ok(res.status === 200 && body.duplicate === true && store.length === before, "a repeated fact is skipped");

    // 3. deploy:succeeded.
    core.history.push({ repo: "firefly-events/flayr", branch: "development", fromSha: SHA_A, toSha: SHA_B, service: "flayr", result: { outcome: "deployed" }, timestamp: "2026-12-02T08:00:00Z" });
    const deploy = emit("deploy:succeeded", { repo: "firefly-events/flayr", branch: "development", fromSha: SHA_A, toSha: SHA_B, services: ["flayr"] }, "2026-12-02T08:00:01Z");
    res = await deliver(url, deploy);
    body = await res.json();
    ok(res.status === 201 && body.scope === "flayr", `deploy:succeeded stores a note in the product's scope (got ${res.status})`);
    const depNote = store.at(-1);
    ok(depNote?.text.startsWith(`flayr bbbbbbb deployed at 2026-12-02T08:00:01Z: firefly-events/flayr development aaaaaaa..${SHA_B}`), `deploy note text: ${depNote?.text}`);
    ok(depNote?.opts.sourceRef.branch === "development" && depNote.opts.sourceRef.commit_sha === SHA_B, "deploy note source_ref is the branch + toSha");
    recall = await recallVia(url, "flayr deployed at", "flayr");
    ok(recall.total_hits === 1 && /deployed at/.test(recall.hits[0].text), "recall returns a \"deployed at\" note");

    // 4. forged POSTs.
    const n = store.length;
    res = await deliver(url, { type: "release:published", payload: { product: "minerva", repo: "mdostal/minerva", tag: "v9.9.9" }, timestamp: new Date().toISOString(), source: "evil", correlationId: "forged-1" });
    ok(res.status === 422 && store.length === n, "a forged release (correlationId not in core-api's log) stores nothing");
    res = await deliver(url, { type: "deploy:succeeded", payload: { repo: "firefly-events/flayr", toSha: SHA_B, services: ["flayr"] }, timestamp: new Date().toISOString(), source: "evil", correlationId: "forged-2" });
    ok(res.status === 422 && store.length === n, "a forged deploy stores nothing");
    // A real logged id replayed with a different type.
    res = await deliver(url, { ...deploy, correlationId: release.correlationId + "-x" });
    ok(res.status === 422 && store.length === n, "an unknown correlationId with a real-looking payload stores nothing");
    const otherEvent = emit("board:updated", { title: "x" });
    res = await deliver(url, { ...otherEvent, type: "deploy:succeeded", payload: deploy.payload });
    ok(res.status === 422 && store.length === n, "a logged id whose type differs stores nothing");
    // A logged deploy event whose payload points at a deploy core-api never made.
    res = await deliver(url, emit("deploy:succeeded", { repo: "firefly-events/flayr", branch: "development", fromSha: SHA_B, toSha: "c".repeat(40), services: ["flayr"] }));
    ok(res.status === 422 && store.length === n, "a deploy with no matching deployed outcome stores nothing");
    // A rolled-back outcome is not a deploy.
    core.history.push({ repo: "firefly-events/flayr", branch: "development", fromSha: SHA_B, toSha: "d".repeat(40), service: "flayr", result: { outcome: "rolled_back" }, timestamp: "x" });
    res = await deliver(url, emit("deploy:succeeded", { repo: "firefly-events/flayr", branch: "development", fromSha: SHA_B, toSha: "d".repeat(40), services: ["flayr"] }));
    ok(res.status === 422 && store.length === n, "a rolled_back outcome does not confirm a deploy");
    res = await deliver(url, { type: "deploy:succeeded" });
    ok(res.status === 400 && store.length === n, "a malformed envelope is 400");
    res = await deliver(url, emit("board:updated", { title: "x" }));
    ok(res.status === 200 && (await res.json()).ignored === true && store.length === n, "other event types are ignored");

    // 6. a webhook release core-api has not listed yet.
    const early = emit("release:published", { product: "flayr", repo: "firefly-events/flayr", tag: "v2.0.0", sha: null, url: null, source: "webhook" }, "2026-12-02T09:00:00Z");
    res = await deliver(url, early);
    body = await res.json();
    ok(res.status === 202 && body.pending === true && store.length === n && memory.pendingCount() === 1, "a logged release core-api has not listed yet is parked (202), nothing stored");
    res = await deliver(url, early);
    ok(res.status === 200 && store.length === n, "the bus retry of a parked release is a duplicate");
    await memory.recheckPending();
    ok(store.length === n && memory.pendingCount() === 1, "re-check while still unlisted stores nothing");
    core.products.push({ product: "flayr", repo: "firefly-events/flayr", services: ["flayr"], track: "dev", runningSha: null, imageId: null, declaredVersion: null, latestRelease: { tag: "v2.0.0", publishedAt: null }, openTestbedIssues: null, lastChecks: null });
    await memory.recheckPending();
    ok(store.length === n + 1 && memory.pendingCount() === 0, "stored on re-check once the registry lists it");
    ok(store.at(-1).text.startsWith("flayr v2.0.0 released at 2026-12-02T09:00:00Z: ") && store.at(-1).scope === "flayr", `parked release note: ${store.at(-1).text}`);

    // 7. core-api down.
    core.down = true;
    const m = store.length;
    res = await deliver(url, { ...emit("deploy:succeeded", deploy.payload), correlationId: "while-down" });
    ok(res.status === 503 && store.length === m, "core-api unreachable -> 503 (bus retries), nothing stored");
    core.down = false;
  });

  // Peer gate and no core-api.
  await withMnemosyne({ isEventsPeer: () => false }, async (url) => {
    const n = store.length;
    const res = await deliver(url, emit("deploy:succeeded", { repo: "firefly-events/flayr", toSha: SHA_B, services: ["flayr"] }));
    ok(res.status === 403 && store.length === n, "a delivery from outside the compose network is 403");
  });
  await withMnemosyne({ client: null }, async (url) => {
    const n = store.length;
    const res = await deliver(url, emit("deploy:succeeded", { repo: "firefly-events/flayr", toSha: SHA_B, services: ["flayr"] }));
    ok(res.status === 503 && store.length === n, "without PANTHEON_API_URL deliveries are 503 and nothing is stored");
  });
  ok(isPrivateNetworkPeer("127.0.0.1") && isPrivateNetworkPeer("::1") && isPrivateNetworkPeer("::ffff:172.18.0.5"), "loopback and docker bridge peers are private");
  ok(isPrivateNetworkPeer("10.1.2.3") && isPrivateNetworkPeer("192.168.1.9") && isPrivateNetworkPeer("fd00::1"), "RFC1918 and ULA peers are private");
  ok(!isPrivateNetworkPeer("8.8.8.8") && !isPrivateNetworkPeer("172.32.0.1") && !isPrivateNetworkPeer("2001:db8::1") && !isPrivateNetworkPeer(undefined), "public peers are not");

  // --- 8. caller token hygiene ----------------------------------------------------
  {
    const leftovers = (await readdir(tmp)).filter((f) => f.endsWith(".env"));
    ok(leftovers.length === 0, "injected token files are deleted after reading");
    ok(!logs.some((l) => l.includes(CALLER_TOKEN)), "the caller token never reaches the logs");
    let threw = null;
    try {
      await createCallerTokenSource({ baseUrl: CORE_URL, env: { ...env, MNEMOSYNE_CALLER_TOKEN_TAGS: "provider=pantheon,kind=operator-token" } }).token();
    } catch (e) {
      threw = e;
    }
    ok(threw instanceof CallerTokenError && /operator token/.test(threw.message), "an operator-token selector is refused");
    const injects = core.injects;
    threw = null;
    try {
      await createCallerTokenSource({ baseUrl: CORE_URL, env: { PANTHEON_SECRETS_SHARED_DIR: path.join(tmp, "missing-dir") } }).token();
    } catch (e) {
      threw = e;
    }
    ok(threw instanceof CallerTokenError && core.injects === injects + 1 && !threw.message.includes(CALLER_TOKEN), "a failed inject throws CallerTokenError without the token");
  }
} finally {
  await new Promise((r) => coreServer.close(r));
  await rm(tmp, { recursive: true, force: true });
}

if (fails) {
  console.error(`\n${fails} check(s) failed`);
  process.exit(1);
}
console.log("\nrelease-memory: all checks passed");

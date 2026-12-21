// spaces.mjs (test): PANT-3186 / pp-01. A space per install with its own keys
// and levels; a space key reaches nothing else.
//
// 1. Admin token creates spaces and keys; the key is returned once and only
//    its sha256 is on disk (every byte of every file under the home is
//    searched for the key); the space dir and the root are 0700.
// 2. A key of space A gets 403 on every pre-existing route, the same as no
//    token, and no handler runs; also on an install with no tokens at all,
//    where a bare loopback call would be served.
// 3. A key of space A on /spaces/B/whoami gets 404 and the body names
//    neither B's id nor its name; the body is identical to an unknown space.
// 4. A key of space A on its own whoami gets its grant; on the admin routes
//    it gets 403.
// 5. A revoked key gets 401 on its own whoami; an unknown mnsk_ key too.
// 6. MNEMOSYNE_HOST=0.0.0.0 and no admin token: POST /spaces is refused
//    (403) for every caller, the API token included.
//
// No Qdrant, swarm-memory or config.toml: engine calls are stubs that record
// whether they ran.
//
// Usage: node test/spaces.mjs
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMnemosyneServer } from "../src/server.mjs";
import { localPeerCheck } from "../src/api-auth.mjs";
import { parseSpacesPath, sha256Hex, spacesRoot } from "../src/spaces.mjs";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

const API_TOKEN = "pant-3186-api-token";
const ADMIN_TOKEN = "pant-3186-admin-token";
const SCOPES = { top: "claude_knowledge" };

const tmp = await mkdtemp(path.join(tmpdir(), "mnemosyne-spaces-"));

async function withServer(opts, fn) {
  const calls = [];
  const stub = (name, value) => async (...args) => {
    calls.push(name);
    return value;
  };
  const host = opts.host || "127.0.0.1";
  const server = createMnemosyneServer({
    apiToken: opts.apiToken || "",
    adminToken: opts.adminToken || "",
    openRemember: false,
    host,
    isLocalPeer: localPeerCheck(host),
    spacesRoot: opts.root,
    reindexRoots: [tmp],
    repoScopes: new Map(),
    health: stub("health", { ok: true }),
    scopeMap: async () => ({ scopes: SCOPES }),
    scopes: stub("scopes", { scopes: SCOPES }),
    listCollections: async () => ({ names: Object.values(SCOPES), points: {} }),
    collectionExists: null,
    resetScopeMapCache: () => calls.push("resetScopeMapCache"),
    recall: stub("recall", { total_hits: 0, scopes: [] }),
    grep: stub("grep", { total_hits: 0, scopes: [] }),
    remember: stub("remember", { remembered: true, file: "n.md", chunks_upserted: 1 }),
    addLane: stub("addLane", { ok: true }),
    reindex: stub("reindex", { ok: true }),
    reindexPaths: stub("reindexPaths", { ok: true }),
    createCollectionAndScope: stub("createCollection", { ok: true }),
    loadClientApi: async () => {
      calls.push("clientApi");
      return async (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      };
    },
    pantheonClient: null,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(url, calls);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function call(url, method, route, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(url + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, text, json };
}

async function allFiles(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await allFiles(p)));
    else out.push(p);
  }
  return out;
}

// Every route that existed before spaces, with a method it answers to.
const PRE_EXISTING = [
  ["POST", "/recall", { query: "q", scope: "top" }],
  ["GET", "/search?q=x&scope=top"],
  ["POST", "/grep", { query: "q", scope: "top" }],
  ["POST", "/remember", { text: "t", scope: "top" }],
  ["POST", "/ingest", { scope: "top", docs: [{ path: "a.md", text: "t" }] }],
  ["GET", "/note?source=x"],
  ["GET", "/notes/x"],
  ["GET", "/graph/stats"],
  ["GET", "/graph/edges"],
  ["GET", "/graph/impact/x"],
  ["GET", "/graph/deps/x"],
  ["GET", "/client/health"],
  ["POST", "/client/recall", { query: "q" }],
  ["GET", "/scopes"],
  ["GET", "/config"],
  ["GET", "/metrics"],
  ["GET", "/"],
  ["POST", "/lanes", { name: "x", collection: "x" }],
  ["POST", "/collections", { scope: "top" }],
  ["POST", "/index", { collection: "x", paths: [] }],
  ["POST", "/cache/refresh"],
  ["POST", "/reindex", { scope: "top" }],
  ["GET", "/reindex"],
  ["POST", "/events/repo-merged", { repo: "x", ref: "y" }],
  ["GET", "/SPACES/x/whoami"],
];

try {
  // --- 0. unit -------------------------------------------------------------------
  ok(spacesRoot({ MNEMOSYNE_HOME: "/srv/m" }) === "/srv/m/spaces", "spaces live under MNEMOSYNE_HOME/spaces");
  ok(parseSpacesPath("/spacesX") === null && parseSpacesPath("/scopes") === null, "only /spaces and /spaces/... are space paths");
  ok(parseSpacesPath("/spaces").admin && parseSpacesPath("/spaces/").admin, "/spaces is an admin route");
  ok(parseSpacesPath("/spaces/sp_1/keys/k").admin && !parseSpacesPath("/spaces/sp_1/whoami").admin, "keys are admin, whoami is not");

  const home = path.join(tmp, "home");
  const root = path.join(home, "spaces");
  let A, B, keyA, keyA2, keyB;

  await withServer({ apiToken: API_TOKEN, adminToken: ADMIN_TOKEN, root }, async (url, calls) => {
    // --- 1. admin creates spaces and keys -----------------------------------------
    const a = await call(url, "POST", "/spaces", { token: ADMIN_TOKEN, body: { name: "Cardea install alpha" } });
    const b = await call(url, "POST", "/spaces", { token: ADMIN_TOKEN, body: { name: "Cardea install bravo" } });
    ok(a.status === 201 && /^sp_/.test(a.json?.id), `admin: POST /spaces -> 201 with an id (got ${a.status})`);
    ok(b.status === 201 && b.json.id !== a.json.id, "admin: a second space gets its own id");
    A = a.json.id;
    B = b.json.id;
    const st = await stat(path.join(root, A));
    ok(st.isDirectory() && (st.mode & 0o777) === 0o700, `space dir is 0700 (got ${(st.mode & 0o777).toString(8)})`);
    ok(((await stat(root)).mode & 0o777) === 0o700, "spaces root is 0700");

    const k = await call(url, "POST", `/spaces/${A}/keys`, {
      token: ADMIN_TOKEN,
      body: { label: "front desk", read_levels: ["public", "staff"], write_levels: ["public"] },
    });
    ok(k.status === 201 && k.json?.key?.startsWith("mnsk_") && /^key_/.test(k.json.key_id), `admin: POST /spaces/A/keys -> 201 with key (got ${k.status})`);
    keyA = k.json.key;
    keyA2 = (await call(url, "POST", `/spaces/${A}/keys`, { token: ADMIN_TOKEN, body: { label: "second" } })).json.key;
    keyB = (await call(url, "POST", `/spaces/${B}/keys`, { token: ADMIN_TOKEN, body: { label: "b", read_levels: ["x"] } })).json.key;

    const bad = await call(url, "POST", `/spaces/${A}/keys`, { token: ADMIN_TOKEN, body: { read_levels: ["no spaces"] } });
    ok(bad.status === 400, `admin: a malformed level id -> 400 (got ${bad.status})`);
    const noName = await call(url, "POST", "/spaces", { token: ADMIN_TOKEN, body: {} });
    ok(noName.status === 400, `admin: POST /spaces without a name -> 400 (got ${noName.status})`);

    const list = await call(url, "GET", "/spaces", { token: ADMIN_TOKEN });
    ok(list.status === 200 && list.json.spaces.length === 2, "admin: GET /spaces lists both spaces");
    ok(!list.text.includes(keyA) && !list.text.includes(sha256Hex(keyA)), "admin: GET /spaces shows neither a key nor its hash");
    const keys = await call(url, "GET", `/spaces/${A}/keys`, { token: ADMIN_TOKEN });
    ok(keys.status === 200 && keys.json.keys.length === 2 && !keys.text.includes(keyA), "admin: GET /spaces/A/keys lists ids, never the key");

    // Only the sha256 is on disk.
    const files = await allFiles(home);
    let leaked = [];
    let hashFound = false;
    for (const f of files) {
      const bytes = await readFile(f);
      for (const key of [keyA, keyA2, keyB]) {
        if (bytes.includes(Buffer.from(key)) || bytes.includes(Buffer.from(key, "utf16le"))) leaked.push(f);
      }
      if (bytes.includes(Buffer.from(sha256Hex(keyA)))) hashFound = true;
    }
    ok(files.length > 0 && leaked.length === 0, `no file under the home holds a key (${files.length} files; leaks: ${leaked.join(", ") || "none"})`);
    ok(hashFound, "the key's sha256 is what is stored");
    const reg = await stat(path.join(root, "registry.json"));
    ok((reg.mode & 0o777) === 0o600, `registry.json is 0600 (got ${(reg.mode & 0o777).toString(8)})`);

    // --- 2. a space key on every pre-existing route: 403, nothing runs ----------------
    calls.length = 0;
    for (const [method, route, body] of PRE_EXISTING) {
      const r = await call(url, method, route, { token: keyA, body });
      ok(r.status === 403, `key of A: ${method} ${route} -> 403 (got ${r.status})`);
    }
    ok(calls.length === 0, `key of A: no pre-existing handler ran (calls: ${JSON.stringify(calls)})`);

    // --- 3. key of A on space B: 404, B not named -----------------------------------
    const cross = await call(url, "GET", `/spaces/${B}/whoami`, { token: keyA });
    ok(cross.status === 404, `key of A: GET /spaces/B/whoami -> 404 (got ${cross.status})`);
    ok(!cross.text.includes(B) && !cross.text.includes("bravo"), `key of A: the 404 names neither B's id nor its name (${cross.text})`);
    const unknown = await call(url, "GET", "/spaces/sp_0000000000000000/whoami", { token: keyA });
    ok(unknown.status === 404 && unknown.text === cross.text, "key of A: B and a space that does not exist answer the same");
    for (const [m, r] of [["POST", `/spaces/${B}/keys`], ["DELETE", `/spaces/${B}/keys/x`], ["GET", `/spaces/${B}/anything`]]) {
      const x = await call(url, m, r, { token: keyA, body: m === "POST" ? {} : undefined });
      ok(x.status === 404 && !x.text.includes(B), `key of A: ${m} /spaces/B/... -> 404 (got ${x.status})`);
    }

    // --- 4. key of A on its own space ------------------------------------------------
    const me = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA });
    ok(me.status === 200 && me.json.space === A, `key of A: GET /spaces/A/whoami -> 200 (got ${me.status})`);
    ok(
      JSON.stringify(me.json.read_levels) === '["public","staff"]' && JSON.stringify(me.json.write_levels) === '["public"]',
      `key of A: whoami returns its levels (${me.text})`
    );
    ok(!me.text.includes(keyA) && !me.text.includes(sha256Hex(keyA)), "whoami shows neither the key nor its hash");
    for (const [m, r, body] of [
      ["POST", "/spaces", { name: "x" }],
      ["GET", "/spaces"],
      ["POST", `/spaces/${A}/keys`, {}],
      ["GET", `/spaces/${A}/keys`],
      ["DELETE", `/spaces/${A}/keys/x`],
    ]) {
      const x = await call(url, m, r, { token: keyA, body });
      ok(x.status === 403 || (r === "/spaces" && x.status === 404), `key of A: ${m} ${r.replace(A, "A")} -> refused (got ${x.status})`);
    }
    const bMe = await call(url, "GET", `/spaces/${B}/whoami`, { token: keyB });
    ok(bMe.status === 200 && bMe.json.space === B, "key of B: its own whoami still works");

    // Operator-side gates on /spaces.
    for (const [label, token] of [["no token", undefined], ["the API token", API_TOKEN], ["a wrong token", "nope"]]) {
      const x = await call(url, "POST", "/spaces", { token, body: { name: "x" } });
      ok(x.status === 401, `${label}: POST /spaces -> 401 (got ${x.status})`);
    }
    const adminWho = await call(url, "GET", `/spaces/${A}/whoami`, { token: ADMIN_TOKEN });
    ok(adminWho.status === 200 && adminWho.json.admin === true, "admin: whoami on a space -> the operator grant");

    // --- 5. revoke ----------------------------------------------------------------
    const kid = keys.json.keys[0].key_id;
    const rev = await call(url, "DELETE", `/spaces/${A}/keys/${kid}`, { token: ADMIN_TOKEN });
    ok(rev.status === 200 && rev.json.revoked === true, `admin: DELETE /spaces/A/keys/:key_id -> 200 (got ${rev.status})`);
    const gone = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA });
    ok(gone.status === 401 || gone.status === 403, `revoked key: GET /spaces/A/whoami -> 401/403 (got ${gone.status})`);
    const again = await call(url, "DELETE", `/spaces/${A}/keys/${kid}`, { token: ADMIN_TOKEN });
    ok(again.status === 404, `admin: revoking it twice -> 404 (got ${again.status})`);
    const other = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA2 });
    ok(other.status === 200, "the space's other key still works after one is revoked");
  });

  // A restarted server reads the registry from disk: the revoked key stays revoked.
  await withServer({ apiToken: API_TOKEN, adminToken: ADMIN_TOKEN, root }, async (url) => {
    const r1 = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA });
    const r2 = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA2 });
    ok((r1.status === 401 || r1.status === 403) && r2.status === 200, `after restart: revoked key refused (${r1.status}), live key served (${r2.status})`);
  });

  // An install with no tokens at all, bound to loopback: a bare loopback call
  // is served, but a space key still reaches nothing outside its space.
  await withServer({ root }, async (url, calls) => {
    calls.length = 0;
    for (const [method, route, body] of PRE_EXISTING) {
      const r = await call(url, method, route, { token: keyA2, body });
      ok(r.status === 403, `no tokens configured, key of A: ${method} ${route} -> 403 (got ${r.status})`);
    }
    ok(calls.length === 0, `no tokens configured: no pre-existing handler ran for a space key (calls: ${JSON.stringify(calls)})`);
    const graph = await call(url, "GET", `/spaces/${A}/links`);
    ok(graph.status === 403, "whole graph requires an admin token even on loopback");
    const revoked = await call(url, "GET", `/spaces/${A}/whoami`, { token: keyA });
    ok(revoked.status === 401, `no tokens configured: revoked key on its whoami -> 401, not the loopback operator (got ${revoked.status})`);
    const forged = await call(url, "GET", `/spaces/${A}/whoami`, { token: "mnsk_forged" });
    ok(forged.status === 401, `no tokens configured: an unknown mnsk_ key -> 401 (got ${forged.status})`);
    const cross = await call(url, "GET", `/spaces/${B}/whoami`, { token: keyA2 });
    ok(cross.status === 404 && !cross.text.includes(B), "no tokens configured: key of A on B -> 404");
  });

  // --- 6. MNEMOSYNE_HOST=0.0.0.0 and no admin token: fail closed ---------------------
  for (const apiToken of ["", API_TOKEN]) {
    await withServer({ host: "0.0.0.0", apiToken, root }, async (url) => {
      for (const [label, token] of [["no token", undefined], ["the API token", apiToken || undefined], ["a space key", keyA2]]) {
        const x = await call(url, "POST", "/spaces", { token, body: { name: "x" } });
        ok(x.status === 403 || (label === "no token" && x.status === 401), `0.0.0.0, no admin token, API token ${apiToken ? "set" : "unset"}, ${label}: POST /spaces refused (got ${x.status})`);
      }
      const keysCall = await call(url, "POST", `/spaces/${A}/keys`, { token: apiToken || undefined, body: {} });
      ok(keysCall.status === 403 || keysCall.status === 401, `0.0.0.0, no admin token: POST /spaces/A/keys refused (got ${keysCall.status})`);
    });
  }
  const after = JSON.parse(await readFile(path.join(root, "registry.json"), "utf8"));
  ok(after.spaces.length === 2, "no space was created by a refused call");
} finally {
  await rm(tmp, { recursive: true, force: true });
}

if (fails) {
  console.error(`\n${fails} check(s) failed`);
  process.exit(1);
}
console.log("\nspaces: all checks passed");

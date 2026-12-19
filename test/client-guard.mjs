// client-guard.mjs — PANT-2069: Firefly Events memory never lands in `top`.
//
// Covers src/client-guard.mjs's marker detection, POST /remember's reroute
// (and 422 when the client scope isn't registered), POST /ingest's refusal,
// and the hooks' scope resolution. Nothing touches Qdrant or swarm-memory:
// scopeMap/remember/grep are in-memory stubs and the server runs in-process.
//
// Usage: node test/client-guard.mjs
import { createMnemosyneServer } from "../src/server.mjs";
import { detectClientMarker, guardSharedScopeWrite, isClientScope } from "../src/client-guard.mjs";

for (const k of ["MNEMOSYNE_SCOPE", "MNEMOSYNE_ROLE", "MNEMOSYNE_TARGET_REPO", "MNEMOSYNE_CWD"]) delete process.env[k];
const { resolveScope } = await import("../hooks/lib/scope.mjs");

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

const FFE_TASK_CWD = "/home/node/multica_workspaces/client-demo-14871c468817/ffe-1040-dbd868ef1161/workdir";
const PANT_TASK_CWD = "/home/node/multica_workspaces/demo-workspace-5b09125b12b4/pant-2069-51a74a0ab10f/workdir";

// --- detectClientMarker -------------------------------------------------------
{
  const d = (input) => detectClientMarker(input);
  ok(d({ text: "STATUS: in-progress\nTICKET: FFE-1509\n\nAdded brand terms." })?.scope === "firefly-events", "post-remember's TICKET: FFE-n stamp is a client marker");
  ok(d({ text: "FFE-2414: hashtag vocabulary lives in the brand table" })?.client === "firefly-events", "an FFE ref with no PANT ref is a client marker");
  ok(d({ text: "PANT-2069 moves FFE-1509 notes out of top" }) === null, "Pantheon work that mentions an FFE ref stays Pantheon's");
  ok(d({ text: "see https://github.com/firefly-events/flayr/pull/9" }) !== null, "a github.com/firefly-events/ URL is a client marker");
  ok(d({ tag: "FFE-719-reviewed" }) !== null, "tag ffe-* is a client marker");
  ok(d({ sourceRef: { branch: "ffe-431-brand-terms-vocabulary" } }) !== null, "branch ffe-<n>-* is a client marker");
  ok(d({ sourceRef: { branch: "feat/FFE-12" } }) !== null, "branch feat/ffe-<n> is a client marker");
  ok(d({ cwd: FFE_TASK_CWD }) !== null, "a Multica FFE task dir is a client marker");
  ok(d({ cwd: "/repos/firefly-events/flayr" }) !== null, "a flayr checkout is a client marker");
  ok(d({ repo: "firefly-events/venues" }) !== null, "a firefly-events repo slug is a client marker");
  ok(d({ client: "firefly-events" }) !== null, "an explicit client field is a client marker");
  ok(d({ text: "Scope resolution fix for PANT-834", cwd: PANT_TASK_CWD, tag: "PANT-834-in-progress", sourceRef: { branch: "pant-834-x" } }) === null, "plain Pantheon work carries no marker");
  ok(d({ text: "FFEDBACK is not a ticket" }) === null, "FFE without a ticket number is not a marker");
  ok(isClientScope("firefly-events") && isClientScope("firefly-events--flayr") && !isClientScope("top") && !isClientScope("pantheon-v2"), "isClientScope knows client and client-repo scopes");
}

// --- guardSharedScopeWrite ----------------------------------------------------
{
  const withFfe = async () => ({ scopes: { top: "top", "firefly-events": "client_firefly_events" } });
  const withoutFfe = async () => ({ scopes: { top: "top" } });
  const g1 = await guardSharedScopeWrite({ scope: "top", text: "TICKET: FFE-1\n\nx" }, withFfe);
  ok(g1.scope === "firefly-events" && g1.rerouted?.from === "top", "a client write to top is rerouted to firefly-events");
  const g2 = await guardSharedScopeWrite({ scope: "pantheon-v2", text: "TICKET: FFE-1\n\nx" }, withFfe);
  ok(g2.scope === "pantheon-v2" && !g2.rerouted, "writes to other scopes pass through untouched");
  const g3 = await guardSharedScopeWrite({ scope: "top", text: "PANT-1 note" }, withFfe);
  ok(g3.scope === "top" && !g3.rerouted, "a Pantheon write to top still lands in top");
  let err;
  try {
    await guardSharedScopeWrite({ scope: "top", text: "TICKET: FFE-1\n\nx" }, withoutFfe);
  } catch (e) {
    err = e;
  }
  ok(err?.status === 422, "a client write to top is a 422 when firefly-events isn't registered");
}

// --- POST /remember and /ingest -----------------------------------------------
function makeEngine(scopes) {
  const store = [];
  return {
    store,
    scopeMap: async () => ({ scopes }),
    remember: async (text, scope, opts) => {
      if (!scopes[scope]) throw Object.assign(new Error(`unknown scope '${scope}'`), { status: 400 });
      store.push({ text, scope, opts });
      return { remembered: true, scope, collection: scopes[scope], file: `/notes/${store.length}.md`, chunks_upserted: 1 };
    },
    grep: async () => ({ total_hits: 0, scopes: [] }),
  };
}

async function withServer(engine, fn) {
  const server = createMnemosyneServer({
    scopeMap: engine.scopeMap,
    remember: engine.remember,
    grep: engine.grep,
    adminToken: "",
    apiToken: "",
    collectionExists: null,
    listCollections: async () => ({ names: [], points: {} }),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => {
    const r = await fetch(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  try {
    await fn(post);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const provenance = { status: "confirmed", source_ref: { branch: "ffe-1509-brand-terms" } };

{
  const engine = makeEngine({ top: "top", "firefly-events": "client_firefly_events" });
  await withServer(engine, async (post) => {
    const r = await post("/remember", { text: "TICKET: FFE-1509\n\nBrand terms live in brand_terms.", scope: "top", tag: "FFE-1509-in-progress", ...provenance });
    ok(r.status === 200 && r.body.scope === "firefly-events", "POST /remember: an FFE write aimed at top lands in firefly-events");
    ok(r.body.rerouted?.from === "top" && r.body.rerouted?.to === "firefly-events", "POST /remember: the response says it was rerouted");
    ok(engine.store.length === 1 && engine.store[0].scope === "firefly-events", "POST /remember: nothing was written to top");

    const p = await post("/remember", { text: "PANT-2069 guard landed", scope: "top", status: "confirmed", source_ref: { branch: "pant-2069-x" } });
    ok(p.status === 200 && p.body.scope === "top" && !p.body.rerouted, "POST /remember: a Pantheon write to top still lands in top");

    const ing = await post("/ingest", { scope: "top", docs: [{ path: "notes/ffe.md", text: "FFE-719 runbook" }] });
    ok(ing.status === 422 && /firefly-events/.test(ing.body.error), "POST /ingest: a client doc aimed at top is refused (422)");
    const ingOk = await post("/ingest", { scope: "top", docs: [{ path: "notes/pant.md", text: "PANT-1 runbook" }] });
    ok(ingOk.status === 200 && ingOk.body.ok === true, "POST /ingest: a Pantheon doc into top still works");
  });
}

{
  const engine = makeEngine({ top: "top" });
  await withServer(engine, async (post) => {
    const r = await post("/remember", { text: "TICKET: FFE-1509\n\nx", scope: "top", ...provenance });
    ok(r.status === 422 && engine.store.length === 0, "POST /remember: 422 and no write when firefly-events isn't registered");
  });
}

// --- hooks: scope resolution --------------------------------------------------
{
  ok(resolveScope({ cwd: FFE_TASK_CWD }).scope === "firefly-events", "hook: an FFE Multica task dir resolves to firefly-events, not top");
  ok(resolveScope({ cwd: "/somewhere/workdir", ticket: "FFE-1509" }).scope === "firefly-events", "hook: an FFE ticket resolves to firefly-events");
  ok(resolveScope({ target_repo: "firefly-events/flayr" }).scope === "firefly-events", "hook: target_repo firefly-events/flayr resolves to firefly-events");
  ok(resolveScope({ cwd: PANT_TASK_CWD }).scope === "top", "hook: Pantheon work still defaults to top");
}

if (fails) {
  console.log(`\n${fails} failure(s)`);
  process.exit(1);
}
console.log("\nall client-guard checks passed");

// move-client-points.mjs — PANT-2069's one-off move of Firefly Events points
// out of `top`, run against an in-memory fake Qdrant (no network).
//
// Usage: node test/move-client-points.mjs
import { findCandidates, noteTag, parseArgs, qdrantUrlFromToml, run } from "../bin/mnemosyne-move-client-points.mjs";

let fails = 0;
const ok = (c, m) => {
  console.log(`${c ? "  PASS" : "  FAIL"}  ${m}`);
  if (!c) fails++;
};

function fakeQdrant(collections, { breakRetrieve = false } = {}) {
  const calls = [];
  const coll = (c) => {
    if (!collections[c]) throw new Error(`no collection ${c}`);
    return collections[c];
  };
  return {
    calls,
    info: async (c) => ({ config: { params: { vectors: coll(c).vectors } } }),
    scroll: async (c, body) => {
      const all = [...coll(c).points.values()].filter((p) => {
        const m = body.filter?.must?.[0];
        return !m || p.payload?.[m.key] === m.match.value;
      });
      const start = body.offset || 0;
      const page = all.slice(start, start + body.limit);
      return { points: structuredClone(page), next_page_offset: start + body.limit < all.length ? start + body.limit : null };
    },
    retrieve: async (c, ids) => (breakRetrieve ? [] : ids.map((id) => coll(c).points.get(String(id))).filter(Boolean).map((p) => structuredClone(p))),
    upsert: async (c, points) => {
      calls.push(["upsert", c, points.map((p) => p.id)]);
      for (const p of points) coll(c).points.set(String(p.id), structuredClone(p));
    },
    delete: async (c, ids) => {
      calls.push(["delete", c, ids]);
      for (const id of ids) coll(c).points.delete(String(id));
    },
  };
}

const vec = [0.1, 0.2, 0.3];
const point = (id, text, file, extra = {}) => ({ id, vector: vec, payload: { text, full_path: file, source: file, ...extra } });
const FFE_FILE = "/notes/2026-11-30T10-00-00-000Z-FFE-1509-in-progress-0a1b2c3d.md";
const LONG_FFE_FILE = "/notes/2026-11-30T11-00-00-000Z-misc-1a2b3c4d.md";
const PANT_FILE = "/notes/2026-11-30T12-00-00-000Z-PANT-834-in-progress-2b3c4d5e.md";
const MIXED_FILE = "/notes/2026-11-30T13-00-00-000Z-PANT-2069-confirmed-3c4d5e6f.md";

function world() {
  const top = new Map();
  for (const p of [
    point(1, "STATUS: in-progress\nTICKET: FFE-1509\n\nBrand terms live in brand_terms.", FFE_FILE),
    point(2, "second chunk of the same note, no ref here", FFE_FILE),
    point(3, "intro chunk of a long note", LONG_FFE_FILE),
    point(4, "see https://github.com/firefly-events/flayr/pull/9", LONG_FFE_FILE),
    point(5, "STATUS: in-progress\nTICKET: PANT-834\n\nScope resolution fix", PANT_FILE),
    point(6, "PANT-2069 moves FFE-1509 notes out of top", MIXED_FILE),
  ]) top.set(String(p.id), p);
  return {
    top: { vectors: { size: 3, distance: "Cosine" }, points: top },
    client_firefly_events: { vectors: { size: 3, distance: "Cosine" }, points: new Map() },
  };
}
const scopes = { top: "top", "firefly-events": "client_firefly_events" };
const quiet = () => {};

ok(noteTag(FFE_FILE) === "FFE-1509-in-progress", "noteTag reads the tag out of a remember() note filename");
ok(parseArgs([]).apply === false, "dry run is the default");
ok(parseArgs(["--apply"]).apply === true, "--apply turns the move on");

{
  const files = findCandidates([...world().top.points.values()], "firefly-events");
  const names = files.map((f) => f.file).sort();
  ok(names.length === 2 && names.includes(FFE_FILE) && names.includes(LONG_FFE_FILE), "candidates: the two FFE notes, not the Pantheon ones");
  ok(files.find((f) => f.file === LONG_FFE_FILE).points.length === 2, "candidates: every chunk of a marked note moves with it");
}

{
  const w = world();
  const q = fakeQdrant(w);
  const r = await run(parseArgs([]), { q, scopes, log: quiet });
  ok(r.mode === "dry-run" && r.candidates.points === 4 && r.candidates.files === 2, "dry run reports 2 files / 4 points");
  ok(q.calls.length === 0 && w.top.points.size === 6, "dry run writes and deletes nothing");
}

{
  const w = world();
  const q = fakeQdrant(w);
  const r = await run(parseArgs(["--apply"]), { q, scopes, log: quiet, now: () => "2026-12-07T00:00:00Z" });
  ok(r.moved.points === 4 && r.failed.length === 0, "apply moves all 4 points");
  ok([...w.top.points.keys()].sort().join(",") === "5,6", "apply leaves only the Pantheon points in top");
  const copy = w.client_firefly_events.points.get("1");
  ok(copy?.payload.text.includes("TICKET: FFE-1509") && copy.payload.full_path === FFE_FILE, "copy keeps text and provenance");
  ok(copy?.payload.migrated_from?.scope === "top" && copy.payload.migrated_from.point_id === 1, "copy records where it came from");
  ok(copy?.vector.length === 3, "copy keeps the vector");
  const firstDelete = q.calls.findIndex((c) => c[0] === "delete");
  const firstUpsert = q.calls.findIndex((c) => c[0] === "upsert");
  ok(firstUpsert >= 0 && firstUpsert < firstDelete, "copy happens before delete");

  const again = await run(parseArgs(["--apply"]), { q, scopes, log: quiet });
  ok(again.candidates.points === 0 && again.moved.points === 0, "a second run finds nothing left to move (idempotent)");
}

{
  const w = world();
  const q = fakeQdrant(w, { breakRetrieve: true });
  const r = await run(parseArgs(["--apply"]), { q, scopes, log: quiet });
  ok(r.failed.length === 2 && w.top.points.size === 6, "a copy that can't be read back is never deleted from top");
  ok(!q.calls.some((c) => c[0] === "delete"), "no delete call at all when verification fails");
}

{
  const w = world();
  w.client_firefly_events.vectors = { size: 768, distance: "Cosine" };
  let err;
  try {
    await run(parseArgs(["--apply"]), { q: fakeQdrant(w), scopes, log: quiet });
  } catch (e) {
    err = e;
  }
  ok(/vector config differs/.test(err?.message || ""), "refuses to move when the vector configs differ");
}

{
  let err;
  try {
    await run(parseArgs([]), { q: fakeQdrant(world()), scopes: { top: "top" }, log: quiet });
  } catch (e) {
    err = e;
  }
  ok(/not registered/.test(err?.message || ""), "refuses when firefly-events has no collection");
}

{
  // `top` living in the shared fallback collection: only top's points are scanned
  // and the copy's scope tag is rewritten.
  const w = world();
  for (const p of w.top.points.values()) p.payload.project_scope = "top";
  w.top.points.set("99", point(99, "TICKET: FFE-1\n\nanother lane", "/x/ffe.md", { project_scope: "other" }));
  const q = fakeQdrant(w);
  const r = await run(parseArgs(["--apply"]), { q, scopes, fallbackCollection: "top", log: quiet });
  ok(r.from.points_scanned === 6 && w.top.points.has("99"), "shared source: only points tagged with the source scope are touched");
  ok(w.client_firefly_events.points.get("1")?.payload.project_scope === "firefly-events", "copy's project_scope names firefly-events");
}

{
  // example-host's config.toml mentions "[qdrant]" in a comment above the real table.
  const toml = [
    "# [qdrant]/[embedder] here are documentation/defaults only",
    "",
    "[qdrant]",
    'url = "https://q.example:6333"',
    'api_key = "k"',
    "",
    "[embedder]",
    'url = "http://127.0.0.1:11434"',
  ].join("\n");
  ok(qdrantUrlFromToml(toml) === "https://q.example:6333", "config: [qdrant] url read from the real table, not a comment");
  ok(qdrantUrlFromToml("[qdrant]\nurl = 'https://last.example'") === "https://last.example", "config: [qdrant] as the last table");
  ok(qdrantUrlFromToml("# [qdrant]\n[embedder]\nurl = 'x'") === "", "config: no [qdrant] table gives no url");
}

if (fails) {
  console.log(`\n${fails} failure(s)`);
  process.exit(1);
}
console.log("\nall move-client-points checks passed");

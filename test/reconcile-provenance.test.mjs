import test from "node:test";
import assert from "node:assert/strict";
import { indexedNoteNames } from "../src/reconcile-provenance.mjs";

test("reads beyond the first page and recognizes migrated and legacy notes by provenance", async () => {
  const calls = [];
  const client = { scroll: async (collection, body) => {
    calls.push([collection, body]);
    assert.deepEqual(body.with_payload, ["source", "full_path"]);
    assert.equal(body.with_vector, false);
    if (collection === "top") return { points: [], next_page_offset: null };
    if (!body.offset) return {
      points: Array.from({ length: 500 }, (_, i) => ({ payload: { source: `other-${i}.md` } })),
      next_page_offset: "next",
    };
    return { points: [{ payload: { full_path: "/notes/migrated.md" } }, { payload: { source: "legacy.md" } }], next_page_offset: null };
  } };
  const names = await indexedNoteNames(["top", "client", "client"], { client });
  assert.equal(names.has("migrated.md"), true);
  assert.equal(names.has("legacy.md"), true);
  assert.equal(names.has("missing.md"), false);
  assert.equal(calls.length, 3);
});

test("a failed later page does not publish a partial inventory", async () => {
  let calls = 0;
  const client = { scroll: async () => {
    if (++calls === 1) return { points: [{ payload: { source: "present.md" } }], next_page_offset: 42 };
    throw new Error("unreachable");
  } };
  await assert.rejects(indexedNoteNames(["notes"], { client }), /unreachable/);
});

test("rejects malformed pages and repeated pagination cursors", async () => {
  await assert.rejects(indexedNoteNames(["notes"], { client: { scroll: async () => ({}) } }), /invalid provenance/);
  await assert.rejects(indexedNoteNames(["notes"], { client: { scroll: async () => ({ points: [], next_page_offset: "same" }) } }), /repeated provenance/);
});

// Requires a local embedding provider. Use only a disposable Qdrant for the optional run.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSpaces } from "../src/spaces.mjs";
import { createMnemosyneServer } from "../src/server.mjs";

const vector_url = process.env.PEOPLE_TEST_QDRANT;
const root = mkdtempSync(path.join(tmpdir(), "people-live-"));
const spaces = createSpaces({ root });
const space = spaces.create({ name: "benchmark" }).id;
const { key } = spaces.addKey(space, { read_levels: ["public"], write_levels: ["public", "private"] });
const server = createMnemosyneServer({ spaces, people: { vector_url }, pantheonClient: null });
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  async function call(route, body) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/spaces/${space}/people/${route}`, {
      method: body ? "POST" : "DELETE", headers: { authorization: "Bearer " + key },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.ok(res.ok, JSON.stringify(data));
    return data;
  }
  const day = "2026-12-01";
  const chat = { day, started_at: day + "T12:00:00Z", level: "public", text: "the test print" };
  await call("second/conversations", chat);
  await call("first/conversations", { ...chat, level: "private" });
  for (let i = 1; i <= 38; i++) {
    await call("first/conversations", { ...chat, text: "Please book a table for dinner, reservation " + i });
  }
  await call("first/conversations", { ...chat, text: "printer proof" });
  const samples = [];
  for (let i = 0; i < 50; i++) {
    const start = performance.now();
    const { hits } = await call("first/search", { query: "the test print", mode: "meaning", hits: 5 });
    samples.push(performance.now() - start);
    assert.equal(hits[0].text, "printer proof");
    assert.ok(!hits.some(hit => hit.text === chat.text));
  }
  const p95 = samples.sort((a, b) => a - b)[47];
  console.log(vector_url ? "Qdrant" : "embedded", "40 conversations, 50 meaning requests, p95 ms", p95);
  const scroll = async person => {
    const res = await fetch(vector_url + "/collections/people_" + space + "/points/scroll", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ filter: { must: [{ key: "person", match: { value: person } }] }, limit: 100 }),
    });
    return (await res.json()).result.points.length;
  };
  if (vector_url) assert.equal(await scroll("first"), 40);
  const { layers } = await call("first");
  assert.deepEqual(layers.search, { words: 40, vectors: 40 });
  console.log("forget", layers);
  if (vector_url) {
    assert.equal(await scroll("first"), 0);
    assert.equal(await scroll("second"), 1);
    console.log("scroll first 40 -> 0, second 1");
  }
  await call("second");
  if (!vector_url) assert.ok(p95 < 300);
} finally {
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}

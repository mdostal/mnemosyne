import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { peopleVectors } from "../src/people-vectors.mjs";
import { createMnemosyneServer } from "../src/server.mjs";

const root = mkdtempSync(path.join(tmpdir(), "people-config-"));
const original = process.env;
const realFetch = globalThis.fetch;
let calls = 0;
const redirect = createServer((req, res) => {
  calls++;
  res.writeHead(307, { location: "/redirected" }).end();
});
try {
  const config = path.join(root, "config.toml");
  process.env = { ...original, SWARM_MEMORY_CONFIG: config, MNEMOSYNE_EMBEDDING_PROVIDER: "ollama",
    MNEMOSYNE_EMBEDDING_BASE_URL: "https://remote.example" };
  const cloud = '[people]\nvector_url = "https://example.cloud.qdrant.io"\n';
  writeFileSync(config, cloud);
  globalThis.fetch = () => { calls++; throw new Error("unexpected network"); };
  assert.throws(() => createMnemosyneServer(), /people.vector_url/);
  assert.equal(peopleVectors({}).embedder, null);
  for (const host of ["localhost.example", "127.0.0.1.example", "10.0.0.1@example.com", "172.32.0.1"]) {
    assert.throws(() => peopleVectors({ vector_url: "https://" + host, allow_remote_vectors: "true" }), /people.vector_url/);
  }
  writeFileSync(config, cloud + "allow_remote_vectors = true\n");
  assert.throws(() => peopleVectors(), /local embedding/);
  process.env.MNEMOSYNE_EMBEDDING_BASE_URL = "http://[::1]:11434";
  assert.equal(peopleVectors().endpoint, "https://example.cloud.qdrant.io");
  for (const host of ["10.2.3.4", "192.168.1.1", "172.31.0.1", "[fd00::1]"]) {
    assert.ok(peopleVectors({ vector_url: "http://" + host }).endpoint);
  }
  assert.equal(calls, 0);
  globalThis.fetch = realFetch;
  await new Promise(resolve => redirect.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + redirect.address().port;
  process.env.MNEMOSYNE_EMBEDDING_BASE_URL = url;
  const vectors = peopleVectors({ vector_url: url });
  await assert.rejects(vectors.embedder.embed(["example"]));
  await assert.rejects(vectors.forSpace("space").find("p", null, [1], 1));
  assert.equal(calls, 2);
  console.log("PASS people vector config: zero startup requests, literal opt-in, local embeddings, redirects blocked");
} finally {
  process.env = original;
  globalThis.fetch = realFetch;
  redirect.close();
  rmSync(root, { recursive: true, force: true });
}

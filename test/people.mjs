import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { appendFileSync, readFileSync, mkdtempSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSpaces } from "../src/spaces.mjs";
import { createMnemosyneServer } from "../src/server.mjs";

const root = mkdtempSync(path.join(tmpdir(), "people-"));
const spaces = createSpaces({ root });
const a = spaces.create({ name: "A" }).id;
const b = spaces.create({ name: "B" }).id;
const issue = (id, read_levels, write_levels) => spaces.addKey(id, { read_levels, write_levels }).key;
const full = issue(a, ["public", "private"], ["public", "private"]);
const limited = issue(a, ["public"], ["public"]);
const other = issue(b, ["private"], ["private"]);
let calls = 0;
function fail() {
  calls++;
  throw new Error("unexpected engine call");
}
const embedder = {
  id: "fixture",
  async embed(texts) {
    return texts.map(text => text.includes("unique-erasure-canary") ? [3, 4]
      : /printer proof|test print/.test(text) ? [1, 0] : [0, 1]);
  },
};
assert.throws(() => createMnemosyneServer({
  people: { vector_url: "https://example.cloud.qdrant.io" },
}), /people.vector_url/);
const server = createMnemosyneServer({
  peopleEmbedder: embedder, spaces, adminToken: "admin", apiToken: "api", pantheonClient: null,
  remember: fail, recall: fail, grep: fail, reindex: fail, reindexPaths: fail, listCollections: fail,
});
const log = console.log;
const serviceLog = path.join(root, "service.log");
const original = { log, warn: console.warn, error: console.error };
console.log = console.warn = console.error = (...args) => appendFileSync(serviceLog, args.join(" ") + "\n");
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  async function request(token, method, route, status, body, space = a, resource = "people/") {
    const url = `http://127.0.0.1:${server.address().port}/spaces/${space}/${resource}${route}`;
    const res = await fetch(url, {
      method, headers: token ? { authorization: "Bearer " + token } : {},
      body: JSON.stringify(body),
    });
    const data = await res.json();
    assert.equal(res.status, status, `${method} ${route} ${res.status} ${JSON.stringify(data)}`);
    return data;
  }
  const records = "p1/records";
  const record = records + "/hidden-key";
  const chats = "p1/conversations";
  const secret = { level: "private", value: [false, null, { name: "body-marker" }] };
  const visible = { level: "public", value: null };
  for (const [method, route] of [["GET", records], ["GET", record], ["PUT", record],
    ["DELETE", "p1"], ["DELETE", record], ["GET", chats], ["POST", chats], ["POST", "p1/search"]]) {
    await request(full, method, route, 404, undefined, b);
    await request(null, method, route, 401);
    await request("api", method, route, 401);
  }
  // Revoke after authentication, before the body has been consumed.
  const pending = spaces.addKey(a, { write_levels: ["private"] });
  const resolve = spaces.resolveKey;
  spaces.resolveKey = token => {
    const grant = resolve(token);
    if (token === pending.key) spaces.revokeKey(a, pending.key_id);
    return grant;
  };
  await request(pending.key, "PUT", record, 401, secret);
  spaces.resolveKey = resolve;
  await request(full, "GET", record, 404);
  await request(limited, "PUT", record, 403, secret);
  await request(full, "PUT", record, 200, secret);
  await request(other, "PUT", record, 200, { ...secret, value: "B" }, b);
  await request(limited, "GET", record, 404);
  await request(limited, "PUT", record, 403, visible);
  await request(limited, "DELETE", record, 403);
  assert.deepEqual(await request(full, "GET", record, 200), secret);
  await request(limited, "PUT", records + "/x", 200, visible);
  assert.deepEqual((await request(limited, "GET", records, 200)).records, [{ key: "x", ...visible }]);
  await request(full, "DELETE", record, 200);
  await request(full, "GET", record, 404);
  assert.equal((await request(other, "GET", record, 200, undefined, b)).value, "B");
  await request(full, "PUT", "person-marker/records/%E2%98%83", 200, secret);
  for (const bad of ["x%2Fy", "%00", "%ZZ", "a".repeat(129)]) {
    await request(full, "GET", bad + "/records", 400);
    await request(full, "GET", records + "/" + bad, 400);
  }
  const day = "2026-12-19";
  const chat = { day, started_at: day + "T12:00:00Z", text: "chat-marker", level: "private" };
  await request(limited, "POST", chats, 403, chat);
  await request(full, "POST", chats, 400, { ...chat, day: "2026-02-30" });
  await request(full, "POST", chats, 201, chat);
  await request(other, "POST", chats, 201, chat, b);
  await request(full, "POST", chats, 201, { ...chat, started_at: day + "T09:00:00Z", text: "early" });
  await request(full, "POST", chats, 201, { ...chat, day: "2026-12-20", text: "next" });
  const texts = async (token, query) =>
    (await request(token, "GET", chats + query, 200)).conversations.map(row => row.text);
  assert.deepEqual(await texts(full, "?day=" + day), ["early", "chat-marker"]);
  assert.deepEqual(await texts(full, "?from=" + day + "&to=2026-12-20"), ["early", "chat-marker", "next"]);
  assert.deepEqual(await texts(full, "?from=2026-12-20"), ["next"]);
  assert.deepEqual(await texts(limited, ""), []);
  await request(full, "GET", chats + "?from=2026-12-20&to=" + day, 400);
  assert.deepEqual((await request(full, "GET", "p2/conversations", 200)).conversations, []);
  await request(full, "GET", chats + "?day=query-marker", 400);

  for (const id of [a, b]) assert.deepEqual(readdirSync(spaces.dirOf(id)), ["people.sqlite"]);
  const search = (token, query, mode = "words", hits = 10) =>
    request(token, "POST", "p1/search", 200, { query, mode, hits }).then(data => data.hits);
  await request(full, "POST", "p1/search", 400, { query: "x", mode: "invalid" });
  await request(full, "POST", "p2/conversations", 201, { ...chat, text: "printer proof other" });
  await request(full, "POST", chats, 201, { ...chat, level: "public", text: "printer proof" });
  assert.deepEqual((await search(limited, "printer")).map(hit => hit.text), ["printer proof"]);
  assert.equal((await search(full, "the test print", "meaning", 1))[0].text, "printer proof");
  assert.equal((await search(limited, "chat-marker", "both")).length, 2);
  await request(full, "PUT", record, 200, { level: "public", value: "printer" });
  assert.equal((await search(limited, "printer")).length, 2);
  await request(full, "PUT", record, 200, secret);
  assert.equal((await search(limited, "printer")).length, 1);
  assert.equal((await search(limited, "body")).length, 0);
  assert.equal((await search(full, "body"))[0].key, "hidden-key");
  await request(full, "DELETE", record, 200);
  assert.equal((await search(full, "body")).length, 0);
  log("PASS search: authentication, person, levels, ranking, replacement and deletion");
  const person = "forget-marker";
  const dir = spaces.dirOf(a);
  const canary = "unique-erasure-canary-84291";
  const links = (token, method, status, body, query = "", space = a) =>
    request(token, method, "links" + query, status, body, space, "");
  const shared = { from: "company:shared", to: "file:report", kind: "owns",
    level: "public", since: "2026-12-20" };
  const privateLink = { ...shared, from: "person:" + person, to: "company:shared", level: "private" };
  for (const method of ["GET", "POST", "DELETE"]) {
    await links(null, method, 401);
    await links("api", method, 401);
    await links(full, method, 404, undefined, "", b);
  }
  await links(full, "GET", 403);
  await links(full, "GET", 403, undefined, "?node=");
  await links(full, "POST", 400, { ...shared, from: "conversation:1" });
  await links(limited, "POST", 403, privateLink);
  await links(full, "POST", 201, shared);
  await links(other, "POST", 201, privateLink, "", b);
  await links(full, "POST", 201, privateLink);
  await links(limited, "DELETE", 403, privateLink);
  const incident = async token => (await links(token, "GET", 200, undefined, "?node=company:shared")).links;
  assert.deepEqual(await incident(limited), [shared]);
  assert.equal((await incident(full)).length, 2);
  await links(full, "DELETE", 200, privateLink);
  assert.deepEqual(await incident(full), [shared]);
  log("PASS links: gates, levels, incident reads and removal");
  const held = new Database(path.join(dir, "people.sqlite"));
  try {
    // Keep the sidecars alive and put old bytes in both the database and WAL.
    held.pragma("journal_mode = WAL");
    for (let n = 0; n < 3; n++) {
      await request(full, "PUT", person + "/records/" + n, 200,
        { level: n ? "private" : "public", value: canary.repeat(500) });
    }
    await links(full, "POST", 201, privateLink);
    await links(full, "POST", 201, { ...shared, from: "file:" + canary, to: "person:" + person });
    held.pragma("wal_checkpoint(TRUNCATE)");
    for (let n = 0; n < 2; n++) {
      await request(full, "POST", person + "/conversations", 201, { ...chat, text: canary });
    }
    await request(other, "PUT", person + "/records/0", 200, secret, b);
    await request(other, "POST", person + "/conversations", 201, chat, b);
    await request(issue(a, ["private"], []), "DELETE", person, 403);
    await request(full, "DELETE", person, 404, undefined, b);
    const vectorBytes = Buffer.from(new Float32Array([0.6, 0.8]).buffer);
    for (const suffix of ["", "-wal"]) {
      assert.ok(readFileSync(path.join(dir, "people.sqlite" + suffix)).includes(vectorBytes));
      assert.ok(readFileSync(path.join(dir, "people.sqlite" + suffix)).includes(canary));
    }
    assert.equal((await request(full, "POST", person + "/search", 200,
      { query: canary, mode: "words" })).hits.length, 5);
    assert.deepEqual(await request(limited, "DELETE", person, 200),
      { person, layers: { links: 2, records: 3, conversations: 2, search: { words: 5, vectors: 5 } } });
    assert.deepEqual((await request(full, "POST", person + "/search", 200,
      { query: canary, mode: "both" })).hits, []);
    assert.deepEqual((await links("admin", "GET", 200)).links, [shared]);
    assert.deepEqual((await links("admin", "GET", 200, undefined, "", b)).links, [privateLink]);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
    for (const suffix of ["", "-wal", "-shm"]) assert.ok(files.includes(path.join(dir, "people.sqlite" + suffix)));
    const utf16 = Buffer.from(canary, "utf16le");
    for (const file of [...files, serviceLog]) {
      const bytes = readFileSync(file);
      for (const needle of [vectorBytes, Buffer.from(canary), utf16, Buffer.from(utf16).swap16()]) {
        assert.ok(!bytes.includes(needle), file);
      }
    }
  } finally {
    held.close();
  }
  assert.deepEqual(await request(limited, "DELETE", person, 200),
    { person, layers: { links: 0, records: 0, conversations: 0, search: { words: 0, vectors: 0 } } });
  assert.deepEqual((await request(full, "GET", person + "/records", 200)).records, []);
  assert.deepEqual((await request(full, "GET", person + "/conversations", 200)).conversations, []);
  assert.deepEqual(await request(full, "GET", records + "/x", 200), visible);
  assert.deepEqual(await texts(full, ""), ["early", "chat-marker", "printer proof", "next"]);
  assert.deepEqual(await request(other, "GET", person + "/records/0", 200, undefined, b), secret);
  assert.equal((await request(other, "GET", person + "/conversations", 200, undefined, b)).conversations[0].text, chat.text);
  assert.deepEqual(await request("admin", "DELETE", person, 200, undefined, b),
    { person, layers: { links: 1, records: 1, conversations: 1, search: { words: 2, vectors: 2 } } });
  assert.equal(calls, 0);
  const output = readFileSync(serviceLog, "utf8");
  assert.match(output, /DELETE/);
  assert.doesNotMatch(output, /marker|hidden-key/);
  log("PASS forget: counts, byte scan, isolation, repeat and admin");
  log("PASS people: exact JSON, grants, isolation, dates, engine and log privacy");
} finally {
  Object.assign(console, original);
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}

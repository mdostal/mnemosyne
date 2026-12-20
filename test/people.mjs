import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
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
const server = createMnemosyneServer({
  spaces, adminToken: "admin", apiToken: "api", pantheonClient: null,
  remember: fail, recall: fail, grep: fail, reindex: fail, reindexPaths: fail, listCollections: fail,
});
const log = console.log;
const lines = [];
console.log = (...args) => lines.push(args.join(" "));
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  async function request(token, method, route, status, body, space = a) {
    const url = `http://127.0.0.1:${server.address().port}/spaces/${space}/people/${route}`;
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
    ["DELETE", record], ["GET", chats], ["POST", chats]]) {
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
  assert.equal(calls, 0);
  assert.ok(lines.length);
  assert.doesNotMatch(lines.join("\n"), /marker|hidden-key/);
  for (const id of [a, b]) assert.deepEqual(readdirSync(spaces.dirOf(id)), ["people.sqlite"]);
  log("PASS people: exact JSON, grants, isolation, dates, engine and log privacy");
} finally {
  console.log = log;
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
}

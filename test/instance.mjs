// instance.mjs (test): PANT-2174 (mnemosyne#75). Unit tests for the instance
// settings module: flag/env precedence, --port 0, prefix validation, per-home
// env defaults, the seeded config, atomic instance.json write and pid-guarded
// removal, and the one-server-per-home guard.
//
// Usage: node test/instance.mjs
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  applyInstanceEnv,
  assertHomeFree,
  authRequired,
  defaultClientApiUrl,
  instanceRecord,
  parseInstanceArgs,
  prefixCollection,
  prepareHome,
  removeInstanceFile,
  resolveInstance,
  warnReservedPort,
  writeInstanceFile,
} from "../src/instance.mjs";

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};
const throws = (fn, re, message) => {
  try {
    fn();
    ok(false, `${message} (did not throw)`);
  } catch (e) {
    ok(re.test(e.message), `${message} (${e.message})`);
  }
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-instance-"));
try {
  console.log("parseInstanceArgs / resolveInstance");
  ok(JSON.stringify(parseInstanceArgs(["--home", "/a", "--port=0", "x", "--collection-prefix", "t_"])) ===
    JSON.stringify({ home: "/a", port: "0", collectionPrefix: "t_" }), "both flag forms parse; unknown args ignored");
  throws(() => parseInstanceArgs(["--home"]), /needs a value/, "a flag with no value is a usage error");
  throws(() => parseInstanceArgs(["--port", "--home"]), /needs a value/, "a flag followed by a flag is a usage error");

  let r = resolveInstance({ argv: [], env: {} });
  ok(r.home === null && r.paths === null, "no home by default");
  ok(r.port === 8477 && r.host === "127.0.0.1" && r.collectionPrefix === "", "defaults: 127.0.0.1:8477, no prefix");
  ok(r.port !== 3000, "never defaults to :3000");

  r = resolveInstance({ argv: [], env: { PORT: "9000" } });
  ok(r.port === 9000, "PORT is honored (Tauri sidecar)");
  r = resolveInstance({ argv: [], env: { PORT: "9000", MNEMOSYNE_PORT: "9100" } });
  ok(r.port === 9100, "MNEMOSYNE_PORT beats PORT");
  r = resolveInstance({ argv: ["--port", "0"], env: { MNEMOSYNE_PORT: "9100" } });
  ok(r.port === 0, "--port 0 beats env and is kept as 0 (OS-assigned)");
  throws(() => resolveInstance({ argv: ["--port", "70000"], env: {} }), /not a port/, "port > 65535 is rejected");
  throws(() => resolveInstance({ argv: [], env: { MNEMOSYNE_PORT: "abc" } }), /MNEMOSYNE_PORT/, "a non-numeric env port names its source");

  r = resolveInstance({ argv: ["--home", "rel/a"], env: { MNEMOSYNE_HOME: "/env/home" }, cwd: "/work" });
  ok(r.home === path.resolve("/work", "rel/a"), "--home beats MNEMOSYNE_HOME and is resolved against cwd");
  ok(r.paths.config === path.join(r.home, "config.toml") && r.paths.instanceFile === path.join(r.home, "instance.json"),
    "every state path sits under the home");
  r = resolveInstance({ argv: [], env: { MNEMOSYNE_HOME: "/env/home", MNEMOSYNE_HOST: "0.0.0.0" } });
  ok(r.home === "/env/home" && r.host === "0.0.0.0", "MNEMOSYNE_HOME and MNEMOSYNE_HOST are read from env");
  r = resolveInstance({ argv: ["--host", "::1"], env: { MNEMOSYNE_HOST: "0.0.0.0" } });
  ok(r.host === "::1", "--host beats MNEMOSYNE_HOST");

  r = resolveInstance({ argv: ["--collection-prefix", "tenant_a_"], env: { MNEMOSYNE_COLLECTION_PREFIX: "x_" } });
  ok(r.collectionPrefix === "tenant_a_", "--collection-prefix beats env");
  throws(() => resolveInstance({ argv: ["--collection-prefix", "1bad"], env: {} }), /invalid/, "prefix must start with a letter");
  throws(() => resolveInstance({ argv: ["--collection-prefix", "a b"], env: {} }), /invalid/, "prefix may not contain spaces");

  console.log("prefixCollection / authRequired / reserved port");
  ok(prefixCollection("notes", "t_") === "t_notes", "prefix is added");
  ok(prefixCollection("t_notes", "t_") === "t_notes", "an already-prefixed name is unchanged");
  ok(prefixCollection("notes", "") === "notes", "no prefix, no change");
  ok(authRequired("127.0.0.1", "") === false, "loopback with no token: no auth");
  ok(authRequired("127.0.0.1", "tok") === true, "a token means auth is required");
  ok(authRequired("0.0.0.0", "") === true, "non-loopback bind always requires auth");
  ok(warnReservedPort(3000).includes("reserved") && warnReservedPort(8477) === "", ":3000 is warned about");

  console.log("defaultClientApiUrl");
  ok(defaultClientApiUrl({}) === "http://127.0.0.1:8477/client", "default is /client on :8477");
  ok(defaultClientApiUrl({ MNEMOSYNE_PORT: "9100" }) === "http://127.0.0.1:9100/client", "follows MNEMOSYNE_PORT");
  ok(defaultClientApiUrl({ MNEMOSYNE_URL: "http://h:1/" }) === "http://h:1/client", "follows MNEMOSYNE_URL");
  ok(defaultClientApiUrl({ MNEMOSYNE_CLIENT_API_URL: "http://x:3141/" }) === "http://x:3141",
    "an explicit MNEMOSYNE_CLIENT_API_URL wins (legacy standalone)");

  console.log("applyInstanceEnv");
  const homeA = path.join(scratch, "a");
  const instA = resolveInstance({ argv: ["--home", homeA, "--collection-prefix", "a_"], env: {} });
  let env = { MNEMOSYNE_HOME: "/stale" };
  let set = applyInstanceEnv(instA, env);
  ok(env.MNEMOSYNE_HOME === homeA, "--home overrides an inherited MNEMOSYNE_HOME");
  ok(env.SWARM_MEMORY_CONFIG === path.join(homeA, "config.toml"), "SWARM_MEMORY_CONFIG -> <home>/config.toml");
  ok(env.SWARM_MEMORY_GRAPH_DB === path.join(homeA, "graph.sqlite"), "SWARM_MEMORY_GRAPH_DB -> <home>/graph.sqlite");
  ok(env.MNEMOSYNE_NOTES_DIR === path.join(homeA, "notes"), "MNEMOSYNE_NOTES_DIR -> <home>/notes");
  ok(env.MNEMOSYNE_COLLECTION_PREFIX === "a_", "the prefix is exported");
  ok(set.length === 3, "reports the three env vars it filled");
  env = { SWARM_MEMORY_CONFIG: "/explicit.toml" };
  applyInstanceEnv(instA, env);
  ok(env.SWARM_MEMORY_CONFIG === "/explicit.toml", "an explicit SWARM_MEMORY_CONFIG is kept");
  env = {};
  applyInstanceEnv(resolveInstance({ argv: [], env: {} }), env);
  ok(!("SWARM_MEMORY_CONFIG" in env) && !("MNEMOSYNE_HOME" in env), "no home: global paths untouched");

  console.log("prepareHome");
  const saved = process.env.SWARM_MEMORY_CONFIG;
  delete process.env.SWARM_MEMORY_CONFIG;
  let prep = prepareHome(instA);
  ok(prep.seeded === true && existsSync(path.join(homeA, "config.toml")), "seeds <home>/config.toml");
  const seeded = readFileSync(path.join(homeA, "config.toml"), "utf8");
  ok(/personal = "a_personal"/.test(seeded) && /fallback_collection = "a_knowledge"/.test(seeded),
    "seeded collections carry the prefix");
  ok(existsSync(path.join(homeA, "notes")) && existsSync(path.join(homeA, "logs")), "creates notes/ and logs/");
  writeFileSync(path.join(homeA, "config.toml"), "# operator edited\n");
  prep = prepareHome(instA);
  ok(prep.seeded === false && readFileSync(path.join(homeA, "config.toml"), "utf8") === "# operator edited\n",
    "an existing config is never overwritten");
  const homeB = path.join(scratch, "tenant b");
  prep = prepareHome(resolveInstance({ argv: ["--home", homeB], env: {} }));
  ok(prep.seeded && prep.prefix === "tenant_b_", "with no prefix the seed derives one from the home's name");
  if (saved === undefined) delete process.env.SWARM_MEMORY_CONFIG;
  else process.env.SWARM_MEMORY_CONFIG = saved;

  console.log("instance.json");
  const rec = instanceRecord(instA, { port: 45678, authRequired: false, startedAt: "2026-12-11T00:00:00.000Z" });
  for (const key of ["pid", "host", "port", "home", "collection_prefix", "auth_required", "started_at"]) {
    ok(key in rec, `record has ${key}`);
  }
  ok(rec.pid === process.pid && rec.port === 45678 && rec.url === "http://127.0.0.1:45678", "record values are right");
  ok(instanceRecord({ ...instA, host: "0.0.0.0" }, { port: 1, authRequired: true }).url === "http://127.0.0.1:1",
    "a wildcard bind advertises a loopback URL");
  const file = instA.paths.instanceFile;
  writeInstanceFile(file, rec);
  ok(JSON.parse(readFileSync(file, "utf8")).port === 45678, "instance.json written");
  ok(!readdirSync(homeA).some((f) => f.includes(".tmp-")), "no temp file left behind");
  assertHomeFree(instA);
  ok(true, "our own instance.json does not block us");

  writeInstanceFile(file, { ...rec, pid: 1 }); // pid 1 is always alive
  throws(() => assertHomeFree(instA), /already served by pid 1/, "a live foreign instance.json blocks a second server");
  ok(removeInstanceFile(file) === false && existsSync(file), "another process's instance.json is not removed");
  writeInstanceFile(file, { ...rec, pid: 2 ** 22 + 12345 }); // above pid_max on macOS/Linux defaults
  assertHomeFree(instA);
  ok(true, "a stale instance.json (dead pid) does not block");
  writeInstanceFile(file, rec);
  ok(removeInstanceFile(file) === true && !existsSync(file), "our instance.json is removed");
  ok(removeInstanceFile(file) === false, "removing twice is harmless");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(fails ? `\n${fails} FAILED` : "\nall instance checks passed");
process.exit(fails ? 1 : 0);

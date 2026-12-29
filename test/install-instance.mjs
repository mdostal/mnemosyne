// install-instance.mjs — mn-06 (mnemosyne#101, covers mnemosyne#100):
// `mnemosyne install` end to end. Runs the real CLI (bin/mnemosyne install)
// with a fake `systemctl` on PATH that logs its calls, then starts the server
// exactly as the written unit says and calls it.
//
// Proves the story's checks:
//   - run twice -> one instance and one service;
//   - no token and a call from another machine -> refused;
//   - a hosted embedder on an instance marked local-only -> refuses to start;
// plus: tokens are 0600 files that are never printed, the unit names no
// token, clients find the tokens through MNEMOSYNE_HOME, and a bind that is
// not loopback is refused.
//
// Usage: node test/install-instance.mjs
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clientAuthHeader, readAdminToken, readApiToken } from "../src/api-auth.mjs";
import { localOnlyProblems } from "../src/instance.mjs";
import { installInstance, parseInstallArgs, systemdUnit } from "../src/install-instance.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let fails = 0;
const ok = (condition, message) => {
  console.log(`${condition ? "  PASS" : "  FAIL"}  ${message}`);
  if (!condition) fails++;
};

const scratch = mkdtempSync(path.join(tmpdir(), "mnemo-install-"));
const fakeUserHome = path.join(scratch, "user-home");
const fakeBin = path.join(scratch, "bin");
const systemctlLog = path.join(scratch, "systemctl.log");
mkdirSync(fakeUserHome);
mkdirSync(fakeBin);
writeFileSync(
  path.join(fakeBin, "systemctl"),
  `#!/bin/sh\necho "$*" >> ${JSON.stringify(systemctlLog)}\nexit 0\n`
);
chmodSync(path.join(fakeBin, "systemctl"), 0o755);
const children = [];

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MNEMOSYNE_|SWARM_MEMORY_|PANTHEON_|QDRANT_|OPENAI_|XDG_CONFIG_HOME$|PORT$)/.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    HOME: fakeUserHome,
    PATH: `${fakeBin}:${env.PATH}`,
    SWARM_MEMORY_BIN: path.join(scratch, "no-such-swarm-memory"),
    ...extra,
  };
}

function install(args, extra = {}) {
  const r = spawnSync(path.join(ROOT, "bin", "mnemosyne"), ["install", ...args], {
    env: cleanEnv(extra),
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** Splits a systemd ExecStart line (the subset systemdUnit writes: bare words and "quoted" words). */
function execStart(unitText) {
  const line = unitText.split("\n").find((l) => l.startsWith("ExecStart="));
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  const rest = line.slice("ExecStart=".length);
  while ((m = re.exec(rest))) words.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]);
  return words;
}

function unitEnv(unitText) {
  const env = {};
  for (const l of unitText.split("\n")) {
    const m = /^Environment="?([A-Z_]+)=(.*?)"?$/.exec(l);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/** Starts the server the way the unit does: its ExecStart and Environment lines, no token in the env. */
function startFromUnit(unitText, extra = {}) {
  const [cmd, ...args] = execStart(unitText);
  const child = spawn(cmd, args, { env: cleanEnv({ ...unitEnv(unitText), ...extra }), stdio: ["ignore", "pipe", "pipe"] });
  child.log = "";
  child.stdout.on("data", (d) => (child.log += d));
  child.stderr.on("data", (d) => (child.log += d));
  child.exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  children.push(child);
  return child;
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function readInstance(home, pid) {
  try {
    const rec = JSON.parse(readFileSync(path.join(home, "instance.json"), "utf8"));
    return rec.pid === pid ? rec : null;
  } catch {
    return null;
  }
}

async function call(url, method, route, { token, headers = {}, body } = {}) {
  const res = await fetch(`${url}${route}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

/** A GET to host:port that resolves with the HTTP status or the socket error code. */
function probe(host, port) {
  return new Promise((resolve) => {
    const req = request({ host, port, path: "/health", method: "GET", timeout: 3000 }, (res) => {
      res.resume();
      resolve(String(res.statusCode));
    });
    req.on("error", (e) => resolve(e.code || e.message));
    req.on("timeout", () => {
      req.destroy();
      resolve("TIMEOUT");
    });
    req.end();
  });
}

const stopChild = async (child) => {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await Promise.race([child.exited, new Promise((r) => setTimeout(r, 10_000))]);
};

try {
  // --- 1. run twice -> one instance and one service ------------------------
  console.log("\n# run twice -> one instance and one service");
  const home = path.join(scratch, "gigradar-home");
  const unitDir = path.join(scratch, "units");
  const port = await freePort();
  const first = install(["--home", home, "--unit-dir", unitDir, "--port", String(port), "--program", "gigradar"]);
  ok(first.code === 0, `first install exits 0 (got ${first.code}: ${first.out.split("\n")[0]})`);
  const apiToken = readFileSync(path.join(home, "secrets", "api-token"), "utf8").trim();
  const adminToken = readFileSync(path.join(home, "secrets", "admin-token"), "utf8").trim();
  ok(apiToken.length >= 32 && adminToken.length >= 32 && apiToken !== adminToken, "two distinct generated tokens");
  ok((statSync(path.join(home, "secrets", "api-token")).mode & 0o777) === 0o600, "api token file is 0600");
  ok((statSync(path.join(home, "secrets", "admin-token")).mode & 0o777) === 0o600, "admin token file is 0600");
  ok((statSync(path.join(home, "secrets")).mode & 0o777) === 0o700, "secrets dir is 0700");
  ok(!first.out.includes(apiToken) && !first.out.includes(adminToken), "the install output never prints a token");
  const unitsAfterFirst = readdirSync(unitDir);
  ok(unitsAfterFirst.length === 1 && unitsAfterFirst[0] === "mnemosyne-gigradar-home.service", `one unit file (${unitsAfterFirst.join(", ")})`);
  const unitPath = path.join(unitDir, unitsAfterFirst[0]);
  const unitText = readFileSync(unitPath, "utf8");
  ok(!unitText.includes(apiToken) && !unitText.includes(adminToken), "the unit names no token");
  ok(execStart(unitText).join(" ").includes(`--host 127.0.0.1 --port ${port}`), "the unit binds 127.0.0.1 on the chosen port");
  const layers = JSON.parse(readFileSync(path.join(home, "layers.json"), "utf8"));
  ok(layers.layers.length === 2 && layers.layers.every((l) => l.writers[0] === "gigradar"), "default layer file written by gigradar");
  const unitMtime = statSync(unitPath).mtimeMs;
  const record1 = readFileSync(path.join(home, "install.json"), "utf8");

  const second = install(["--home", home, "--unit-dir", unitDir]);
  ok(second.code === 0 && /nothing changed/.test(second.out), `second install changes nothing (${second.out.split("\n")[0]})`);
  ok(readFileSync(path.join(home, "secrets", "api-token"), "utf8").trim() === apiToken, "second install keeps the API token");
  ok(readFileSync(path.join(home, "secrets", "admin-token"), "utf8").trim() === adminToken, "second install keeps the admin token");
  ok(readdirSync(unitDir).length === 1 && statSync(unitPath).mtimeMs === unitMtime, "still one unit file, not rewritten");
  ok(readFileSync(path.join(home, "install.json"), "utf8") === record1, "install record unchanged (same port, same name)");
  const calls = readFileSync(systemctlLog, "utf8").trim().split("\n");
  const enables = calls.filter((c) => c.startsWith("--user enable --now"));
  ok(
    enables.length === 2 && new Set(enables).size === 1 && enables[0] === "--user enable --now mnemosyne-gigradar-home.service",
    `systemctl enabled the same one service both times (${enables.join(" | ")})`
  );
  ok(!calls.some((c) => c.includes("restart")), "no restart when nothing changed");

  const renamed = install(["--home", home, "--unit-dir", unitDir, "--name", "mnemosyne-second"]);
  ok(renamed.code === 2 && /already installed as service mnemosyne-gigradar-home/.test(renamed.out), "a second service name for the same home is refused");
  ok(readdirSync(unitDir).length === 1, "still one unit file after the refused rename");

  unlinkSync(path.join(home, "install.json"));
  const noRecord = install(["--home", home, "--unit-dir", unitDir, "--port", String(port), "--program", "gigradar"]);
  ok(noRecord.code === 0 && readdirSync(unitDir).length === 1, "install.json lost: the existing unit is found by its --home and reused");
  ok(readFileSync(unitPath, "utf8") === unitText, "  ...with the same unit text");

  // --- 2. the installed service, started the way the unit says -------------
  console.log("\n# no token and a call from another machine -> refused");
  const srv = startFromUnit(unitText);
  const rec = await waitFor(() => readInstance(home, srv.pid), 30_000, "instance.json").catch((e) => {
    console.log(srv.log);
    throw e;
  });
  ok(rec.host === "127.0.0.1" && rec.port === port && rec.auth_required === true, `instance bound to 127.0.0.1:${port} and needs a token`);
  const health = await call(rec.url, "GET", "/health");
  ok(health.status === 200 && Array.isArray(health.body.layers) && health.body.layers.length === 2, "GET /health is public and lists both layers");
  const noTok = await call(rec.url, "POST", "/lookup", { body: { query: "rust" } });
  ok(noTok.status === 401 && noTok.body.code === "api_token_required", `no token -> 401 (${noTok.status} ${noTok.body && noTok.body.code})`);
  const viaProxy = await call(rec.url, "POST", "/lookup", {
    body: { query: "rust" },
    headers: { "x-forwarded-for": "203.0.113.7" },
  });
  ok(viaProxy.status === 401, `a call from another machine through a proxy, no token -> ${viaProxy.status}`);
  const wrong = await call(rec.url, "POST", "/lookup", { body: { query: "rust" }, token: "not-the-token" });
  ok(wrong.status === 401, `wrong token -> ${wrong.status}`);
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((a) => a && !a.internal && a.family === "IPv4");
  if (lan) {
    const r = await probe(lan.address, port);
    ok(r === "ECONNREFUSED", `a call to this machine's network address ${lan.address}:${port} -> ${r} (nothing listens there)`);
  } else {
    console.log("  SKIP  no non-loopback IPv4 interface in this container to probe from");
  }
  // Clients: MNEMOSYNE_HOME is enough for them to find the tokens.
  const clientEnv = { MNEMOSYNE_HOME: home };
  ok(readApiToken(clientEnv) === apiToken && readAdminToken(clientEnv) === adminToken, "readApiToken/readAdminToken find the home's tokens");
  const header = clientAuthHeader(clientEnv);
  const withClient = await call(rec.url, "POST", "/remember", {
    body: { text: "install check note", scope: "quick", writer: "gigradar", link: "gigradar:job/1", status: "confirmed", source_ref: { branch: "main", commit_sha: "abcdef1" } },
    headers: header,
  });
  ok(withClient.status === 200, `a client with only MNEMOSYNE_HOME writes through both gates (${withClient.status} ${JSON.stringify(withClient.body).slice(0, 120)})`);
  const look = await call(rec.url, "POST", "/lookup", { body: { query: "install check" }, headers: header });
  ok(look.status === 200, `and reads (${look.status})`);
  await stopChild(srv);

  // --- 3. local-only ------------------------------------------------------
  console.log("\n# a hosted embedder on an instance marked local-only -> refuses to start");
  const lhome = path.join(scratch, "sosia-home");
  const lport = await freePort();
  const li = install(["--home", lhome, "--unit-dir", unitDir, "--port", String(lport), "--local-only", "--no-start"]);
  ok(li.code === 0 && /local-only/.test(li.out), "install --local-only exits 0");
  const lunit = readFileSync(path.join(unitDir, "mnemosyne-sosia-home.service"), "utf8");
  ok(/^Environment=MNEMOSYNE_LOCAL_ONLY=1$/m.test(lunit), "the unit carries MNEMOSYNE_LOCAL_ONLY=1");
  ok(JSON.parse(readFileSync(path.join(lhome, "install.json"), "utf8")).local_only === true, "install.json records local_only");
  ok(readdirSync(unitDir).length === 2, "two homes, two services");

  const hosted = startFromUnit(lunit, { MNEMOSYNE_EMBEDDING_PROVIDER: "openai", MNEMOSYNE_EMBEDDING_API_KEY: "sk-test-not-real" });
  const hostedExit = await Promise.race([hosted.exited, new Promise((r) => setTimeout(() => r({ code: "still running" }), 20_000))]);
  ok(hostedExit.code === 2, `hosted embedder -> exit ${hostedExit.code}`);
  ok(/marked local-only .* the openai embedder at https:\/\/api\.openai\.com is hosted/.test(hosted.log), `  ...and says why: ${hosted.log.trim().split("\n").pop()}`);
  ok(!hosted.log.includes("sk-test-not-real"), "  ...without printing the embedder key");
  ok(!existsSync(path.join(lhome, "instance.json")), "  ...and never listened (no instance.json)");
  await stopChild(hosted);

  // The mark also holds when the server is started by hand, without the unit's env.
  const byHand = spawnSync(process.execPath, [path.join(ROOT, "src", "server.mjs"), "--home", lhome, "--port", "0"], {
    env: cleanEnv({ MNEMOSYNE_EMBEDDING_PROVIDER: "ollama", MNEMOSYNE_EMBEDDING_BASE_URL: "https://embed.example.com" }),
    encoding: "utf8",
    timeout: 20_000,
  });
  ok(byHand.status === 2 && /install\.json/.test(byHand.stderr), `started by hand, hosted ollama -> exit ${byHand.status} (mark from install.json)`);

  const wide = spawnSync(process.execPath, [path.join(ROOT, "src", "server.mjs"), "--home", lhome, "--port", "0", "--host", "0.0.0.0"], {
    env: cleanEnv({}),
    encoding: "utf8",
    timeout: 20_000,
  });
  ok(wide.status === 2 && /bound to 0\.0\.0\.0/.test(wide.stderr), `local-only bound to 0.0.0.0 -> exit ${wide.status}`);

  const local = startFromUnit(lunit, { MNEMOSYNE_EMBEDDING_PROVIDER: "ollama", MNEMOSYNE_EMBEDDING_BASE_URL: "http://127.0.0.1:11434" });
  const lrec = await waitFor(() => readInstance(lhome, local.pid), 30_000, "local-only instance.json").catch((e) => {
    console.log(local.log);
    throw e;
  });
  ok(lrec.port === lport && /local-only \(MNEMOSYNE_LOCAL_ONLY\)/.test(local.log), "a local embedder on the same instance starts");
  await stopChild(local);

  // Not marked: a hosted embedder still starts (nothing changes for other homes).
  const open = startFromUnit(unitText, { MNEMOSYNE_EMBEDDING_PROVIDER: "openai", MNEMOSYNE_EMBEDDING_API_KEY: "sk-test-not-real" });
  const orec = await waitFor(() => readInstance(home, open.pid), 30_000, "unmarked instance.json");
  ok(Boolean(orec), "an instance not marked local-only starts with a hosted embedder");
  await stopChild(open);

  // --- 4. the pieces, in process ------------------------------------------
  console.log("\n# refusals and token sources");
  const refusedHost = install(["--home", path.join(scratch, "x"), "--unit-dir", unitDir, "--host", "0.0.0.0", "--no-start"]);
  ok(refusedHost.code === 2 && /loopback address only/.test(refusedHost.out) && !existsSync(path.join(scratch, "x")), "--host 0.0.0.0 is refused before anything is written");
  const fromStore = path.join(scratch, "store-home");
  const storeEnv = { MNEMOSYNE_API_TOKEN: "store-api-token-0123456789", MNEMOSYNE_ADMIN_TOKEN: "store-admin-token-0123456789" };
  const r1 = installInstance({ home: fromStore, unitDir, tokensFromEnv: true, env: storeEnv, start: false, platform: "linux" });
  ok(
    r1.tokens.api.source === "secret-store" &&
      readFileSync(path.join(fromStore, "secrets", "api-token"), "utf8").trim() === storeEnv.MNEMOSYNE_API_TOKEN &&
      readFileSync(path.join(fromStore, "secrets", "admin-token"), "utf8").trim() === storeEnv.MNEMOSYNE_ADMIN_TOKEN,
    "--tokens-from-env puts the secret store's tokens in the home"
  );
  ok(!JSON.stringify(r1).includes(storeEnv.MNEMOSYNE_API_TOKEN), "the report never carries a token");
  const r2 = installInstance({ home: fromStore, unitDir, tokensFromEnv: true, env: storeEnv, start: false, platform: "linux" });
  ok(r2.changed === false, "same store tokens again -> nothing changed");
  let same = null;
  try {
    installInstance({ home: path.join(scratch, "same"), unitDir, tokensFromEnv: true, env: { MNEMOSYNE_API_TOKEN: "t1", MNEMOSYNE_ADMIN_TOKEN: "t1" }, start: false });
  } catch (e) {
    same = e.message;
  }
  ok(/must be its own secret/.test(same || ""), "the same value for both tokens is refused");
  ok(parseInstallArgs(["--home=/a", "--local-only", "--no-start"]).localOnly === true, "parseInstallArgs reads --flag=value and switches");
  ok(
    localOnlyProblems({ host: "127.0.0.1", embedding: { provider: "ollama", baseUrl: "http://[::1]:11434" } }).length === 0,
    "an embedder on ::1 is local"
  );
  ok(
    localOnlyProblems({ host: "127.0.0.1", embedding: { provider: "none" }, vectorBackend: "swarm", vectorHosts: ["https://qdrant.example.com:6333"] }).length === 1,
    "a hosted Qdrant on the swarm backend is not local"
  );
  ok(/^ExecStart="\/a b\/node" /m.test(systemdUnit({ name: "n", home: "/h", command: ["/a b/node", "s"], localOnly: false })), "unit quotes paths with spaces");
} catch (err) {
  fails++;
  console.log(`  FAIL  ${err.stack || err.message}`);
} finally {
  for (const c of children) await stopChild(c);
  rmSync(scratch, { recursive: true, force: true });
}

console.log(fails ? `\n${fails} check(s) failed` : "\nall install-instance checks passed");
process.exit(fails ? 1 : 0);

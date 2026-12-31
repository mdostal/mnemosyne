// instance-id.mjs — PANT-4799: /health returns a persistent instance_id created
// on first start and kept with the instance, plus --port 0 + instance.json
// naming the real OS-assigned port.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ensureInstanceId, INSTANCE_ID_FILE } from "../src/instance.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "src", "server.mjs");

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) console.log(`  PASS  ${name}${detail ? ` (${detail})` : ""}`);
  else {
    console.error(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`);
    failures++;
  }
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 50, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function startServer(home) {
  const proc = spawn(process.execPath, [SERVER, "--home", home, "--port", "0"], {
    env: {
      ...process.env,
      MNEMOSYNE_VECTOR_BACKEND: "embedded",
      MNEMOSYNE_EMBEDDING_PROVIDER: "none",
      MNEMOSYNE_API_TOKEN: "",
      MNEMOSYNE_API_TOKEN_FILE: "",
      MNEMOSYNE_ADMIN_TOKEN: "",
      PANTHEON_API_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const instanceFile = path.join(home, "instance.json");
  const rec = await waitFor(
    () => {
      if (!existsSync(instanceFile)) return null;
      try {
        return JSON.parse(readFileSync(instanceFile, "utf8"));
      } catch {
        return null;
      }
    },
    { label: "instance.json" }
  );
  return {
    proc,
    rec,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((r) => proc.once("exit", r));
      }
    },
  };
}

console.log("ensureInstanceId unit checks");
const tmpUnit = mkdtempSync(path.join(tmpdir(), "mnemo-id-unit-"));
try {
  check("null home returns null", ensureInstanceId(null) === null);
  const homeA = path.join(tmpUnit, "a");
  const homeB = path.join(tmpUnit, "b");
  const idA1 = ensureInstanceId(homeA);
  const idA2 = ensureInstanceId(homeA);
  const idB = ensureInstanceId(homeB);
  check("creates non-empty id on first call", typeof idA1 === "string" && idA1.length >= 16, idA1);
  check("persists id to <home>/instance-id", existsSync(path.join(homeA, INSTANCE_ID_FILE)));
  check("second call returns same id", idA1 === idA2);
  check("distinct homes get distinct ids", idA1 !== idB);
} finally {
  rmSync(tmpUnit, { recursive: true, force: true });
}

console.log("live /health instance_id and --port 0 + instance.json");
const home1 = mkdtempSync(path.join(tmpdir(), "mnemo-id-1-"));
const home2 = mkdtempSync(path.join(tmpdir(), "mnemo-id-2-"));
let s1 = null;
let s1b = null;
let s2 = null;

try {
  s1 = await startServer(home1);
  check("--port 0 picks a real port > 0 in instance.json", Number.isInteger(s1.rec.port) && s1.rec.port > 0, `port=${s1.rec.port}`);
  check("instance.json url matches real port", s1.rec.url === `http://127.0.0.1:${s1.rec.port}`, s1.rec.url);

  const h1 = await (await fetch(`${s1.rec.url}/health`)).json();
  check("/health returns instance_id", typeof h1.instance_id === "string" && h1.instance_id.length >= 16, h1.instance_id);
  check("instance.json carries matching instance_id", s1.rec.instance_id === h1.instance_id);

  await s1.stop();
  s1 = null;

  s1b = await startServer(home1);
  const h1b = await (await fetch(`${s1b.rec.url}/health`)).json();
  check("restarting the same instance keeps the same instance_id", h1b.instance_id === h1.instance_id);

  s2 = await startServer(home2);
  const h2 = await (await fetch(`${s2.rec.url}/health`)).json();
  check("a second instance has a different instance_id", typeof h2.instance_id === "string" && h2.instance_id !== h1.instance_id);
} finally {
  if (s1) await s1.stop();
  if (s1b) await s1b.stop();
  if (s2) await s2.stop();
  rmSync(home1, { recursive: true, force: true });
  rmSync(home2, { recursive: true, force: true });
}

assert.equal(failures, 0, `${failures} instance-id check(s) failed`);
console.log("\nall instance-id checks passed");

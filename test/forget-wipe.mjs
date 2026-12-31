// forget-wipe.mjs — PANT-4799: after POST /forget, secure_delete and
// wal_checkpoint(TRUNCATE) ensure forgotten words are not left in the database
// file, its WAL, or any other file of the instance.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

function listFilesRecursive(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function findTokenInDir(dir, token) {
  const needle = Buffer.from(token, "utf8");
  const hits = [];
  for (const file of listFilesRecursive(dir)) {
    const buf = readFileSync(file);
    if (buf.includes(needle)) hits.push(path.relative(dir, file));
  }
  return hits;
}

const TOKEN = "xyloquartz9981723";
const home = mkdtempSync(path.join(tmpdir(), "mnemo-forget-wipe-"));
let proc = null;

try {
  proc = spawn(process.execPath, [SERVER, "--home", home, "--port", "0"], {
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

  const saveRes = await fetch(`${rec.url}/remember`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      link: "sosia:fact/wipe-1",
      text: `Secret token ${TOKEN} stored for wipe verification.`,
    }),
  });
  check("saved note with unusual word", saveRes.status === 200, `status=${saveRes.status}`);

  const beforeHits = findTokenInDir(home, TOKEN);
  check("word is present on disk before forget", beforeHits.length > 0, beforeHits.join(", "));

  const forgetRes = await fetch(`${rec.url}/forget`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ link: "sosia:fact/wipe-1" }),
  });
  const forgetBody = await forgetRes.json();
  check("POST /forget succeeded", forgetRes.status === 200 && forgetBody.forgotten === true, JSON.stringify(forgetBody));

  const afterHits = findTokenInDir(home, TOKEN);
  check("word is absent from every file of the instance after forget", afterHits.length === 0, afterHits.join(", "));
} finally {
  if (proc && proc.exitCode === null) {
    proc.kill("SIGTERM");
    await new Promise((r) => proc.once("exit", r));
  }
  rmSync(home, { recursive: true, force: true });
}

assert.equal(failures, 0, `${failures} forget-wipe check(s) failed`);
console.log("\nall forget-wipe checks passed");

// instance-min-score.mjs — PANT-4799: per-instance min_score (via
// MNEMOSYNE_MIN_SCORE or config.toml min_score) for smaller embedding models,
// without changing today's default when absent.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveMinScore } from "../src/embedded/config.mjs";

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

function writeLayerFile(home) {
  writeFileSync(
    path.join(home, "layers.json"),
    JSON.stringify(
      {
        owner: "owner",
        programs: ["app"],
        layers: [{ name: "notes", level: "quick", store: "notes", writers: ["owner", "app"] }],
      },
      null,
      2
    )
  );
}

async function startServer(home, extraEnv = {}) {
  const proc = spawn(process.execPath, [SERVER, "--home", home, "--port", "0"], {
    env: {
      ...process.env,
      MNEMOSYNE_VECTOR_BACKEND: "embedded",
      MNEMOSYNE_EMBEDDING_PROVIDER: "none",
      MNEMOSYNE_API_TOKEN: "",
      MNEMOSYNE_API_TOKEN_FILE: "",
      MNEMOSYNE_ADMIN_TOKEN: "",
      MNEMOSYNE_MIN_SCORE: "",
      PANTHEON_API_URL: "",
      ...extraEnv,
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

console.log("resolveMinScore unit checks");
{
  check("unset returns null", resolveMinScore({}, null) === null);
  check("reads top-level config.toml min_score", resolveMinScore({}, { min_score: 0.3 }) === 0.3);
  check("reads [embedding] min_score", resolveMinScore({}, { embedding: { min_score: 0.35 } }) === 0.35);
  check("MNEMOSYNE_MIN_SCORE env beats config.toml", resolveMinScore({ MNEMOSYNE_MIN_SCORE: "0.25" }, { min_score: 0.4 }) === 0.25);
  check("0 and 1 are valid bounds", resolveMinScore({ MNEMOSYNE_MIN_SCORE: "0" }, null) === 0 && resolveMinScore({ MNEMOSYNE_MIN_SCORE: "1" }, null) === 1);

  let badThrown = false;
  try {
    resolveMinScore({ MNEMOSYNE_MIN_SCORE: "1.5" }, null);
  } catch (e) {
    badThrown = Boolean(e.usage);
  }
  check("out-of-range min_score throws usage error", badThrown);
}

console.log("live per-instance min_score checks");
const homeEnv = mkdtempSync(path.join(tmpdir(), "mnemo-minscore-env-"));
const homeCfg = mkdtempSync(path.join(tmpdir(), "mnemo-minscore-cfg-"));
const homeDefault = mkdtempSync(path.join(tmpdir(), "mnemo-minscore-def-"));
let sEnv = null;
let sCfg = null;
let sDef = null;

try {
  writeLayerFile(homeEnv);
  sEnv = await startServer(homeEnv, { MNEMOSYNE_MIN_SCORE: "0.2" });

  await fetch(`${sEnv.rec.url}/remember`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      link: "app:note/1",
      scope: "notes",
      writer: "app",
      text: "alpha beta gamma delta",
    }),
  });

  // 1 of 4 query words matches => word_score = 0.25 (>= 0.2, < 0.5).
  const resEnv = await (
    await fetch(`${sEnv.rec.url}/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "alpha zebra quartz velvet" }),
    })
  ).json();
  check("env MNEMOSYNE_MIN_SCORE=0.2 is used by /lookup", resEnv.min_score === 0.2, `min_score=${resEnv.min_score}`);
  check("hit with word_score 0.25 passes instance min_score 0.2", resEnv.total_hits === 1, `hits=${resEnv.total_hits}`);

  const resOverride = await (
    await fetch(`${sEnv.rec.url}/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "alpha zebra quartz velvet", min_score: 0.5 }),
    })
  ).json();
  check("explicit request min_score overrides instance default", resOverride.min_score === 0.5 && resOverride.total_hits === 0);

  // config.toml min_score
  writeLayerFile(homeCfg);
  writeFileSync(
    path.join(homeCfg, "config.toml"),
    ['default_scope = "notes"', 'min_score = 0.25', "", "[scopes]", 'notes = "cfg_notes"', ""].join("\n")
  );
  sCfg = await startServer(homeCfg);
  const resCfg = await (
    await fetch(`${sCfg.rec.url}/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "anything" }),
    })
  ).json();
  check("config.toml min_score=0.25 is used by /lookup", resCfg.min_score === 0.25, `min_score=${resCfg.min_score}`);

  // default unchanged when absent
  writeLayerFile(homeDefault);
  sDef = await startServer(homeDefault);
  const resDef = await (
    await fetch(`${sDef.rec.url}/lookup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "anything" }),
    })
  ).json();
  check("default min_score remains 0.5 when unset", resDef.min_score === 0.5, `min_score=${resDef.min_score}`);
} finally {
  if (sEnv) await sEnv.stop();
  if (sCfg) await sCfg.stop();
  if (sDef) await sDef.stop();
  rmSync(homeEnv, { recursive: true, force: true });
  rmSync(homeCfg, { recursive: true, force: true });
  rmSync(homeDefault, { recursive: true, force: true });
}

assert.equal(failures, 0, `${failures} instance-min-score check(s) failed`);
console.log("\nall instance-min-score checks passed");

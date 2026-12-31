// parent-exit.mjs — PANT-4799: with MNEMOSYNE_PARENT_PID set, the server stops
// when that parent process is gone (unit + live process test).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { exitWithParent, isAlive, PARENT_PID_ENV, PARENT_POLL_MS } from "../src/parent.mjs";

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

// --- Unit tests ---
console.log("exitWithParent unit checks");
{
  check("PARENT_PID_ENV is MNEMOSYNE_PARENT_PID", PARENT_PID_ENV === "MNEMOSYNE_PARENT_PID");
  check("PARENT_POLL_MS is positive", PARENT_POLL_MS > 0 && PARENT_POLL_MS <= 1000, `${PARENT_POLL_MS}ms`);
  check("isAlive(process.pid) is true", isAlive(process.pid) === true);

  let called = 0;
  const stopUnset = exitWithParent({}, () => called++, { intervalMs: 10 });
  const stopZero = exitWithParent({ MNEMOSYNE_PARENT_PID: "0" }, () => called++, { intervalMs: 10 });
  const stopBad = exitWithParent({ MNEMOSYNE_PARENT_PID: "abc" }, () => called++, { intervalMs: 10 });
  await new Promise((r) => setTimeout(r, 40));
  stopUnset();
  stopZero();
  stopBad();
  check("unset or invalid MNEMOSYNE_PARENT_PID never triggers onGone", called === 0);

  let goneCount = 0;
  let parentAlive = true;
  const stopWatch = exitWithParent(
    { MNEMOSYNE_PARENT_PID: "424242" },
    () => goneCount++,
    { intervalMs: 15, alive: () => parentAlive, ppid: () => 1 }
  );
  await new Promise((r) => setTimeout(r, 40));
  check("does not fire while parent is alive", goneCount === 0);
  parentAlive = false;
  await waitFor(() => goneCount > 0, { timeoutMs: 2000, intervalMs: 10, label: "onGone" });
  await new Promise((r) => setTimeout(r, 50));
  stopWatch();
  check("fires onGone exactly once when parent dies", goneCount === 1);

  let adoptedCount = 0;
  let currentPpid = 55555;
  const stopAdopted = exitWithParent(
    { MNEMOSYNE_PARENT_PID: "55555" },
    () => adoptedCount++,
    { intervalMs: 15, alive: () => true, ppid: () => currentPpid }
  );
  await new Promise((r) => setTimeout(r, 40));
  check("does not fire while direct parent is unchanged", adoptedCount === 0);
  currentPpid = 1;
  await waitFor(() => adoptedCount > 0, { timeoutMs: 2000, intervalMs: 10, label: "onGone on adoption" });
  stopAdopted();
  check("fires onGone when direct child is adopted", adoptedCount === 1);

  let cancelledCount = 0;
  const cancel = exitWithParent(
    { MNEMOSYNE_PARENT_PID: "424242" },
    () => cancelledCount++,
    { intervalMs: 15, alive: () => false, ppid: () => 1 }
  );
  cancel();
  await new Promise((r) => setTimeout(r, 50));
  check("returned stop function cancels watching", cancelledCount === 0);
}

// --- Live process test ---
console.log("server stops when MNEMOSYNE_PARENT_PID process exits");
const home = mkdtempSync(path.join(tmpdir(), "mnemo-parent-"));
const dummyParent = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
let serverProc = null;

try {
  serverProc = spawn(process.execPath, [SERVER, "--home", home, "--port", "0"], {
    env: {
      ...process.env,
      MNEMOSYNE_PARENT_PID: String(dummyParent.pid),
      MNEMOSYNE_VECTOR_BACKEND: "embedded",
      MNEMOSYNE_EMBEDDING_PROVIDER: "none",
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
  check("server started and wrote instance.json", rec.port > 0, `port=${rec.port}`);

  const healthRes = await fetch(`${rec.url}/health`);
  check("server answers /health before parent exits", healthRes.status === 200);

  const exitPromise = new Promise((resolve) => serverProc.once("exit", (code, signal) => resolve({ code, signal })));
  dummyParent.kill("SIGKILL");
  await new Promise((resolve) => dummyParent.once("exit", resolve));

  const outcome = await Promise.race([
    exitPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("server did not exit within 5s")), 5000)),
  ]);
  check("server exited cleanly after parent died", outcome.code === 0, `code=${outcome.code} signal=${outcome.signal}`);
  check("instance.json removed on exit", !existsSync(instanceFile));
} finally {
  try {
    dummyParent.kill("SIGKILL");
  } catch {}
  if (serverProc && serverProc.exitCode === null) {
    try {
      serverProc.kill("SIGKILL");
    } catch {}
  }
  rmSync(home, { recursive: true, force: true });
}

assert.equal(failures, 0, `${failures} parent-exit check(s) failed`);
console.log("\nall parent-exit checks passed");

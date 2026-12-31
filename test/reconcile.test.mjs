import test from "node:test";
import assert from "node:assert";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, readFile, rm, chmod, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";

const execFileP = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, "..", "bin", "mnemosyne-reconcile");

test("reconcile helper", async (t) => {
  let tempDir;
  let mockBinPath;
  
  t.beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "mnemosyne-test-"));
    mockBinPath = path.join(tempDir, "mock-swarm-memory.sh");
    // Default mock: always returns empty hits (not found)
    await writeFile(mockBinPath, `#!/bin/bash\necho '[{"hits":[]}]'\n`);
    await chmod(mockBinPath, 0o755);
  });

  t.afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const runReconcile = async (args = [], extraEnv = {}) => {
    try {
      const { stdout, stderr } = await execFileP(BIN, args, {
        env: { ...process.env, MNEMOSYNE_RECONCILE_LOOKUP: "grep", MNEMOSYNE_NOTES_DIR: tempDir, SWARM_MEMORY_BIN: mockBinPath, ...extraEnv }
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      return { code: err.code || err.status || 1, stdout: err.stdout, stderr: err.stderr };
    }
  };

  await t.test("handles empty notes directory gracefully", async () => {
    const res = await runReconcile();
    assert.strictEqual(res.code, 0);
    assert.match(res.stdout, /OK: all files synced/);
  });

  await t.test("N drift -> exit 1, DRIFT message", async () => {
    await writeFile(path.join(tempDir, "2026-08-01T00-00-00-Z-note.md"), "test");
    const res = await runReconcile();
    assert.strictEqual(res.code, 1);
    assert.match(res.stdout, /DRIFT: 1 files missing from Qdrant/);
    assert.match(res.stdout, /2026-08-01T00-00-00-Z-note.md/);
  });

  await t.test("0 drift with files -> exit 0", async () => {
    const filename = "2026-08-01T00-00-00-Z-note.md";
    await writeFile(path.join(tempDir, filename), "test");
    // Mock swarm-memory to return a hit for this file
    const mockJson = JSON.stringify([{ hits: [{ provenance: { source: filename } }] }]);
    await writeFile(mockBinPath, `#!/bin/bash\necho '${mockJson}'\n`);
    const res = await runReconcile();
    assert.strictEqual(res.code, 0);
    assert.match(res.stdout, /OK: all files synced/);
  });

  await t.test("remembered notes use their ISO timestamp and own scope without escalation", async () => {
    const filename = "2026-12-04T20-53-00-625Z-hermes-turn.md";
    await writeFile(path.join(tempDir, filename), "<!-- remembered via Mnemosyne @ 2026-12-04T20:53:00.625Z scope=dostal-tech status=confirmed -->\nbody");
    const mockJson = JSON.stringify([{ hits: [{ provenance: { source: filename } }] }]);
    await writeFile(mockBinPath, `#!/bin/bash\nif [[ "$*" == "grep 2026-12-04T20:53:00.625Z --json --hits 20 --scope dostal-tech" ]]; then\n echo '${mockJson}'\nelse\n echo '[{"hits":[]}]'\nfi\n`);
    const res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 0, res.stderr);
    assert.strictEqual(JSON.parse(res.stdout).drift_count, 0);
  });

  await t.test("--json flag -> structured output", async () => {
    const filename = "2026-08-01T00-00-00-Z-note.md";
    await writeFile(path.join(tempDir, filename), "test");
    const res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.drift_count, 1);
    assert.strictEqual(parsed.missing_files.length, 1);
    assert.strictEqual(parsed.missing_files[0], path.join(tempDir, filename));
  });

  await t.test("default Qdrant reconciliation uses paginated metadata and caches only present notes", async () => {
    await writeFile(path.join(tempDir, "present.md"), "legacy note");
    await writeFile(path.join(tempDir, "missing.md"), "missing note");
    const moreMissing = Array.from({ length: 800 }, (_, i) => path.join(tempDir, `missing-${String(i).padStart(4, "0")}-long-note-filename-for-output-flush.md`));
    await Promise.all(moreMissing.map(file => writeFile(file, "missing note")));
    await writeFile(mockBinPath, `#!/bin/bash\necho '{"scopes":{"top":"top","client":"client"}}'\n`);
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", chunk => { raw += chunk; });
      req.on("end", () => {
        const body = JSON.parse(raw);
        assert.equal(body.with_vector, false);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ result: {
          points: req.url.includes("/client/") ? [{ payload: { source: "present.md" } }] : [],
          next_page_offset: null,
        } }));
      });
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const res = await runReconcile(["--json"], {
        MNEMOSYNE_RECONCILE_LOOKUP: "",
        SWARM_MEMORY_QDRANT_URL: `http://127.0.0.1:${server.address().port}`,
        SWARM_MEMORY_QDRANT_API_KEY: "test-key",
      });
      assert.equal(res.code, 1, res.stderr);
      assert.ok(res.stdout.length > 65536, "exercise output larger than a pipe buffer");
      assert.deepEqual(JSON.parse(res.stdout).missing_files, [...moreMissing, path.join(tempDir, "missing.md")].sort());
      const manifest = JSON.parse(await readFile(path.join(tempDir, ".reconcile-manifest.json"), "utf8"));
      assert.deepEqual(Object.keys(manifest.files), ["present.md"]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  await t.test("--limit flag -> restricts number of processed files", async () => {
    await writeFile(path.join(tempDir, "2026-08-01T00-00-00-Z-1.md"), "test");
    await writeFile(path.join(tempDir, "2026-08-01T00-00-00-Z-2.md"), "test");
    await writeFile(path.join(tempDir, "2026-08-01T00-00-00-Z-3.md"), "test");
    const res = await runReconcile(["--limit", "2", "--json"]);
    assert.strictEqual(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.drift_count, 2);
    assert.strictEqual(parsed.missing_files.length, 2);
  });

  // PANT-2983: a mock that logs every lookup, answers "synced" for every file
  // (the query is the note id; the hit's source echoes it back as <id>.md),
  // and optionally sleeps first.
  const writeLoggingMock = async ({ sleep = 0, fail = false } = {}) => {
    const log = path.join(tempDir, "calls.log");
    await writeFile(mockBinPath, [
      "#!/bin/bash",
      `echo "$2" >> '${log}'`,
      sleep ? `sleep ${sleep}` : "",
      fail ? "echo 'qdrant down' >&2; exit 3" : `echo '[{"hits":[{"provenance":{"source":"'"$2"'.md"}}]}]'`,
      "",
    ].join("\n"));
    await chmod(mockBinPath, 0o755);
    return async () => {
      try {
        return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
  };

  await t.test("confirmed files are cached and not looked up again", async () => {
    await writeFile(path.join(tempDir, "a.md"), "a");
    await writeFile(path.join(tempDir, "b.md"), "b");
    const calls = await writeLoggingMock();
    let res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 0);
    assert.strictEqual(JSON.parse(res.stdout).checked_count, 2);
    assert.deepStrictEqual((await calls()).sort(), ["a", "b"]);

    await writeFile(path.join(tempDir, "c.md"), "c");
    res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.checked_count, 1);
    assert.strictEqual(parsed.cached_count, 2);
    assert.deepStrictEqual((await calls()).sort(), ["a", "b", "c"]);

    // A modified file is re-checked; --full re-checks everything.
    await writeFile(path.join(tempDir, "a.md"), "a changed");
    res = await runReconcile(["--json"]);
    assert.strictEqual(JSON.parse(res.stdout).checked_count, 1);
    res = await runReconcile(["--json", "--full"]);
    assert.strictEqual(JSON.parse(res.stdout).checked_count, 3);
  });

  await t.test("missing files are not cached", async () => {
    await writeFile(path.join(tempDir, "2026-08-01T00-00-00-Z-note.md"), "test");
    await runReconcile(["--json"]);
    const res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 1);
    assert.strictEqual(JSON.parse(res.stdout).checked_count, 1);
  });

  await t.test("lookups run concurrently", async () => {
    for (let i = 0; i < 8; i++) await writeFile(path.join(tempDir, `n${i}.md`), "x");
    await writeLoggingMock({ sleep: 1 });
    const started = Date.now();
    const res = await runReconcile(["--json"], { MNEMOSYNE_RECONCILE_CONCURRENCY: "8" });
    const elapsed = Date.now() - started;
    assert.strictEqual(res.code, 0);
    assert.strictEqual(JSON.parse(res.stdout).drift_count, 0);
    assert.ok(elapsed < 6000, `8 x 1s lookups took ${elapsed}ms; expected them to overlap`);
  });

  await t.test("a slow lookup times out and is reported as unchecked, not drift", async () => {
    await writeFile(path.join(tempDir, "slow.md"), "x");
    await writeFile(path.join(tempDir, "fast.md"), "x");
    const log = path.join(tempDir, "calls.log");
    await writeFile(mockBinPath, [
      "#!/bin/bash",
      `echo "$2" >> '${log}'`,
      `if [ "$2" = slow ]; then exec sleep 10; fi`,
      `echo '[{"hits":[{"provenance":{"source":"'"$2"'.md"}}]}]'`,
      "",
    ].join("\n"));
    const started = Date.now();
    // Generous enough that the fast lookup never times out on a loaded machine.
    const res = await runReconcile(["--json"], { MNEMOSYNE_RECONCILE_GREP_TIMEOUT_MS: "2000" });
    assert.ok(Date.now() - started < 8000, "the slow lookup must not stall the run");
    assert.strictEqual(res.code, 1);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.drift_count, 0);
    assert.deepStrictEqual(parsed.unchecked_files, [path.join(tempDir, "slow.md")]);
  });

  await t.test("every lookup failing is an error, not a drift count", async () => {
    await writeFile(path.join(tempDir, "a.md"), "a");
    await writeLoggingMock({ fail: true });
    const res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 1);
    assert.strictEqual(res.stdout, "");
    assert.match(res.stderr, /all 1 lookups failed/);
  });

  await t.test("a run killed part-way keeps its progress and kills its lookups", async () => {
    for (let i = 0; i < 40; i++) await writeFile(path.join(tempDir, `n${String(i).padStart(2, "0")}.md`), "x");
    const pids = path.join(tempDir, "pids.log");
    await writeFile(mockBinPath, [
      "#!/bin/bash",
      `echo $$ >> '${pids}'`,
      "sleep 1",
      `echo '[{"hits":[{"provenance":{"source":"'"$2"'.md"}}]}]'`,
      "",
    ].join("\n"));
    // Started the way the daemon starts it, then killed before it can finish
    // (40 x 1s lookups at concurrency 8 need about 5s).
    const child = spawn(BIN, ["--json"], {
      env: { ...process.env, MNEMOSYNE_RECONCILE_LOOKUP: "grep", MNEMOSYNE_NOTES_DIR: tempDir, SWARM_MEMORY_BIN: mockBinPath, MNEMOSYNE_RECONCILE_CONCURRENCY: "8" },
      stdio: "ignore",
    });
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    await new Promise((r) => setTimeout(r, 2500));
    child.kill("SIGTERM");
    const { code } = await exited;
    assert.strictEqual(code, 143);

    await access(path.join(tempDir, ".reconcile-manifest.json"));
    // Every lookup process it started is gone.
    await new Promise((r) => setTimeout(r, 200));
    const alive = (await readFile(pids, "utf8")).trim().split("\n").map(Number).filter((pid) => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    });
    assert.deepStrictEqual(alive, [], "lookup processes survived the SIGTERM");

    const calls = await writeLoggingMock();
    const res = await runReconcile(["--json"]);
    assert.strictEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.cached_count > 0, `expected the killed run's confirmations to be cached, got ${res.stdout}`);
    assert.strictEqual(parsed.cached_count + parsed.checked_count, 40);
    assert.strictEqual((await calls()).length, parsed.checked_count);
  });

  await t.test("expired entries are re-checked a few per run, oldest first", async () => {
    for (const f of ["a", "b", "c", "d", "e"]) await writeFile(path.join(tempDir, `${f}.md`), f);
    const calls = await writeLoggingMock();
    // Seed one lookup at a time so confirmedAt follows file order (a..e);
    // concurrent lookups would stamp them in random order.
    await runReconcile(["--json"], { MNEMOSYNE_RECONCILE_CONCURRENCY: "1" });
    assert.strictEqual((await calls()).length, 5);

    const env = { MNEMOSYNE_RECONCILE_RECHECK_MS: "1", MNEMOSYNE_RECONCILE_RECHECK_MAX: "2" };
    await new Promise((r) => setTimeout(r, 20));
    let res = await runReconcile(["--json"], env);
    let parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.checked_count, 2);
    assert.strictEqual(parsed.cached_count, 3);
    assert.strictEqual(parsed.recheck_deferred_count, 3);
    assert.deepStrictEqual((await calls()).slice(5).sort(), ["a", "b"]);

    // a and b were just re-confirmed, so the next run moves on to c and d.
    await new Promise((r) => setTimeout(r, 20));
    res = await runReconcile(["--json"], env);
    parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.checked_count, 2);
    assert.deepStrictEqual((await calls()).slice(7).sort(), ["c", "d"]);
  });
});

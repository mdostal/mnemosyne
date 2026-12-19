import test from "node:test";
import assert from "node:assert";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeFile, readFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";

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
        env: { ...process.env, MNEMOSYNE_NOTES_DIR: tempDir, SWARM_MEMORY_BIN: mockBinPath, ...extraEnv }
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
    const res = await runReconcile(["--json"], { MNEMOSYNE_RECONCILE_GREP_TIMEOUT_MS: "500" });
    assert.ok(Date.now() - started < 5000, "the slow lookup must not stall the run");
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
});

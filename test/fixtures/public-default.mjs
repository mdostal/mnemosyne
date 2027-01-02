// Exercise the public command with no arguments, no backend configuration,
// and a fresh user home outside Git. Only the port is randomized for tests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function checkPublicDefault(bin) {
  const home = await mkdtemp(path.join(tmpdir(), 'mnemo-public-'));
  let child;
  let exited;
  const stop = async () => {
    if (!child) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { await exited; } finally { clearTimeout(timer); child = null; }
  };
  const start = async () => {
    let log = '';
    child = spawn(bin, [], {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH, MNEMOSYNE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exited = new Promise((resolve, reject) => {
      child.once('exit', resolve);
      child.once('error', reject);
    });
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    for (let i = 0; i < 200; i++) {
      const match = /listening on (http:\/\/[^\s]+)/.exec(log);
      if (match) return match[1];
      assert.equal(child.exitCode, null, log);
      await delay(50);
    }
    throw new Error(`server did not start: ${log}`);
  };
  const call = async (url, route, body) => {
    const res = await fetch(url + route, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };
  try {
    let url = await start();
    assert.equal((await call(url, '/config')).vector_backend, 'embedded');
    const text = 'Public install remembers the cobalt telescope';
    const saved = await call(url, '/remember', { text });
    assert.equal(saved.remembered, true);
    assert.equal(saved.status, 'confirmed');
    assert.deepEqual(saved.source_ref, { branch: 'none', commit_sha: null, pr_url: null });
    assert.match(await readFile(saved.file, 'utf8'), /branch=none commit=none/);
    const recall = async () => {
      const found = await call(url, '/recall', { query: 'cobalt telescope' });
      assert.ok(found.scopes.flatMap(s => s.hits).some(h => h.text.includes(text)), JSON.stringify(found));
    };
    await recall();
    await stop();
    url = await start();
    await recall();
  } finally {
    await stop();
    await rm(home, { recursive: true, force: true });
  }
}

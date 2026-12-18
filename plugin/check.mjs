import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, copyFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemory, validateManifest } from './index.mjs';

function setup(t, owner = 'cardea') {
  const root = mkdtempSync(join(tmpdir(), 'plugin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(new URL('./examples/' + owner + '.layers.yaml', import.meta.url)));
  const bind = (id, connect) => createMemory({ root, manifest, owner, isolationBoundary: id, connect });
  return { root, manifest, bind };
}

test('validate every example and reject invalid manifests', (t) => {
  for (const owner of ['cardea', 'rolodex', 'gigradar']) {
    const { manifest } = setup(t, owner);
    validateManifest(manifest);
    const layer = manifest.layers[0];
    for (const patch of [
      { id: '../bad' },
      { owner: 'unknown' },
      { backend: 'search' },
      { exportable: 'yes' },
      { whenToUse: { read: [], write: ['save'] } },
    ]) {
      assert.throws(() => validateManifest({ layers: [{ ...layer, ...patch }] }));
    }
    assert.throws(() => validateManifest({ layers: [layer, layer] }));
  }
});

test('offline persistence, capability confinement and portable export', async (t) => {
  const { bind, manifest } = setup(t);
  const id = 'personal-calendar';
  const privateMemory = bind(id);
  const persona = bind('receptionist-persona');
  const secret = 'Busy Friday\n---\nPrivate';
  await privateMemory.remember(id, 'update-hours', secret);
  manifest.layers[0].isolationBoundary = 'receptionist-persona';
  assert.equal(persona.validateIsolation(id, 'read', 'check-availability'), false);
  assert.equal(persona.listLayers().length, 1);
  await assert.rejects(persona.recall(id, 'check-availability', 'Busy'));
  await assert.rejects(persona.remember(id, 'update-hours', 'x'));
  await assert.rejects(persona.exportLayer(id));
  await assert.rejects(privateMemory.recall(id, 'update-hours', 'Busy'));
  await assert.rejects(bind('channel-conversations').exportLayer('channel-conversations'));
  manifest.layers[0].isolationBoundary = id;
  assert.equal((await bind(id).recall(id, 'check-availability', 'friday')).hits[0].content, secret);
  const docs = await privateMemory.exportLayer(id);
  assert.ok(docs[0].endsWith(secret));
  await bind(id).importLayer(id, 'update-hours', docs);
  assert.equal((await privateMemory.exportLayer(id)).length, 1);
  await assert.rejects(persona.importLayer('receptionist-persona', 'edit-greeting', docs));
});

test('reject misplaced documents and linked directories', async (t) => {
  const { root, bind } = setup(t);
  const id = 'personal-calendar',
    other = 'receptionist-persona';
  await bind(id).remember(id, 'update-hours', 'private');
  const dir = join(root, 'cardea', id, id);
  const file = readdirSync(dir)[0];
  symlinkSync(dir, join(root, 'cardea', 'screening-policies'));
  await assert.rejects(bind('screening-policies').exportLayer('screening-policies'));
  await bind(other).remember(other, 'edit-greeting', 'hello');
  copyFileSync(join(dir, file), join(root, 'cardea', other, other, file));
  await assert.rejects(bind(other).recall(other, 'greet-caller', 'private'));
});

test('attach hybrid indexes, retain offline data and discard foreign hits', async (t) => {
  const { bind } = setup(t, 'rolodex');
  const id = 'relationship-history';
  await bind(id).remember(id, 'record-meeting', 'offline');
  let indexed, graphFile;
  const memory = bind(id, ({ backend, directory }) => {
    assert.ok(directory.endsWith('/rolodex/' + id + '/' + id));
    if (backend === 'vector')
      return {
        async remember(text) {
          indexed = text;
          return { ok: true };
        },
        async recall() {
          return { ok: true, hits: [{ content: 'foreign' }, { content: indexed + ' foreign' }] };
        },
      };
    return {
      async recall() {
        graphFile = readdirSync(directory).find((f) =>
          readFileSync(join(directory, f), 'utf8').endsWith('connected'),
        );
        return { ok: true, hits: [{ content: 'secret', provenance: { source: graphFile + ':12' } }] };
      },
    };
  });
  const write = await memory.remember(id, 'record-meeting', 'connected');
  assert.equal(write.degraded, false);
  assert.ok(indexed.includes('connected'));
  const result = await memory.recall(id, 'prepare-meeting', 'semantic');
  assert.deepEqual(
    result.hits.map((h) => h.content),
    ['connected'],
  );
  assert.deepEqual(result.hits[0].also_matched, ['graphify']);
  assert.deepEqual(
    (await memory.recall(id, 'prepare-meeting', 'offline')).hits.map((h) => h.content),
    ['connected', 'offline'],
  );
  const down = bind(id, () => {
    throw Error('unavailable');
  });
  assert.equal((await down.remember(id, 'record-meeting', 'fallback')).degraded, true);
  const fallback = await down.recall(id, 'prepare-meeting', 'fallback');
  assert.equal(fallback.degraded, true);
  assert.equal(fallback.hits[0].content, 'fallback');
});

test('markdown stays local even when a connector is available', async (t) => {
  const { bind } = setup(t);
  let called = false;
  const id = 'personal-calendar';
  const memory = bind(id, () => {
    called = true;
  });
  await memory.remember(id, 'update-hours', 'private');
  const result = await memory.recall(id, 'check-availability', 'private');
  assert.equal(result.mode, 'local');
  assert.equal(called, false);
  assert.equal(Object.keys(result.hits[0].provenance).length, 7);
});

test('all reference layers ship and private tool calls cannot reach the connector', async (t) => {
  const expected = {
    cardea: ['personal-calendar', 'receptionist-persona', 'channel-conversations', 'screening-policies'],
    gigradar: [
      'career-graph',
      'answer-memory',
      'company-positioning',
      'pipeline-learnings',
      'scam-forensics',
    ],
    rolodex: ['contact-profiles', 'relationship-history', 'warm-intro-paths', 'referral-agreements'],
  };
  for (const [owner, ids] of Object.entries(expected)) {
    const { manifest } = setup(t, owner);
    assert.deepEqual(manifest.layers.map((layer) => layer.id).sort(), ids.sort());
    assert.ok(manifest.layers.every((layer) => layer.owner === owner));
  }
  const { bind, root, manifest } = setup(t);
  const id = 'channel-conversations';
  let calls = 0;
  const conversations = bind(id, () => {
    calls++;
  });
  assert.throws(() => createMemory({ root, manifest, owner: 'personal', isolationBoundary: id }));
  await assert.rejects(conversations.remember(id, 'resume-thread', 'wrong intent'));
  await assert.rejects(conversations.recall('personal-calendar', 'check-availability', 'private'));
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(root), []);
});

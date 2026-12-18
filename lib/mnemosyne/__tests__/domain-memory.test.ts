import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMemory } from '../../../plugin/index.mjs';
import { VectorLayerAdapter } from '../layers/VectorLayerAdapter.js';
import { GraphifyLayerAdapter } from '../layers/GraphifyLayerAdapter.js';

it('joins real vector and graph adapter hits to a local record without a live index', async () => {
  const root = await mkdtemp(join(tmpdir(), 'domain-memory-'));
  try {
    // Stand in for swarm-memory at the process boundary and retain the actual indexed note.
    const command = join(root, 'swarm-memory');
    await writeFile(
      command,
      `#!/usr/bin/env node
const fs = require('node:fs');
const note = __dirname + '/indexed';
switch (process.argv[2]) {
  case 'config': console.log('{"scopes":{"project":"private"}}'); break;
  case 'index':
    if (process.argv[3] !== 'private' || process.argv[4] !== '--no-prune') process.exit(1);
    fs.copyFileSync(process.argv[5], note);
    console.log('upserted 1 chunks');
    break;
  case 'recall':
    console.log(JSON.stringify({scopes:[{hits:[{text:fs.readFileSync(note,'utf8')}]}]}));
    break;
  default: process.exit(1);
}
`,
      { mode: 0o700 },
    );
    const graphPath = join(root, 'graph.json');
    const vector = new VectorLayerAdapter({ command, notesDirectory: join(root, 'notes') });
    const memory = createMemory({
      root,
      owner: 'rolodex',
      isolationBoundary: 'meetings',
      manifest: {
        layers: [
          {
            id: 'history',
            owner: 'rolodex',
            isolationBoundary: 'meetings',
            description: 'Private meetings',
            exportable: false,
            backend: 'hybrid',
            whenToUse: { read: ['prepare'], write: ['record'] },
          },
        ],
      },
      connect({ backend, directory }) {
        if (backend === 'graphify') {
          return new GraphifyLayerAdapter({
            command: process.execPath,
            repoRoot: directory,
            graphPath,
            autoUpdate: false,
          });
        }
        return {
          recall: (query) => vector.recall(query),
          remember: (text, options) =>
            vector.remember(text, {
              ...options,
              status: 'confirmed',
              sourceRef: { branch: 'dev', commit_sha: 'a'.repeat(40), pr_url: null },
            }),
        };
      },
    });
    const write = await memory.remember('history', 'record', 'Met on Thursday');
    expect(write.skipped).toEqual([]);
    await writeFile(
      graphPath,
      JSON.stringify({
        nodes: [{ id: 'intro', label: 'Introduction', source_file: write.key + '.md' }],
        links: [],
      }),
    );
    const result = await memory.recall('history', 'prepare', 'Introduction');
    expect(result.skipped).toEqual([]);
    expect(result.hits).toMatchObject([
      {
        content: 'Met on Thursday',
        provenance: { layer: 'vector' },
        also_matched: ['graphify'],
      },
    ]);
    await rm(graphPath);
    expect((await memory.recall('history', 'prepare', 'Thursday')).skipped).toEqual(['graphify']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

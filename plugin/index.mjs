import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, readFile, readdir, writeFile, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const owners = ['gigradar', 'cardea', 'rolodex', 'personal'];
const backends = ['markdown-file', 'vector', 'graphify', 'hybrid', 'fine-tuned-model'];
const slug = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const hash = (text) => createHash('sha256').update(text).digest('hex');

export function validateManifest(manifest) {
  if (!Array.isArray(manifest?.layers) || !manifest.layers.length) throw Error('Missing layers');
  const ids = new Set();
  for (const layer of manifest.layers) {
    if (
      !slug(layer?.id) ||
      ids.has(layer.id) ||
      !owners.includes(layer.owner) ||
      !nonempty(layer.description) ||
      !slug(layer.isolationBoundary) ||
      !backends.includes(layer.backend) ||
      typeof layer.exportable !== 'boolean'
    ) {
      throw Error('Invalid or duplicate layer');
    }
    ids.add(layer.id);
    for (const op of ['read', 'write']) {
      const intents = layer.whenToUse?.[op];
      if (!Array.isArray(intents) || !intents.length || !Array.from(intents).every(slug)) {
        throw Error('Invalid layer intents');
      }
    }
  }
  return true;
}

function encode(layer, content) {
  if (!nonempty(content) || !content.isWellFormed()) throw Error('Invalid memory');
  const { owner, isolationBoundary, id } = layer;
  const header = JSON.stringify({ owner, isolationBoundary, id });
  return '---\n' + header + '\n---\n' + content;
}

function decode(layer, doc) {
  const match = /^---\n([^\n]+)\n---\n([\s\S]+)$/.exec(doc);
  if (!match || encode(layer, match[2]) !== doc) throw Error('Invalid or foreign document');
  return match[2];
}

// The root is a private, host-owned directory. Reject symlinks below it.
async function openDirectory(root, layer) {
  let path = root;
  await mkdir(path, { recursive: true, mode: 0o700 });
  for (const part of [layer.owner, layer.isolationBoundary, layer.id]) {
    path = join(path, part);
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (!(await lstat(path)).isDirectory()) throw Error('Unsafe layer directory');
  }
  return path;
}

async function documents(directory, layer) {
  const records = new Map();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.name.endsWith('.md')) continue;
    if (!entry.isFile()) throw Error('Unsafe memory file');
    const doc = await readFile(join(directory, entry.name), 'utf8');
    const key = hash(doc);
    if (entry.name !== key + '.md') throw Error('Memory digest mismatch');
    records.set(key, { doc, content: decode(layer, doc) });
  }
  return records;
}

async function persist(directory, key, doc) {
  const temp = join(directory, randomUUID() + '.tmp');
  const file = join(directory, key + '.md');
  await writeFile(temp, doc, { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, file);
  } catch (err) {
    if (err.code !== 'EEXIST' || !(await lstat(file)).isFile() || (await readFile(file, 'utf8')) !== doc)
      throw err;
  } finally {
    await unlink(temp);
  }
}

// Adapter output is a ranking hint only. Never expose remote text or paths.
function matchKey(backend, hit) {
  if (backend === 'graphify') {
    return /(?:^|\/)([a-f0-9]{64})\.md(?:[:#].*)?$/.exec(hit.provenance?.source)?.[1];
  }
  return /\[memory:([a-f0-9]{64})\]/.exec(hit.content)?.[1];
}

export function createMemory({ root, manifest, owner, isolationBoundary, connect }) {
  const snapshot = structuredClone(manifest);
  validateManifest(snapshot);
  const base = resolve(root);
  const layers = snapshot.layers.filter(
    (l) => l.owner === owner && l.isolationBoundary === isolationBoundary,
  );
  if (!layers.length) throw Error('Unknown boundary');

  function authorized(id, op, intent) {
    const layer = layers.find((l) => l.id === id);
    if (op === 'export') return layer?.exportable ? layer : undefined;
    if ((op === 'read' || op === 'write') && layer?.whenToUse[op].includes(intent)) return layer;
  }

  async function access(id, op, intent) {
    const layer = authorized(id, op, intent);
    if (!layer) throw Error('Layer access denied');
    return { layer, directory: await openDirectory(base, layer) };
  }

  async function indexes(layer, directory, operation) {
    const skipped = [];
    const targets = layer.backend === 'hybrid' ? ['vector', 'graphify'] : [layer.backend];
    if (connect && layer.backend !== 'markdown-file') {
      for (const backend of targets) {
        try {
          const adapter = await connect({ layer: structuredClone(layer), directory, backend });
          const result = await operation(adapter, backend);
          if (result?.ok !== true || result.degraded) skipped.push(backend);
        } catch {
          skipped.push(backend);
        }
      }
    }
    return {
      mode: connect && layer.backend !== 'markdown-file' ? 'attached' : 'local',
      degraded: skipped.length > 0,
      skipped,
    };
  }

  async function remember(id, intent, content) {
    const { layer, directory } = await access(id, 'write', intent);
    const doc = encode(layer, content);
    const key = hash(doc);
    await persist(directory, key, doc);
    const status = await indexes(layer, directory, async (adapter, backend) => {
      // Graphify consumes the Markdown corpus through its own refresh cycle.
      if (backend === 'graphify' && typeof adapter?.recall === 'function') return { ok: true };
      return adapter.remember('[memory:' + key + ']\n' + content, { tag: id });
    });
    return { key, ...status };
  }

  async function recall(id, intent, query) {
    const { layer, directory } = await access(id, 'read', intent);
    if (!nonempty(query)) throw Error('Empty query');
    const records = await documents(directory, layer);
    const ranked = new Map();
    function include(key, backend) {
      if (!records.has(key)) return;
      if (!ranked.has(key)) ranked.set(key, new Set());
      ranked.get(key).add(backend);
    }
    const status = await indexes(layer, directory, async (adapter, backend) => {
      const result = await adapter.recall(query);
      if (result.ok === true) for (const hit of result.hits) include(matchKey(backend, hit), backend);
      return result;
    });
    for (const [key, record] of records) {
      if (record.content.toLowerCase().includes(query.toLowerCase())) include(key, 'file');
    }
    const hits = Array.from(ranked, ([key, matches]) => {
      const [first, ...also_matched] = matches;
      return {
        content: records.get(key).content,
        also_matched,
        provenance: {
          layer: first,
          source: key + '.md',
          chunk_span: null,
          index_timestamp: null,
          content_hash: key,
          embedder: null,
          retrieval_time: new Date().toISOString(),
        },
      };
    });
    return { hits, ...status };
  }

  return {
    remember,
    recall,
    listLayers: () => structuredClone(layers),
    validateIsolation: (id, op, intent) => Boolean(authorized(id, op, intent)),
    async exportLayer(id) {
      const { layer, directory } = await access(id, 'export');
      return Array.from((await documents(directory, layer)).values(), (record) => record.doc);
    },
    async importLayer(id, intent, docs) {
      const { layer } = await access(id, 'write', intent);
      const contents = docs.map((doc) => decode(layer, doc));
      const results = [];
      for (const content of contents) results.push(await remember(id, intent, content));
      return results;
    },
  };
}

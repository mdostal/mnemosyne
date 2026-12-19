# PANT-2988 • Domain memory for standalone apps

Ship this directory with Node 22+ or install it as a local package. The examples are JSON documents, a YAML 1.2 subset. Each lists the owning app, what to store, the permitted read and write intents, and the backend. The portable format is Markdown with a YAML flow mapping in frontmatter.

## Design and checks

Keep a local, append-only Markdown copy for every backend. Give each consumer one capability scoped to an owner and boundary. Check intents before any I/O, test hostile IDs, switched files, foreign search hits, and export denial. Test offline restart, attach, and partial outage. Avoid global search and automatic uploads of old data. Backend indexes can rank only records present locally. This also means remote-only records need explicit import. Model support is an extension slot.

Trusted application code owns the manifest, private root, backend configuration and capability creation. Give an agent only its bound methods. Never let a model pick a boundary or pass a filesystem root. Use separate OS permissions for mutually untrusted processes. A process with filesystem access can bypass SDK checks. Keep public persona and private calendar tools in separate contexts.

## Use

```js
import {readFileSync} from 'node:fs'
import {createMemory} from './index.mjs'
const manifest = JSON.parse(readFileSync('./examples/cardea.layers.yaml', 'utf8'))
const calendar = createMemory({
  manifest, root: './private-memory', owner: 'cardea',
  isolationBoundary: 'personal-calendar'
})
await calendar.remember('personal-calendar', 'update-hours', 'Book only after noon')
const {hits} = await calendar.recall('personal-calendar', 'check-availability', 'book')
console.log(hits[0].content)
```

Use a separate private root per user. The SDK checks exact owner, boundary, layer ID and operation-specific intent. Export is a separate permission. Pass the returned Markdown strings unchanged to importLayer with the same layer and write intent. Canonical frontmatter and digest filenames are required. Import only trusted exports. The digest detects misplaced records, it does not authenticate authors.

## Connect

Supply a trusted connect callback when constructing a new handle with the same root. A markdown-file layer always stays local. For other backends the host supplies dedicated Mnemosyne LayerAdapter instances. For example, in a host with the Mnemosyne Graphify adapter and a dedicated swarm-memory executable per layer:

```js
function connect({backend, directory}) {
  if (backend === 'graphify') return new GraphifyLayerAdapter({repoRoot: directory})
  if (backend === 'vector') {
    // Host-owned allowlist keyed by absolute per-user, per-layer directory.
    // Each command runs swarm-memory with a private config and project collection.
    const config = privateIndexes.get(directory)
    if (!config?.command || !config.notesDirectory) throw Error('Unconfigured layer')
    return new VectorLayerAdapter(config)
  }
  throw Error('No configured adapter')
}
```

Use the adapters from `lib/mnemosyne/layers` in the Mnemosyne host. Pass `connect` to `createMemory` there. VectorLayerAdapter detects Git context by default. Outside a checkout wrap its remember method to pass the application's explicit status and sourceRef alongside the tag, as in `lib/mnemosyne/__tests__/domain-memory.test.ts`.

Provision a separate vector collection and notes directory per namespace. A tag alone provides no isolation. Keep vector notes outside the plugin directory. The host controls adapter credentials, timeouts, and Graphify refresh. Graphify needs an index built over the supplied directory with source filenames preserved. A Graphify write acknowledges local persistence only. Vector writes include a digest marker that must survive indexing and retrieval. Hybrid tries vector then Graphify. Recall returns matching indexed IDs first, then local case-insensitive substring matches, deduplicated. Content always comes from local files. Exceptions and failed adapter results set degraded and skipped. Omitted connect selects local operation. No auto-backfill or remote deletion is performed. Repeated writes deduplicate locally but can repeat remote indexing.

Run npm test for the offline and simulated adapter checks. The TypeScript contract is in index.d.mts.

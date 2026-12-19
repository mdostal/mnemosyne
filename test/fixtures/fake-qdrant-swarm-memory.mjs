#!/usr/bin/env node
// fake-qdrant-swarm-memory.mjs — PANT-2174 test double for `swarm-memory`
// that behaves like ONE Qdrant shared by several Mnemosyne instances.
//
// Unlike fake-swarm-memory.mjs (canned scopes, canned hits), this one:
//   - `config` reads the real SWARM_MEMORY_CONFIG of the calling instance
//     (a flat [scopes]/[ladder] TOML subset), so each instance sees only the
//     collections its own <home>/config.toml names;
//   - `index <collection> [--no-prune] <file...>` stores each file's text in
//     FAKE_QDRANT_STORE (a JSON array of {collection, full_path, text}) that
//     every instance shares, the way a real Qdrant would be shared;
//   - `recall` / `grep` search only the collections the caller's config maps
//     (one scope with --scope, else every scope), substring match.
// Isolation in test/multi-instance.mjs therefore has to come from the
// per-home config and collection prefix, not from the fake.
import { readFileSync, writeFileSync } from "node:fs";

const [, , cmd, ...args] = process.argv;
const STORE = process.env.FAKE_QDRANT_STORE;

function readStore() {
  try {
    return JSON.parse(readFileSync(STORE, "utf8"));
  } catch {
    return [];
  }
}

function readConfig() {
  const cfg = { scopes: {}, ladder: {}, default_scope: "personal", fallback_collection: "" };
  let text = "";
  try {
    text = readFileSync(process.env.SWARM_MEMORY_CONFIG || "", "utf8");
  } catch {
    return cfg;
  }
  let table = null;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      table = header[1].trim();
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const value = JSON.parse(kv[2]);
    if (table === "scopes" || table === "ladder") cfg[table][kv[1]] = value;
    else if (table === null) cfg[kv[1]] = value;
  }
  return cfg;
}

function flag(name) {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function search() {
  const query = String(args[0] || "").toLowerCase();
  const cfg = readConfig();
  const scope = flag("--scope");
  const scopes = scope ? [scope] : Object.keys(cfg.scopes);
  const store = readStore();
  return scopes
    .filter((s) => cfg.scopes[s])
    .map((s) => {
      const collection = cfg.scopes[s];
      const hits = store
        .filter((e) => e.collection === collection && e.text.toLowerCase().includes(query))
        .map((e) => ({ text: e.text, score: 0.9, source: e.full_path, full_path: e.full_path, chunk_index: 0 }));
      return { scope: s, collection, hits };
    });
}

if (cmd === "config") {
  process.stdout.write(JSON.stringify(readConfig()));
  process.exit(0);
}

if (cmd === "index") {
  const [collection, ...rest] = args;
  const files = rest.filter((a) => !a.startsWith("--"));
  let store = readStore();
  for (const file of files) {
    store = store.filter((e) => !(e.collection === collection && e.full_path === file));
    store.push({ collection, full_path: file, text: readFileSync(file, "utf8") });
  }
  writeFileSync(STORE, JSON.stringify(store));
  process.stdout.write(`indexed ${files.length} file(s), upserted ${files.length} chunks into ${collection}\n`);
  process.exit(0);
}

if (cmd === "recall") {
  const scopes = search();
  const total = scopes.reduce((n, s) => n + s.hits.length, 0);
  process.stdout.write(JSON.stringify({ query: args[0], total_hits: total, scopes }));
  process.exit(0);
}

if (cmd === "grep") {
  process.stdout.write(JSON.stringify(search()));
  process.exit(0);
}

if (cmd === "graph") {
  process.stdout.write("[]");
  process.exit(0);
}

process.stderr.write(`fake-qdrant-swarm-memory: unknown command ${cmd}\n`);
process.exit(2);
